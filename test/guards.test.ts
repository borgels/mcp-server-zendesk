// Guards against a model that is led by text in a ticket or an email: nothing is emailed to a new address, no
// customer gets access to another organization's tickets and no public reply goes out unless the caller says so
// explicitly, and the audit records those choices.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createZendeskGateway } from '../src/gateway.js';
import { NEW_RECIPIENT_NEEDED, UPDATE_TICKETS_STATUS_MAX } from '../src/zendesk/tickets.js';
import { ACCESS_CHANGE_NEEDED } from '../src/zendesk/people.js';
import { BASE, gateway, texts } from './helpers.js';

const originalEnv = { ...process.env };
beforeEach(() => {
  for (const name of Object.keys(process.env)) if (name.startsWith('ZENDESK_')) delete process.env[name];
  process.env.ZENDESK_ENABLE_WRITES = 'true';
});
afterEach(() => {
  process.env = { ...originalEnv };
});

const bodies = (fetchImpl: { mock: { calls: unknown[][] } }) =>
  fetchImpl.mock.calls
    .filter(([, init]) => (init as RequestInit | undefined)?.method !== undefined && (init as RequestInit).method !== 'GET')
    .map(([, init]) => JSON.parse(String((init as RequestInit).body)) as Record<string, unknown>);

describe('a new ticket', () => {
  it('starts with an internal note unless public is given', async () => {
    const { gw, fetchImpl } = gateway({ [`POST ${BASE}/tickets`]: { body: { ticket: { id: 1 } } } });
    await gw.callTool('create_ticket', { subject: 'S', body: 'B', requesterId: '9' });
    expect(bodies(fetchImpl)[0]).toMatchObject({ ticket: { comment: { body: 'B', public: false } } });
  });

  it('needs newRecipient to email its first message to a requester', async () => {
    const { gw, fetchImpl } = gateway({ [`POST ${BASE}/tickets`]: { body: { ticket: { id: 1 } } } });
    const refused = await gw.callTool('create_ticket', { subject: 'S', body: 'B', requesterEmail: 'someone@example.test', public: true });
    expect(texts(refused)[0]).toBe(NEW_RECIPIENT_NEEDED);
    expect(fetchImpl).not.toHaveBeenCalled();
    const sent = await gw.callTool('create_ticket', {
      subject: 'S',
      body: 'B',
      requesterEmail: 'someone@example.test',
      public: true,
      newRecipient: true,
    });
    expect(sent.isError).toBeUndefined();
    expect(bodies(fetchImpl)[0]).toMatchObject({ ticket: { comment: { public: true }, requester: { email: 'someone@example.test' } } });
    // Without a requester the agent is the requester: nobody new is emailed.
    expect((await gw.callTool('create_ticket', { subject: 'S', body: 'B', public: true })).isError).toBeUndefined();
  });
});

describe('a change of recipients or access', () => {
  it('needs newRecipient for a new requester', async () => {
    const { gw, fetchImpl } = gateway({ [`PUT ${BASE}/tickets/5`]: { body: { ticket: { id: 5 } } } });
    expect(texts(await gw.callTool('update_ticket', { ticketId: '5', requesterId: '9' }))[0]).toBe(NEW_RECIPIENT_NEEDED);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect((await gw.callTool('update_ticket', { ticketId: '5', requesterId: '9', newRecipient: true })).isError).toBeUndefined();
  });

  it("needs allowAccessChange for a customer's organization and an organization's email domains", async () => {
    const { gw, fetchImpl } = gateway({
      [`GET ${BASE}/users/11`]: { body: { user: { id: 11, role: 'end-user' } } },
      [`PUT ${BASE}/users/11`]: { body: { user: { id: 11, role: 'end-user' } } },
      [`PUT ${BASE}/organizations/21`]: { body: { organization: { id: 21 } } },
      [`POST ${BASE}/organizations`]: { body: { organization: { id: 22 } } },
    });
    for (const [tool, args] of [
      ['update_user', { userId: '11', organizationId: '21' }],
      ['update_organization', { organizationId: '21', domainNames: ['example.test'] }],
      ['create_organization', { name: 'N', domainNames: ['example.test'] }],
    ] as const) {
      expect(texts(await gw.callTool(tool, args as never))[0], tool).toBe(ACCESS_CHANGE_NEEDED);
    }
    const batch = await gw.callTool('create_organizations', { items: [{ name: 'A', domainNames: ['example.test'] }] });
    expect(batch.isError).toBe(true);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect((await gw.callTool('update_user', { userId: '11', organizationId: '21', allowAccessChange: true })).isError).toBeUndefined();
    expect(
      (await gw.callTool('update_organization', { organizationId: '21', domainNames: ['example.test'], allowAccessChange: true })).isError,
    ).toBeUndefined();
  });
});

describe('macros', () => {
  it('apply and preview the reply as an internal note unless the macro makes it public', async () => {
    const { gw, fetchImpl } = gateway({
      [`GET ${BASE}/tickets/5/macros/31/apply`]: { body: { result: { ticket: { status: 'pending' }, comment: { body: 'Hi' } } } },
      [`PUT ${BASE}/tickets/5`]: { body: { ticket: { id: 5 } } },
    });
    const preview = await gw.callTool('preview_macro', { ticketId: '5', macroId: '31' });
    expect(preview.structuredContent).toMatchObject({ comment: { body: 'Hi', public: false } });
    await gw.callTool('apply_macro', { ticketId: '5', macroId: '31' });
    expect(bodies(fetchImpl)[0]).toEqual({ ticket: { status: 'pending', comment: { body: 'Hi', public: false } } });
  });
});

describe('many tickets at once', () => {
  it(`changes the status of at most ${UPDATE_TICKETS_STATUS_MAX} tickets per call`, async () => {
    const { gw, fetchImpl } = gateway();
    const items = Array.from({ length: UPDATE_TICKETS_STATUS_MAX + 1 }, (_, i) => ({ ticketId: String(i + 1), status: 'solved' }));
    const refused = await gw.callTool('update_tickets', { items });
    expect(refused.isError).toBe(true);
    expect(texts(refused)[0]).toContain(`At most ${UPDATE_TICKETS_STATUS_MAX} rows`);
    expect(fetchImpl).not.toHaveBeenCalled();
    // A custom status is a status change too, alone or mixed with status.
    const custom = items.map((item, i) => (i % 2 ? { ticketId: item.ticketId, customStatusId: '81' } : item));
    const refusedCustom = await gw.callTool('update_tickets', { items: custom });
    expect(texts(refusedCustom)[0]).toContain(`At most ${UPDATE_TICKETS_STATUS_MAX} rows`);
    expect(fetchImpl).not.toHaveBeenCalled();
    // Other fields are not limited.
    const tags = Array.from({ length: 60 }, (_, i) => ({ ticketId: String(i + 1), addTags: ['x'] }));
    await gw.callTool('update_tickets', { items: tags });
    expect(fetchImpl).toHaveBeenCalledTimes(60);
  });
});

describe('the audit', () => {
  it('records whether a comment is public, the status, the assignee and every explicit yes', async () => {
    const records: Array<Record<string, unknown>> = [];
    const gw = createZendeskGateway({
      apiKey: 'Zq7pX2vK9mWb4TnR8yLc3HdJ6fGs1QeU', // gitleaks:allow (a made-up key for the tests)
      baseUrl: BASE,
      fetchImpl: async () => Response.json({ ticket: { id: 5 } }),
      policy: { enableWrites: true, audit: record => void records.push(record as Record<string, unknown>) },
    });
    await gw.callTool('reply_ticket', { ticketId: '5', body: 'Secret text', public: true, status: 'solved' });
    await gw.callTool('update_ticket', { ticketId: '5', assigneeId: '77', requesterId: '9', newRecipient: true });
    await gw.callTool('create_ticket', { subject: 'S', body: 'B', requesterEmail: 'x@example.test', public: true, newRecipient: true });
    const starts = records.filter(record => record.action === 'start').map(record => record.target as Record<string, unknown>);
    expect(starts[0]).toMatchObject({ ticketId: '5', public: true, status: 'solved' });
    expect(starts[1]).toMatchObject({ ticketId: '5', assigneeId: '77', requesterId: '9', newRecipient: true });
    expect(starts[2]).toMatchObject({ public: true, newRecipient: true });
    expect(starts[2]?.requesterEmailSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(records)).not.toContain('Secret text');
    expect(JSON.stringify(records)).not.toContain('x@example.test');
  });
});
