// A connection that several instances share: each renewal reads the refresh token the host holds now, can run under the
// host's lock, and is tried once more with the host's newer token when another instance renewed in the meantime.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createZendeskGateway } from '../src/gateway.js';
import { HOST_REFRESH_TOKEN_REFUSED, REFRESH_NOT_KEPT } from '../src/zendesk/client.js';

// Placeholder credentials, made up for these tests: no real OAuth client or account.
const CLIENT_SECRET = 'cs-Qm7Zr4Lp9Wx2Kv8TnB'; // gitleaks:allow
const FIRST_REFRESH = 'rt0-Hj3Nb8Vc5Xz2Mq7Gf'; // gitleaks:allow
const TOKEN_URL = 'https://acme.zendesk.com/oauth/tokens';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** A Zendesk that rotates refresh tokens: only the newest one works, and each renewal hands out a new one. */
function rotatingZendesk() {
  let generation = 0;
  let validRefresh = FIRST_REFRESH;
  const access = new Set<string>();
  const used: string[] = [];
  const fetchImpl: typeof fetch = async (url, init) => {
    if (String(url) === TOKEN_URL) {
      const body = JSON.parse(String(init?.body)) as { refresh_token: string };
      used.push(body.refresh_token);
      // Let concurrent requests interleave, as they would over a network.
      await new Promise(resolve => setTimeout(resolve, 5));
      if (body.refresh_token !== validRefresh) return json({ error: 'invalid_grant' }, 400);
      generation += 1;
      validRefresh = `rt${generation}-Pw4Ks9Dy6Lu1Ae3Ro`;
      const token = `at${generation}-Lc4Vp7Nh2Dj5Xa9Kf`;
      access.add(token);
      return json({ access_token: token, refresh_token: validRefresh, expires_in: 1800 });
    }
    const token = String(((init?.headers ?? {}) as Record<string, string>).Authorization ?? '').replace(/^Bearer /, '');
    return access.has(token) ? json({ ticket: { id: 1 } }) : json({ error: 'invalid_token' }, 401);
  };
  return { fetchImpl, used, newest: () => validRefresh };
}

/** The host's store of the connection's refresh token, shared by its instances. */
function store() {
  let token = FIRST_REFRESH;
  let held = Promise.resolve();
  return {
    read: () => token,
    save: (next: string) => {
      token = next;
    },
    lock: async <T>(work: () => Promise<T>): Promise<T> => {
      const before = held;
      let release = () => undefined as void;
      held = new Promise<void>(resolve => (release = resolve));
      await before;
      try {
        return await work();
      } finally {
        release();
      }
    },
  };
}

function instance(fetchImpl: typeof fetch, host: ReturnType<typeof store>, withLock: boolean) {
  return createZendeskGateway({
    subdomain: 'acme',
    clientId: 'example_client',
    clientSecret: CLIENT_SECRET,
    refreshToken: host.read(),
    onRefreshToken: host.save,
    currentRefreshToken: host.read,
    ...(withLock ? { renewalLock: host.lock } : {}),
    fetchImpl,
    maxAttempts: 1,
  });
}

const originalEnv = { ...process.env };
beforeEach(() => {
  for (const name of Object.keys(process.env)) if (name.startsWith('ZENDESK_')) delete process.env[name];
});
afterEach(() => {
  process.env = { ...originalEnv };
});

describe('a connection shared by several instances', () => {
  it('renews one at a time under the host lock, each with the newest token', async () => {
    const zendesk = rotatingZendesk();
    const host = store();
    const a = instance(zendesk.fetchImpl, host, true);
    const b = instance(zendesk.fetchImpl, host, true);
    const results = await Promise.all([a.callTool('get_ticket', { ticketId: '1' }), b.callTool('get_ticket', { ticketId: '1' })]);
    expect(results.map(result => result.isError)).toEqual([undefined, undefined]);
    // Two renewals, the second with the token the first one handed out: none refused.
    expect(zendesk.used).toEqual([FIRST_REFRESH, 'rt1-Pw4Ks9Dy6Lu1Ae3Ro']);
    expect(host.read()).toBe(zendesk.newest());
  });

  it('without a lock, tries once more with the host token when another instance renewed first', async () => {
    const zendesk = rotatingZendesk();
    const host = store();
    const a = instance(zendesk.fetchImpl, host, false);
    const b = instance(zendesk.fetchImpl, host, false);
    const results = await Promise.all([a.callTool('get_ticket', { ticketId: '1' }), b.callTool('get_ticket', { ticketId: '1' })]);
    expect(results.map(result => result.isError)).toEqual([undefined, undefined]);
    expect(zendesk.used.filter(token => token === FIRST_REFRESH)).toHaveLength(2);
    expect(host.read()).toBe(zendesk.newest());
  });

  it('keeps the new token when the host could not store it, instead of taking the older one back from the host', async () => {
    const zendesk = rotatingZendesk();
    const host = store();
    let failSave = true;
    const gw = createZendeskGateway({
      subdomain: 'acme',
      clientId: 'example_client',
      clientSecret: CLIENT_SECRET,
      refreshToken: host.read(),
      onRefreshToken: next => {
        if (failSave) throw new Error('store down');
        host.save(next);
      },
      currentRefreshToken: host.read,
      fetchImpl: zendesk.fetchImpl,
      maxAttempts: 1,
    });
    const first = await gw.callTool('get_ticket', { ticketId: '1' });
    expect(first.content[0]?.text).toBe(REFRESH_NOT_KEPT);
    // The host still holds the first token, which Zendesk no longer takes; the instance renews with the new one.
    failSave = false;
    const second = await gw.callTool('get_ticket', { ticketId: '1' });
    expect(second.isError).toBeUndefined();
    expect(zendesk.used).toEqual([FIRST_REFRESH, 'rt1-Pw4Ks9Dy6Lu1Ae3Ro']);
    expect(host.read()).toBe(zendesk.newest());
  });

  it('refuses unsent when the host holds no usable token, and never shows it', async () => {
    const zendesk = rotatingZendesk();
    for (const read of [() => 'short', () => 7 as unknown as string, () => Promise.reject(new Error(`store down ${FIRST_REFRESH}`))]) {
      const gw = createZendeskGateway({
        subdomain: 'acme',
        clientId: 'example_client',
        clientSecret: CLIENT_SECRET,
        refreshToken: FIRST_REFRESH,
        currentRefreshToken: read,
        fetchImpl: zendesk.fetchImpl,
        maxAttempts: 1,
      });
      const result = await gw.callTool('get_ticket', { ticketId: '1' });
      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toBe(HOST_REFRESH_TOKEN_REFUSED);
      expect(JSON.stringify(result)).not.toContain(FIRST_REFRESH);
    }
    expect(zendesk.used).toEqual([]);
  });

  it('checks the options', () => {
    const base = { subdomain: 'acme', clientId: 'example_client', clientSecret: CLIENT_SECRET, refreshToken: FIRST_REFRESH };
    expect(() => createZendeskGateway({ ...base, currentRefreshToken: 'x' } as never)).toThrow(/currentRefreshToken must be a function/);
    expect(() => createZendeskGateway({ ...base, renewalLock: {} } as never)).toThrow(/renewalLock must be a function/);
    expect(() => createZendeskGateway({ subdomain: 'acme', apiKey: 'at0-Bx6Gm1Rk9Ts3Zw8Qe', renewalLock: () => undefined } as never)).toThrow( // gitleaks:allow
      /not both/,
    );
  });
});
