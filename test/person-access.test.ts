// A call made for a person (actAs) reads and changes as that person: `me` is the person, and the limits Zendesk puts
// on them (which tickets they see, internal notes only, what their custom role allows) are kept by the server too, so a
// shared key cannot be used to do more than the person could in Zendesk. Anything unclear refuses the call.
import { describe, expect, it } from 'vitest';
import { createZendeskGateway } from '../src/gateway.js';
import { PERSON_REFUSAL_TEXTS } from '../src/zendesk/acting.js';
import { BASE } from './helpers.js';

const KEY = 'Zq7pX2vK9mWb4TnR8yLc3HdJ6fGs1QeU'; // gitleaks:allow (a made-up key for the tests)
const EMAIL = 'agent@example-support.test';
const ME = 501;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

type Route = (url: URL, init?: RequestInit) => Response | undefined;

const ticket = (id: number, fields: Record<string, unknown> = {}) => ({
  id,
  subject: `T${id}`,
  status: 'open',
  requester_id: 9,
  assignee_id: ME,
  group_id: 70,
  organization_id: 80,
  tags: [],
  ...fields,
});

function setup(person: Record<string, unknown>, route: Route = () => undefined) {
  const requests: Array<{ method: string; path: string; query: Record<string, string>; body?: unknown }> = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const path = url.pathname.replace('/api/v2', '');
    requests.push({
      method: init?.method ?? 'GET',
      path,
      query: Object.fromEntries(url.searchParams),
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    });
    const own = route(url, init);
    if (own) return own;
    if (path === '/users/search') return json({ users: [{ id: ME, email: EMAIL, role: 'agent', active: true, ...person }] });
    if (path === `/users/${ME}/group_memberships`) return json({ group_memberships: [{ group_id: 70 }, { group_id: 71 }], next_page: null });
    if (path === `/users/${ME}/organization_memberships`) return json({ organization_memberships: [{ organization_id: 80 }], next_page: null });
    const match = /^\/tickets\/(\d+)$/.exec(path);
    if (match) {
      const id = Number(match[1]);
      return json({ ticket: id === 102 ? ticket(102, { assignee_id: 777, group_id: 99, organization_id: 98, requester_id: 8 }) : ticket(id) });
    }
    return json({ ticket: ticket(101), job_status: { id: 'j1', status: 'queued' } });
  };
  const gw = createZendeskGateway({ apiKey: KEY, baseUrl: BASE, fetchImpl, maxAttempts: 1, policy: { enableWrites: true } });
  const call = (tool: string, args: Record<string, unknown>) => gw.callTool(tool, args as never, { actAs: { email: EMAIL } });
  const writes = () => requests.filter(request => request.method !== 'GET');
  return { gw, call, requests, writes };
}

const text = (result: { content: Array<{ text: string }> }) => result.content[0]?.text ?? '';

describe('reading as the person', () => {
  it('makes "me" the person, not the connected user', async () => {
    const { call, requests } = setup({}, url => (url.pathname === '/api/v2/search' ? json({ results: [], count: 0 }) : undefined));
    await call('search_tickets', { assignee: 'me', status: ['open'] });
    expect(requests.find(r => r.path === '/search')?.query.query).toBe(`type:ticket status:open assignee:${ME}`);
  });

  it('limits a search to the tickets the person may see and leaves out anything else the search answered', async () => {
    const { call, requests } = setup({ ticket_restriction: 'assigned', restricted_agent: true }, url =>
      url.pathname === '/api/v2/search'
        ? json({ results: [ticket(101), ticket(102, { assignee_id: 777 })], count: 2, next_page: null })
        : undefined,
    );
    const result = await call('search_tickets', { query: 'printer' });
    expect(requests.find(r => r.path === '/search')?.query.query).toBe(`type:ticket assignee:${ME} printer`);
    const data = result.structuredContent as { tickets: Array<{ id: string }>; count: number | null };
    expect(data.tickets.map(t => t.id)).toEqual(['101']);
    expect(data.count).toBeNull();
  });

  it("limits a search to the person's groups, and asks nothing when they have none", async () => {
    const { call, requests } = setup({ ticket_restriction: 'groups' }, url =>
      url.pathname === '/api/v2/search' ? json({ results: [ticket(101)], count: 1 }) : undefined,
    );
    await call('search_tickets', {});
    expect(requests.find(r => r.path === '/search')?.query.query).toBe('type:ticket group:70 group:71');

    const none = setup({ ticket_restriction: 'groups' }, url =>
      url.pathname.endsWith('/group_memberships') ? json({ group_memberships: [] }) : undefined,
    );
    const empty = await none.call('search_tickets', {});
    expect(empty.structuredContent).toEqual({ tickets: [], count: 0, nextPage: null });
    expect(none.requests.some(r => r.path === '/search')).toBe(false);
  });

  it('refuses a ticket the person may not see, and gives one they may', async () => {
    const { call } = setup({ ticket_restriction: 'organization' });
    const refused = await call('get_ticket', { ticketId: '102' });
    expect(refused.isError).toBe(true);
    expect(text(refused)).toBe(PERSON_REFUSAL_TEXTS.ticket);
    expect((await call('get_ticket', { ticketId: '101' })).isError).toBeUndefined();
    expect((await call('get_ticket_metrics', { ticketId: '102' })).isError).toBe(true);
    expect((await call('preview_macro', { ticketId: '102', macroId: '5' })).isError).toBe(true);
  });

  it('gives no count for a person who sees only some tickets, since free text can widen the search', async () => {
    const { call } = setup({ ticket_restriction: 'groups' }, url =>
      url.pathname === '/api/v2/search' ? json({ results: [ticket(101)], count: 40, next_page: null }) : undefined,
    );
    const result = await call('search_tickets', { query: 'refund group:72' });
    expect(result.structuredContent).toMatchObject({ tickets: [{ id: '101' }], count: null });
  });

  it('narrows the access with a filter on the same keyword, never widens it (Zendesk reads repeats as "or")', async () => {
    const { call, requests } = setup({ ticket_restriction: 'groups' }, url =>
      url.pathname === '/api/v2/search' ? json({ results: [], count: 0 }) : url.pathname.endsWith('/search/count') ? json({ count: 4 }) : undefined,
    );
    await call('search_tickets', { groupId: '70' });
    expect(requests.filter(r => r.path === '/search').at(-1)?.query.query).toBe('type:ticket group:70');
    const before = requests.length;
    expect((await call('search_tickets', { groupId: '99' })).structuredContent).toEqual({ tickets: [], count: 0, nextPage: null });
    const outside = await call('queue_overview', { groupId: '99' });
    expect(outside.structuredContent).toMatchObject({ new: 0, open: 0, createdLast7Days: 0 });
    expect(requests.slice(before).some(r => r.path === '/search' || r.path === '/search/count')).toBe(false);
    await call('queue_overview', { groupId: '71' });
    expect(requests.filter(r => r.path === '/search/count').every(r => r.query.query?.startsWith('type:ticket group:71 '))).toBe(true);

    const own = setup({ ticket_restriction: 'assigned' });
    expect((await own.call('search_tickets', { assignee: '777' })).structuredContent).toMatchObject({ tickets: [], count: 0 });
    expect(own.requests.some(r => r.path === '/search')).toBe(false);
  });

  it("counts the queue within the person's tickets", async () => {
    const { call, requests } = setup({ ticket_restriction: 'requested' }, url =>
      url.pathname.endsWith('/search/count') ? json({ count: 3 }) : undefined,
    );
    await call('queue_overview', {});
    const counts = requests.filter(r => r.path === '/search/count').map(r => r.query.query);
    expect(counts.length).toBe(8);
    expect(counts.every(query => query?.startsWith(`type:ticket requester:${ME} `))).toBe(true);
  });

  it("filters ratings to the person's tickets, and refuses them when they cannot be limited", async () => {
    const ratings = { satisfaction_ratings: [{ id: 1, assignee_id: ME, group_id: 70 }, { id: 2, assignee_id: 777, group_id: 99 }] };
    const assigned = setup({ ticket_restriction: 'assigned' }, url => (url.pathname.endsWith('/satisfaction_ratings') ? json(ratings) : undefined));
    const result = await assigned.call('list_satisfaction_ratings', {});
    expect((result.structuredContent as { ratings: Array<{ id: string }> }).ratings.map(r => r.id)).toEqual(['1']);
    const requested = setup({ ticket_restriction: 'requested' });
    const refused = await requested.call('list_satisfaction_ratings', {});
    expect(text(refused)).toBe(PERSON_REFUSAL_TEXTS.ratings);
    expect(requested.requests.some(r => r.path === '/satisfaction_ratings')).toBe(false);
  });

  it('refuses rather than guess when the restriction is unknown or cannot be read', async () => {
    for (const person of [
      { ticket_restriction: 'something_new' },
      { restricted_agent: true },
      { ticket_restriction: 'groups', __pages: true },
    ]) {
      const { call, requests } = setup(person, url =>
        'ticket_restriction' in person && (person as { __pages?: boolean }).__pages && url.pathname.endsWith('/group_memberships')
          ? json({ group_memberships: [{ group_id: 70 }], next_page: `${BASE}/users/${ME}/group_memberships?page=2` })
          : undefined,
      );
      const result = await call('search_tickets', {});
      expect(text(result), JSON.stringify(person)).toBe(PERSON_REFUSAL_TEXTS.unknown_access);
      expect(requests.some(r => r.path === '/search')).toBe(false);
    }
  });
});

describe('changing as the person', () => {
  it('refuses a public reply from a person who may only write internal notes, and lets a note through', async () => {
    const { call, writes } = setup({ only_private_comments: true });
    const refused = await call('reply_ticket', { ticketId: '101', body: 'Hi', public: true });
    expect(text(refused)).toBe(PERSON_REFUSAL_TEXTS.public_comment);
    expect((await call('create_ticket', { subject: 'S', body: 'B', requesterId: '9', public: true })).isError).toBe(true);
    expect(writes()).toEqual([]);
    expect((await call('reply_ticket', { ticketId: '101', body: 'Note', public: false })).isError).toBeUndefined();
    expect(writes()).toHaveLength(1);
  });

  it('refuses a change to a ticket the person may not see, before anything is sent', async () => {
    const { call, writes } = setup({ ticket_restriction: 'assigned' });
    for (const [tool, args] of [
      ['reply_ticket', { ticketId: '102', body: 'Hi', public: false }],
      ['update_ticket', { ticketId: '102', status: 'solved' }],
      ['apply_macro', { ticketId: '102', macroId: '5' }],
      ['merge_tickets', { targetTicketId: '101', sourceTicketIds: ['102'] }],
    ] as const) {
      const result = await call(tool, args);
      expect(text(result), tool).toBe(PERSON_REFUSAL_TEXTS.ticket);
    }
    expect(writes()).toEqual([]);
  });

  it("marks a batch row on someone else's ticket as failed and changes the rest", async () => {
    const { call, writes } = setup({ ticket_restriction: 'assigned' });
    const result = await call('update_tickets', { items: [{ ticketId: '101', status: 'pending' }, { ticketId: '102', status: 'pending' }] });
    const outcome = result.structuredContent as { ok: number; failed: number; items: Array<{ status: string; reason?: string }> };
    expect(outcome.ok).toBe(1);
    expect(outcome.failed).toBe(1);
    expect(outcome.items[1]?.reason).toBe(PERSON_REFUSAL_TEXTS.ticket);
    expect(writes().map(w => w.path)).toEqual(['/tickets/101']);
  });

  it("keeps to what the person's custom role allows, and refuses when the role cannot be read", async () => {
    const roles = (configuration: Record<string, unknown>) => (url: URL) =>
      url.pathname.endsWith('/custom_roles') ? json({ custom_roles: [{ id: 33, configuration }] }) : undefined;
    const noEditing = setup({ custom_role_id: 33 }, roles({ ticket_editing: false, ticket_merge: false }));
    expect(text(await noEditing.call('update_ticket', { ticketId: '101', status: 'solved' }))).toBe(PERSON_REFUSAL_TEXTS.ticket_editing);
    expect(text(await noEditing.call('reply_ticket', { ticketId: '101', body: 'Hi', public: false, status: 'pending' }))).toBe(
      PERSON_REFUSAL_TEXTS.ticket_editing,
    );
    expect(noEditing.writes()).toEqual([]);
    // An internal note without a status change is not an edit.
    expect((await noEditing.call('reply_ticket', { ticketId: '101', body: 'Note', public: false })).isError).toBeUndefined();

    const noMerge = setup({ custom_role_id: 33 }, roles({ ticket_editing: true, ticket_merge: false }));
    expect(text(await noMerge.call('merge_tickets', { targetTicketId: '101', sourceTicketIds: ['103'] }))).toBe(PERSON_REFUSAL_TEXTS.merge);

    const privateOnly = setup({ custom_role_id: 33 }, roles({ ticket_comment_access: 'private' }));
    expect(text(await privateOnly.call('reply_ticket', { ticketId: '101', body: 'Hi', public: true }))).toBe(PERSON_REFUSAL_TEXTS.public_comment);

    const readonlyProfiles = setup({ custom_role_id: 33 }, url =>
      url.pathname.endsWith('/custom_roles')
        ? json({ custom_roles: [{ id: 33, configuration: { end_user_profile_access: 'readonly', organization_editing: false } }] })
        : url.pathname === '/api/v2/users/9'
          ? json({ user: { id: 9, role: 'end-user' } })
          : undefined,
    );
    expect(text(await readonlyProfiles.call('update_user', { userId: '9', phone: '1' }))).toBe(PERSON_REFUSAL_TEXTS.end_users);
    expect(text(await readonlyProfiles.call('create_organization', { name: 'n' }))).toBe(PERSON_REFUSAL_TEXTS.organizations);
    expect(readonlyProfiles.writes()).toEqual([]);

    const unreadable = setup({ custom_role_id: 33 }, url => (url.pathname.endsWith('/custom_roles') ? json({}, 403) : undefined));
    expect(text(await unreadable.call('update_ticket', { ticketId: '101', status: 'solved' }))).toBe(PERSON_REFUSAL_TEXTS.unknown_access);
    expect(unreadable.writes()).toEqual([]);
  });

  it('lets a customer be changed within the person\'s organizations when the role says so', async () => {
    const route = (orgId: number) => (url: URL) =>
      url.pathname.endsWith('/custom_roles')
        ? json({ custom_roles: [{ id: 33, configuration: { end_user_profile_access: 'edit-within-org' } }] })
        : url.pathname === '/api/v2/users/9' && (url.searchParams.size === 0)
          ? json({ user: { id: 9, role: 'end-user', organization_id: orgId } })
          : undefined;
    const inside = setup({ custom_role_id: 33 }, route(80));
    expect((await inside.call('update_user', { userId: '9', phone: '1' })).isError).toBeUndefined();
    const outside = setup({ custom_role_id: 33 }, route(81));
    expect(text(await outside.call('update_user', { userId: '9', phone: '1' }))).toBe(PERSON_REFUSAL_TEXTS.end_users);
  });

  it("writes an escalation note as the person, and lets a note alone through a role that may not edit tickets", async () => {
    const roles = (url: URL) =>
      url.pathname.endsWith('/custom_roles') ? json({ custom_roles: [{ id: 33, configuration: { ticket_editing: false } }] }) : undefined;
    const { call, writes } = setup({ custom_role_id: 33 }, roles);
    expect((await call('update_ticket', { ticketId: '101', note: 'Why' })).isError).toBeUndefined();
    expect(writes()[0]?.body).toEqual({ ticket: { comment: { body: 'Why', public: false, author_id: ME } } });
    expect(text(await call('update_ticket', { ticketId: '101', note: 'Why', priority: 'high' }))).toBe(PERSON_REFUSAL_TEXTS.ticket_editing);
  });

  it('checks nothing more for an administrator', async () => {
    const { call, requests } = setup({ role: 'admin', ticket_restriction: 'assigned', only_private_comments: true, custom_role_id: 33 });
    expect((await call('reply_ticket', { ticketId: '102', body: 'Hi', public: true })).isError).toBeUndefined();
    expect(requests.map(r => r.path)).toEqual(['/users/search', '/tickets/102']);
  });
});
