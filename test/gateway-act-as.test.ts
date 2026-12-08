// Act as a person (src/act-as.ts): the host's verified person reaches the handler through the call scope, a refusal
// comes back as `actAsRefused` with a fixed text, a malformed person refuses the call before anything is sent, and the
// email is never written to the audit or put in a result.
import { describe, expect, it } from 'vitest';
import { ActAsRefusedError, normaliseActAs } from '../src/act-as.js';
import { currentActAs } from '../src/zendesk/policy.js';
import { createZendeskGateway } from '../src/gateway.js';
import { BASE } from './helpers.js';

const KEY = 'Zq7pX2vK9mWb4TnR8yLc3HdJ6fGs1QeU';
const EMAIL = 'Mette.Hansen@Demobyg.zendesk';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/**
 * A gateway whose upstream records the person in scope at each request. The user search answers `users` when given,
 * and otherwise one active agent with the email searched for.
 */
function gateway(users?: unknown[], macro: unknown = { id: 31, actions: [{ field: 'status', value: 'solved' }] }) {
  const seen: Array<string | undefined> = [];
  const records: Array<Record<string, unknown>> = [];
  const requests: Array<{ method: string; url: string; body?: unknown }> = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    seen.push(currentActAs()?.email);
    const url = String(input);
    requests.push({ method: init?.method ?? 'GET', url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (url.startsWith(`${BASE}/users/search`)) {
      const email = (new URL(url).searchParams.get('query') ?? '').replace(/^email:/, '');
      return json({ users: users ?? [{ id: 501, email, role: 'agent', active: true, suspended: false }] });
    }
    if (url.startsWith(`${BASE}/macros/31`)) return json({ macro });
    if (url.includes('/macros/31/apply')) return json({ result: { ticket: { status: 'solved' }, comment: { body: 'Thanks', public: true } } });
    return json({ id: '101', name: 'n', ticket: { id: 101, status: 'open' } });
  };
  const gw = createZendeskGateway({
    apiKey: KEY,
    baseUrl: BASE,
    fetchImpl,
    maxAttempts: 1,
    policy: { enableWrites: true, audit: record => void records.push({ ...record }) },
  });
  return { gw, seen, records, requests };
}

describe('normaliseActAs', () => {
  it('takes a verified email, lowercased and trimmed, with an optional name', () => {
    expect(normaliseActAs(undefined)).toBeUndefined();
    expect(normaliseActAs({ email: `  ${EMAIL} ` })).toEqual({ email: EMAIL.toLowerCase() });
    expect(normaliseActAs({ email: EMAIL, name: ' Mette Hansen ' })).toEqual({ email: EMAIL.toLowerCase(), name: 'Mette Hansen' });
  });

  it('refuses anything that is not one', () => {
    for (const value of [{ email: 'a..b@zendesk.test' }, { email: '.a@zendesk.test' }, { email: 'a.@zendesk.test' }, { email: `${'a'.repeat(65)}@zendesk.test` }, null, 'x@y.dk', { email: 'no-at-sign' }, { email: 'a\u0000b@zendesk.test' }, { email: 'a b@zendesk.test' }, { email: EMAIL, name: null }, { email: 'a@b' }, { email: 7 }, { email: EMAIL, name: '' }, { email: EMAIL, name: 'a\nb' }, [EMAIL]]) {
      expect(() => normaliseActAs(value), JSON.stringify(value)).toThrow(ActAsRefusedError);
    }
  });
});

describe('a gateway call with actAs', () => {
  it('gives the handler the person through the call scope, and only for that call', async () => {
    const { gw, seen } = gateway();
    expect((await gw.callTool('create_organization', { name: 'n' }, { caller: 'p1', actAs: { email: EMAIL } })).isError).toBeUndefined();
    expect((await gw.callTool('create_organization', { name: 'n' }, { caller: 'p1' })).isError).toBeUndefined();
    // The person's lookup and the change both run with the person in scope; the second call has none.
    expect(seen).toEqual([EMAIL.toLowerCase(), EMAIL.toLowerCase(), undefined]);
  });

  it('answers a refusal with actAsRefused and a fixed text, never the email, and sends no change', async () => {
    const agent = { id: 501, email: EMAIL.toLowerCase(), role: 'agent', active: true, suspended: false };
    const cases: unknown[][] = [
      [],
      [agent, { ...agent, id: 502 }],
      [{ ...agent, role: 'end-user' }],
      [{ ...agent, suspended: true }],
      [{ ...agent, email: 'someone.else@demobyg.zendesk' }],
    ];
    for (const users of cases) {
      const { gw, requests } = gateway(users);
      const result = await gw.callTool('reply_ticket', { ticketId: '101', body: 'Hi', public: true }, { caller: 'p1', actAs: { email: EMAIL } });
      expect(result.isError, JSON.stringify(users)).toBe(true);
      expect(result.actAsRefused).toBe('no_user');
      expect(JSON.stringify(result).toLowerCase()).not.toContain(EMAIL.toLowerCase());
      expect(requests.filter(request => request.method !== 'GET')).toEqual([]);
    }
  });

  it("puts the person's own Zendesk user on the change: the comment's author and the new ticket's submitter", async () => {
    const agent = { id: 501, email: EMAIL.toLowerCase(), role: 'agent', active: true };
    const { gw, requests } = gateway([agent, { id: 777, email: 'other@demobyg.zendesk', role: 'agent' }]);
    const reply = await gw.callTool('reply_ticket', { ticketId: '101', body: 'Hi', public: false }, { actAs: { email: EMAIL } });
    expect(reply.isError).toBeUndefined();
    const created = await gw.callTool('create_ticket', { subject: 'S', body: 'B', requesterId: '9' }, { actAs: { email: EMAIL } });
    expect(created.isError).toBeUndefined();
    const writes = requests.filter(request => request.method !== 'GET');
    expect(writes[0]?.body).toEqual({ ticket: { comment: { body: 'Hi', public: false, author_id: 501 } } });
    expect(writes[1]?.body).toMatchObject({ ticket: { submitter_id: 501, requester_id: 9 } });
    const lookup = new URL(requests[0]!.url);
    expect(lookup.searchParams.get('query')).toBe(`email:${EMAIL.toLowerCase()}`);
  });

  it('refuses every change for a person without a Zendesk agent user, and sends nothing', async () => {
    const changes: Array<[string, Record<string, unknown>]> = [
      ['create_ticket', { subject: 'S', body: 'B', requesterId: '9' }],
      ['reply_ticket', { ticketId: '101', body: 'Hi', public: false }],
      ['update_ticket', { ticketId: '101', status: 'open' }],
      ['update_tickets', { items: [{ ticketId: '101', status: 'open' }, { ticketId: '102', status: 'open' }] }],
      ['apply_macro', { ticketId: '101', macroId: '31' }],
      ['merge_tickets', { targetTicketId: '101', sourceTicketIds: ['102'] }],
      ['create_user', { name: 'Ny Kunde' }],
      ['update_user', { userId: '9', phone: '+4512345678' }],
      ['create_organization', { name: 'n' }],
      ['create_organizations', { items: [{ name: 'a' }, { name: 'b' }] }],
      ['update_organization', { organizationId: '7', notes: 'x' }],
    ];
    for (const [tool, args] of changes) {
      const { gw, requests } = gateway([]);
      const result = await gw.callTool(tool, args as never, { actAs: { email: EMAIL } });
      expect(result, tool).toMatchObject({ isError: true, actAsRefused: 'no_user' });
      expect(requests.map(request => new URL(request.url).pathname), tool).toEqual(['/api/v2/users/search']);
    }
  });

  it("refuses a macro that refers to the current user for a person, since Zendesk would fill in the connected user", async () => {
    for (const value of ['current_user', ['current_user'], 'Hi {{current_user.first_name}} here']) {
      const { gw, requests } = gateway(undefined, { id: 31, actions: [{ field: 'comment_value', value }] });
      const result = await gw.callTool('apply_macro', { ticketId: '101', macroId: '31' }, { actAs: { email: EMAIL } });
      expect(result.isError, JSON.stringify(value)).toBe(true);
      expect(requests.filter(request => request.method !== 'GET')).toEqual([]);
    }
    const { gw, requests } = gateway();
    const applied = await gw.callTool('apply_macro', { ticketId: '101', macroId: '31' }, { actAs: { email: EMAIL } });
    expect(applied.isError).toBeUndefined();
    expect(requests.at(-1)?.body).toEqual({ ticket: { status: 'solved', comment: { body: 'Thanks', public: true, author_id: 501 } } });
  });

  it('without a person, a change goes as the key with no author set', async () => {
    const { gw, requests } = gateway();
    expect((await gw.callTool('reply_ticket', { ticketId: '101', body: 'Hi', public: true })).isError).toBeUndefined();
    expect(requests).toHaveLength(1);
    expect(requests[0]?.body).toEqual({ ticket: { comment: { body: 'Hi', public: true } } });
  });

  it('refuses a malformed person before anything is sent, null included', async () => {
    for (const actAs of [{ email: 'not an email' }, null, { email: 'a\u0000b@zendesk.test' }]) {
      const { gw, seen } = gateway();
      const result = await gw.callTool('create_organization', { name: 'n' }, { caller: 'p1', actAs: actAs as never });
      expect(result, JSON.stringify(actAs)).toMatchObject({ isError: true, actAsRefused: 'invalid' });
      expect(seen).toEqual([]);
    }
  });

  it('keeps the person of each call to that call when calls run at the same time', async () => {
    const { gw, seen } = gateway();
    await Promise.all([
      gw.callTool('create_organization', { name: 'a' }, { actAs: { email: 'a@demobyg.zendesk' } }),
      gw.callTool('create_organization', { name: 'b' }, { actAs: { email: 'b@demobyg.zendesk' } }),
      gw.callTool('create_organization', { name: 'c' }),
    ]);
    expect([...new Set(seen)].sort()).toEqual(['a@demobyg.zendesk', 'b@demobyg.zendesk', undefined].sort());
    expect(seen).toHaveLength(5);
  });

  it('never writes the email to the audit', async () => {
    const { gw, records } = gateway();
    await gw.callTool('get_ticket', { ticketId: '101' }, { caller: 'p1', actAs: { email: EMAIL } });
    await gw.callTool('create_organization', { name: 'n' }, { caller: 'p1', actAs: { email: EMAIL } });
    expect(records.length).toBeGreaterThan(0);
    expect(JSON.stringify(records).toLowerCase()).not.toContain(EMAIL.toLowerCase());
  });

  it('keeps actAsRefused only on an error result', async () => {
    const { gw } = gateway();
    const result = await gw.callTool('get_ticket', { ticketId: '101' }, { actAs: { email: EMAIL } });
    expect(result.isError).toBeUndefined();
    expect('actAsRefused' in result).toBe(false);
  });
});

describe('the refusal of a malformed person', () => {
  it('is the same fixed result whatever the key, also for a key that shares a piece with a field name', async () => {
    // A key the first filter admits that shares a piece with the result's field name actAsRefused, and one that
    // shares nothing: the refusal is our own text, and it reads the same for both.
    const results = [];
    for (const apiKey of ['Zq7pactAsRK9mWb4TnR8yLc3Hd', 'Zq7pX2vK9mWb4TnR8yLc3HdJ6f']) {
      const gw = createZendeskGateway({ apiKey, baseUrl: BASE, fetchImpl: async () => json({}), maxAttempts: 1, policy: { enableWrites: true } });
      const result = await gw.callTool('create_organization', { name: 'n' }, { actAs: null as never });
      expect(result.isError).toBe(true);
      expect(result.actAsRefused).toBe('invalid');
      expect(JSON.stringify(result)).not.toContain(apiKey);
      results.push(result);
    }
    expect(results[0]).toEqual(results[1]);
  });

  it('keeps dotted addresses that are valid', () => {
    expect(normaliseActAs({ email: 'mette.k.hansen@demobyg.zendesk' })).toEqual({ email: 'mette.k.hansen@demobyg.zendesk' });
  });
});
