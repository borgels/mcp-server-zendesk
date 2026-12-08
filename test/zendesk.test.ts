// The Zendesk tools against answers shaped as in Zendesk's public API reference: the requests they make (paths,
// query and bodies) and the form of what they give back.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { daysAgo, ticketQuery } from '../src/zendesk/tickets.js';
import { NOT_A_CUSTOMER } from '../src/zendesk/people.js';
import { BASE, gateway, texts, type Stub } from './helpers.js';

const originalEnv = { ...process.env };
beforeEach(() => {
  for (const name of Object.keys(process.env)) {
    if (name.startsWith('ZENDESK_')) delete process.env[name];
  }
  process.env.ZENDESK_ENABLE_WRITES = 'true';
});
afterEach(() => {
  process.env = { ...originalEnv };
});

function calls(fetchImpl: { mock: { calls: unknown[][] } }) {
  return fetchImpl.mock.calls.map(([input, init]) => {
    const url = new URL(String(input));
    const request = init as RequestInit | undefined;
    return {
      method: request?.method ?? 'GET',
      path: url.pathname.replace('/api/v2', ''),
      query: Object.fromEntries(url.searchParams),
      body: request?.body ? (JSON.parse(String(request.body)) as unknown) : undefined,
    };
  });
}

const TICKET = {
  id: 35436,
  subject: 'Help, my printer is on fire!',
  status: 'open',
  priority: 'high',
  requester_id: 20978392,
  assignee_id: 235323,
  group_id: 98738,
  tags: ['enterprise'],
  created_at: '2026-11-20T22:55:29Z',
  updated_at: '2026-11-21T08:10:01Z',
};

describe('searching tickets', () => {
  it('builds one Zendesk search query from the filters', () => {
    expect(
      ticketQuery({
        status: ['new', 'open'],
        assignee: 'me',
        groupId: '98738',
        requester: 'jane doe',
        priority: ['urgent'],
        tags: ['vip'],
        createdAfter: '2026-11-01',
        query: 'printer',
      }),
    ).toBe('type:ticket status:new status:open assignee:me group:98738 requester:"jane doe" priority:urgent tags:vip created>=2026-11-01 printer');
  });

  it('asks for one page, newest change first, and refuses an id that is not digits', async () => {
    const { gw, fetchImpl } = gateway({ [`GET ${BASE}/search`]: { body: { results: [TICKET], count: 1, next_page: null } } });
    const result = await gw.callTool('search_tickets', { assignee: 'none', status: ['open'], perPage: 50 });
    expect(result.isError).toBeUndefined();
    expect(calls(fetchImpl)[0]).toMatchObject({
      path: '/search',
      query: { query: 'type:ticket status:open assignee:none', sort_by: 'updated_at', sort_order: 'desc', page: '1', per_page: '50' },
    });
    const refused = await gw.callTool('search_tickets', { groupId: '98738 OR 1' });
    expect(refused.isError).toBe(true);
  });
});

describe('reading a ticket', () => {
  it('gives the conversation without the client metadata Zendesk keeps, with the authors', async () => {
    const { gw, fetchImpl } = gateway({
      [`GET ${BASE}/tickets/35436`]: { body: { ticket: TICKET } },
      [`GET ${BASE}/tickets/35436/comments`]: {
        body: {
          comments: [
            {
              id: 1274,
              type: 'Comment',
              author_id: 20978392,
              body: 'It is on fire.',
              plain_body: 'It is on fire.',
              public: true,
              created_at: '2026-11-20T22:55:29Z',
              attachments: [{ id: 498483, file_name: 'photo.png', content_type: 'image/png', size: 2532, content_url: 'https://acme.zendesk.com/attachments/token/x/?name=photo.png' }],
              metadata: { system: { ip_address: '203.0.113.7', location: 'Somewhere' }, via: { channel: 'web' } },
            },
          ],
          users: [{ id: 20978392, name: 'Jane Doe', role: 'end-user', email: 'jane@example.test' }],
          count: 1,
        },
      },
    });
    const result = await gw.callTool('get_ticket', { ticketId: '35436', includeComments: true });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toEqual({
      ticket: { ticket: TICKET },
      comments: {
        comments: [
          {
            id: '1274',
            authorId: '20978392',
            public: true,
            body: 'It is on fire.',
            createdAt: '2026-11-20T22:55:29Z',
            attachments: [
              {
                id: '498483',
                fileName: 'photo.png',
                contentType: 'image/png',
                size: 2532,
                contentUrl: expect.any(String) as unknown as string,
                inline: false,
              },
            ],
          },
        ],
        authors: [{ id: '20978392', name: 'Jane Doe', role: 'end-user' }],
        count: 1,
      },
    });
    expect(JSON.stringify(result)).not.toContain('203.0.113.7');
    expect(calls(fetchImpl)[1]?.query).toMatchObject({ include: 'users', sort_order: 'asc', per_page: '100' });
  });
});

describe('the queue overview', () => {
  it('counts each part with the search count, and a count that fails is null', async () => {
    const fetchImpl: typeof fetch = async input => {
      const query = new URL(String(input)).searchParams.get('query') ?? '';
      if (query.includes('status:hold')) return new Response('{}', { status: 500 });
      return Response.json({ count: query.length });
    };
    const { createZendeskGateway } = await import('../src/gateway.js');
    const gw = createZendeskGateway({ apiKey: 'test-key-not-real', baseUrl: BASE, fetchImpl, maxAttempts: 1 });
    const result = await gw.callTool('queue_overview', { groupId: '98738' });
    expect(result.isError).toBeUndefined();
    const data = result.structuredContent as Record<string, unknown>;
    expect(data.onHold).toBeNull();
    expect(data.groupId).toBe('98738');
    expect(data.new).toBe('type:ticket group:98738 status:new'.length);
    expect(data.unassigned).toBe('type:ticket group:98738 status<solved assignee:none'.length);
    expect(data.since).toBe(daysAgo(7));
  });

  it('counts the days back from now in UTC', () => {
    expect(daysAgo(7, new Date('2026-12-08T10:00:00Z'))).toBe('2026-12-01');
  });
});

describe('views', () => {
  it('lists the active views and counts them 20 at a time, keeping a stale count as null', async () => {
    const views = Array.from({ length: 21 }, (_, i) => ({ id: 100 + i, title: `View ${i}`, restriction: i === 0 ? { type: 'User', id: 5 } : null }));
    const { gw, fetchImpl } = gateway({
      [`GET ${BASE}/views/active`]: { body: { views } },
      [`GET ${BASE}/views/count_many`]: {
        body: { view_counts: [{ view_id: 100, value: 12, fresh: true }, { view_id: 101, value: 3, fresh: false }, { view_id: 120, value: 4, fresh: true }] },
      },
    });
    const result = await gw.callTool('list_views', { includeCounts: true });
    const list = (result.structuredContent as { views: Array<{ id: string; personal: boolean; ticketCount: number | null }> }).views;
    expect(list[0]).toEqual({ id: '100', title: 'View 0', personal: true, ticketCount: 12 });
    expect(list[1]?.ticketCount).toBeNull();
    expect(list[20]?.ticketCount).toBe(4);
    const counted = calls(fetchImpl).filter(call => call.path === '/views/count_many');
    expect(counted.map(call => call.query.ids?.split(',').length)).toEqual([20, 1]);
  });
});

describe('changing tickets', () => {
  const changed: Stub = { body: { ticket: { ...TICKET, status: 'pending' }, audit: { id: 1 } } };

  it('replies publicly or as an internal note, with the status in the same change', async () => {
    const { gw, fetchImpl } = gateway({ [`PUT ${BASE}/tickets/35436`]: changed });
    const result = await gw.callTool('reply_ticket', { ticketId: '35436', body: '<p>Hi</p>', html: true, public: false, status: 'pending' });
    expect(result.isError).toBeUndefined();
    expect(calls(fetchImpl)[0]?.body).toEqual({ ticket: { comment: { html_body: '<p>Hi</p>', public: false }, status: 'pending' } });
    expect((result.structuredContent as { status: string }).status).toBe('pending');
  });

  it('sends only the fields given, unassigns with "none" and adds or removes tags without replacing them', async () => {
    const { gw, fetchImpl } = gateway({ [`PUT ${BASE}/tickets/35436`]: changed });
    await gw.callTool('update_ticket', {
      ticketId: '35436',
      assigneeId: 'none',
      groupId: '98738',
      addTags: ['vip'],
      removeTags: ['spam'],
      customFields: [{ id: '360001', value: 'hardware' }],
      dueAt: null,
    });
    expect(calls(fetchImpl)[0]?.body).toEqual({
      ticket: {
        assignee_id: null,
        group_id: 98738,
        additional_tags: ['vip'],
        remove_tags: ['spam'],
        custom_fields: [{ id: 360001, value: 'hardware' }],
        due_at: null,
      },
    });
    const nothing = await gw.callTool('update_ticket', { ticketId: '35436' });
    expect(nothing.isError).toBe(true);
    expect(texts(nothing)[0]).toContain('Nothing to change');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('creates a ticket for a new requester by email', async () => {
    const { gw, fetchImpl } = gateway({ [`POST ${BASE}/tickets`]: { status: 201, body: { ticket: { ...TICKET, id: 9 } } } });
    const result = await gw.callTool('create_ticket', {
      subject: 'Printer',
      body: 'Caller says the printer is broken.',
      public: false,
      requesterEmail: 'jane@example.test',
      requesterName: 'Jane Doe',
      priority: 'high',
      tags: ['phone'],
    });
    expect(result.isError).toBeUndefined();
    expect(calls(fetchImpl)[0]?.body).toEqual({
      ticket: {
        subject: 'Printer',
        comment: { body: 'Caller says the printer is broken.', public: false },
        requester: { email: 'jane@example.test', name: 'Jane Doe' },
        priority: 'high',
        tags: ['phone'],
      },
    });
    const both = await gw.callTool('create_ticket', { subject: 'S', body: 'B', requesterEmail: 'jane@example.test', requesterId: '1' });
    expect(both.isError).toBe(true);
  });

  it("applies a macro with Zendesk's own preview: its fields and its reply, nothing else", async () => {
    const { gw, fetchImpl } = gateway({
      [`GET ${BASE}/tickets/35436/macros/31/apply`]: {
        body: {
          result: {
            ticket: { id: 35436, url: 'https://acme.zendesk.com/api/v2/tickets/35436.json', status: 'solved', group_id: 98738, tags: ['refund'] },
            comment: { body: 'We have refunded you.', html_body: '<p>We have refunded you.</p>', public: true },
          },
        },
      },
      [`PUT ${BASE}/tickets/35436`]: changed,
    });
    const preview = await gw.callTool('preview_macro', { ticketId: '35436', macroId: '31' });
    expect(preview.structuredContent).toEqual({
      changes: { status: 'solved', group_id: 98738, tags: ['refund'] },
      comment: { body: 'We have refunded you.', public: true },
    });
    const applied = await gw.callTool('apply_macro', { ticketId: '35436', macroId: '31' });
    expect(applied.isError).toBeUndefined();
    expect(calls(fetchImpl).at(-1)?.body).toEqual({
      ticket: { status: 'solved', group_id: 98738, tags: ['refund'], comment: { html_body: '<p>We have refunded you.</p>', public: true } },
    });
  });

  it('merges into a target and answers the job, refusing a ticket merged into itself', async () => {
    const sameRequester = { tickets: [35436, 35437, 35438].map(id => ({ id, requester_id: 20978392 })) };
    const { gw, fetchImpl } = gateway({
      [`GET ${BASE}/tickets/show_many`]: { body: sameRequester },
      [`POST ${BASE}/tickets/35436/merge`]: { body: { job_status: { id: '8b726e606741012ffc2d782bcb7848fe', status: 'queued', total: 2 } } },
    });
    const result = await gw.callTool('merge_tickets', { targetTicketId: '35436', sourceTicketIds: ['35437', '35438'], targetComment: 'Merged' });
    expect(result.structuredContent).toMatchObject({ jobId: '8b726e606741012ffc2d782bcb7848fe', status: 'queued', total: 2 });
    expect(calls(fetchImpl)[0]).toMatchObject({ path: '/tickets/show_many', query: { ids: '35436,35437,35438' } });
    expect(calls(fetchImpl)[1]?.body).toEqual({
      ids: [35437, 35438],
      target_comment: 'Merged',
      target_comment_is_public: false,
      source_comment_is_public: false,
    });
    const self = await gw.callTool('merge_tickets', { targetTicketId: '35436', sourceTicketIds: ['35436'] });
    expect(self.isError).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('refuses to merge tickets from different requesters unless the caller allows it', async () => {
    const tickets = { tickets: [{ id: 1, requester_id: 5 }, { id: 2, requester_id: 6 }] };
    const { gw, fetchImpl } = gateway({
      [`GET ${BASE}/tickets/show_many`]: { body: tickets },
      [`POST ${BASE}/tickets/1/merge`]: { body: { job_status: { id: 'abc', status: 'queued' } } },
    });
    const refused = await gw.callTool('merge_tickets', { targetTicketId: '1', sourceTicketIds: ['2'] });
    expect(texts(refused)[0]).toContain('allowDifferentRequesters');
    expect(calls(fetchImpl).filter(call => call.method !== 'GET')).toEqual([]);
    const allowed = await gw.callTool('merge_tickets', { targetTicketId: '1', sourceTicketIds: ['2'], allowDifferentRequesters: true });
    expect(allowed.isError).toBeUndefined();
    expect(calls(fetchImpl).filter(call => call.method !== 'GET')).toHaveLength(1);
  });
});

describe('customers and organizations', () => {
  it('always creates a customer as an end user', async () => {
    const { gw, fetchImpl } = gateway({ [`POST ${BASE}/users`]: { status: 201, body: { user: { id: 11, name: 'Jane', role: 'end-user' } } } });
    const unasked = await gw.callTool('create_user', { name: 'Jane', organizationId: '21' });
    expect(texts(unasked)[0]).toContain('allowAccessChange');
    expect(fetchImpl).not.toHaveBeenCalled();
    const result = await gw.callTool('create_user', { name: 'Jane', email: 'jane@example.test', organizationId: '21', tags: ['vip'], allowAccessChange: true });
    expect(result.isError).toBeUndefined();
    expect(calls(fetchImpl)[0]?.body).toEqual({
      user: { name: 'Jane', organization_id: 21, tags: ['vip'], email: 'jane@example.test', role: 'end-user' },
    });
    const withRole = await gw.callTool('create_user', { name: 'Jane', role: 'admin' } as never);
    expect(withRole.isError).toBe(true);
  });

  it('changes a customer, and refuses an agent or administrator before anything is sent', async () => {
    const customer = gateway({
      [`GET ${BASE}/users/11`]: { body: { user: { id: 11, role: 'end-user' } } },
      [`PUT ${BASE}/users/11`]: { body: { user: { id: 11, role: 'end-user', phone: '+4512345678' } } },
    });
    expect((await customer.gw.callTool('update_user', { userId: '11', phone: '+4512345678' })).isError).toBeUndefined();
    expect(calls(customer.fetchImpl)[1]?.body).toEqual({ user: { phone: '+4512345678' } });

    const agent = gateway({ [`GET ${BASE}/users/12`]: { body: { user: { id: 12, role: 'admin' } } } });
    const refused = await agent.gw.callTool('update_user', { userId: '12', name: 'New' });
    expect(refused.isError).toBe(true);
    expect(texts(refused)[0]).toBe(NOT_A_CUSTOMER);
    expect(calls(agent.fetchImpl).map(call => call.method)).toEqual(['GET']);
  });

  it('finds organizations by the start of the name', async () => {
    const { gw, fetchImpl } = gateway({
      [`GET ${BASE}/organizations/autocomplete`]: { body: { organizations: [{ id: 21, name: 'Acme', domain_names: ['acme.test'] }], next_page: null } },
    });
    const result = await gw.callTool('search_organizations', { name: 'Ac' });
    expect(result.structuredContent).toEqual({
      organizations: [{ id: '21', name: 'Acme', domainNames: ['acme.test'], groupId: null, tags: [], notes: null, details: null, createdAt: null }],
      nextPage: null,
    });
    expect(calls(fetchImpl)[0]?.query).toMatchObject({ name: 'Ac' });
  });
});

describe('the connection check', () => {
  it('names the connected user, and a rejected key gives our own text', async () => {
    const ok = gateway({ [`GET ${BASE}/users/me`]: { body: { user: { id: 5, name: 'Agent', email: 'agent@example.test', role: 'agent', locale: 'da', time_zone: 'Copenhagen' } } } });
    expect((await ok.gw.callTool('whoami', {})).structuredContent).toEqual({
      id: '5',
      name: 'Agent',
      email: 'agent@example.test',
      role: 'agent',
      locale: 'da',
      timeZone: 'Copenhagen',
    });
    const rejected = gateway({ [`GET ${BASE}/users/me`]: { status: 401, body: { error: "Couldn't authenticate you" } } });
    const result = await rejected.gw.callTool('whoami', {});
    expect(result.isError).toBe(true);
    expect(result.failure).toEqual({ httpStatus: 401 });
    expect(texts(result)[0]).toContain('connection must be renewed');
    expect(texts(result)[0]).not.toContain('authenticate');
  });
});
