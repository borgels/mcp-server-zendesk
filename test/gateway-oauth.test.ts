import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createZendeskGateway, type ZendeskGatewayOAuthOptions } from '../src/gateway.js';
import { REFRESH_NOT_KEPT } from '../src/zendesk/client.js';

// Placeholder credentials, made up for these tests: no real OAuth client or account.
const CLIENT_ID = 'example_client';
const CLIENT_SECRET = 'cs-Qm7Zr4Lp9Wx2Kv8TnB'; // gitleaks:allow
const REFRESH_1 = 'rt1-Hj3Nb8Vc5Xz2Mq7Gf'; // gitleaks:allow
const REFRESH_2 = 'rt2-Pw4Ks9Dy6Lu1Ae3Ro'; // gitleaks:allow
const REFRESH_3 = 'rt3-Wn8Fq2Ct5Jv7Ym4Uh'; // gitleaks:allow
const ACCESS_0 = 'at0-Bx6Gm1Rk9Ts3Zw8Qe'; // gitleaks:allow
const ACCESS_1 = 'at1-Lc4Vp7Nh2Dj5Xa9Kf'; // gitleaks:allow
const ACCESS_2 = 'at2-Yr3Ue8Sb6Gw1Mo4Pt'; // gitleaks:allow

const TOKEN_URL = 'https://acme.zendesk.com/oauth/tokens';
const API = 'https://acme.zendesk.com/api/v2';

type Sent = { url: string; method: string; authorization?: string; body?: Record<string, unknown> };

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

/**
 * A fake Zendesk: the token endpoint answers with `tokens` in turn, and the API accepts only the access tokens in
 * `valid` (401 for any other). Every request is recorded.
 */
function fakeZendesk(input: {
  tokens?: Array<Record<string, unknown> | Response>;
  valid?: string[];
  api?: (url: string, method: string) => Response;
}) {
  const sent: Sent[] = [];
  const tokens = [...(input.tokens ?? [])];
  const valid = new Set(input.valid ?? []);
  const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const entry: Sent = { url: String(url), method: init?.method ?? 'GET', authorization: headers.Authorization };
    if (typeof init?.body === 'string') entry.body = JSON.parse(init.body) as Record<string, unknown>;
    sent.push(entry);
    if (String(url) === TOKEN_URL) {
      const next = tokens.shift();
      if (next === undefined) return json({ error: 'invalid_grant' }, 400);
      return next instanceof Response ? next : json(next);
    }
    const token = entry.authorization?.replace(/^Bearer /, '') ?? '';
    if (!valid.has(token)) return json({ error: 'invalid_token' }, 401);
    return input.api ? input.api(String(url), entry.method) : json({ ticket: { id: 101, subject: 'Printer' } });
  });
  return { fetchImpl: fetchImpl as unknown as typeof fetch, sent };
}

function oauthGateway(fetchImpl: typeof fetch, extra: Partial<ZendeskGatewayOAuthOptions> = {}) {
  return createZendeskGateway({
    subdomain: 'acme',
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
    refreshToken: REFRESH_1,
    fetchImpl,
    maxAttempts: 1,
    ...extra,
  });
}

const apiCalls = (sent: Sent[]) => sent.filter(entry => entry.url !== TOKEN_URL);
const tokenCalls = (sent: Sent[]) => sent.filter(entry => entry.url === TOKEN_URL);
const allText = (value: unknown) => JSON.stringify(value);

const originalEnv = { ...process.env };
beforeEach(() => {
  for (const name of Object.keys(process.env)) if (name.startsWith('ZENDESK_')) delete process.env[name];
});
afterEach(() => {
  process.env = { ...originalEnv };
});

describe('gateway OAuth with a refresh token', () => {
  it('renews before the first call, at the subdomain token endpoint, and sends the new access token', async () => {
    const { fetchImpl, sent } = fakeZendesk({
      tokens: [{ access_token: ACCESS_1, refresh_token: REFRESH_2, token_type: 'bearer', expires_in: 1800 }],
      valid: [ACCESS_1],
    });
    const kept: string[] = [];
    const gw = oauthGateway(fetchImpl, { onRefreshToken: token => void kept.push(token) });

    const result = await gw.callTool('get_ticket', { ticketId: '101' });

    expect(result.isError).toBeUndefined();
    expect(sent[0]).toMatchObject({ url: TOKEN_URL, method: 'POST' });
    expect(sent[0]?.authorization).toBeUndefined();
    expect(sent[0]?.body).toEqual({
      grant_type: 'refresh_token',
      refresh_token: REFRESH_1,
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
    });
    expect(apiCalls(sent).every(entry => entry.authorization === `Bearer ${ACCESS_1}`)).toBe(true);
    expect(kept).toEqual([REFRESH_2]);
  });

  it('pins the token endpoint to the normalised subdomain, whatever else is passed', async () => {
    const { fetchImpl, sent } = fakeZendesk({ tokens: [{ access_token: ACCESS_1, expires_in: 1800 }], valid: [ACCESS_1] });
    const gw = oauthGateway(fetchImpl, { subdomain: 'https://ACME.zendesk.com/agent', tokenUrl: 'https://evil.example/token' } as never);
    await gw.callTool('get_ticket', { ticketId: '101' });
    expect(tokenCalls(sent).map(entry => entry.url)).toEqual([TOKEN_URL]);
    expect(sent.every(entry => entry.url.startsWith('https://acme.zendesk.com/'))).toBe(true);
  });

  it('awaits onRefreshToken before the new access token is used, and uses the rotated token next time', async () => {
    let release: () => void = () => undefined;
    const order: string[] = [];
    const { fetchImpl, sent } = fakeZendesk({
      tokens: [
        { access_token: ACCESS_1, refresh_token: REFRESH_2, expires_in: 1800 },
        { access_token: ACCESS_2, refresh_token: REFRESH_3, expires_in: 1800 },
      ],
      valid: [ACCESS_2],
    });
    const gw = oauthGateway(fetchImpl, {
      onRefreshToken: token =>
        new Promise<void>(resolve => {
          order.push(`keep ${token}`);
          release = () => {
            order.push(`kept ${token}`);
            resolve();
          };
        }),
    });

    const call = gw.callTool('get_ticket', { ticketId: '101' });
    await vi.waitFor(() => expect(order).toEqual([`keep ${REFRESH_2}`]));
    expect(apiCalls(sent)).toEqual([]);
    release();
    // ACCESS_1 is refused with a 401: one renewal (with the rotated REFRESH_2) and the request is sent again.
    await vi.waitFor(() => expect(order).toEqual([`keep ${REFRESH_2}`, `kept ${REFRESH_2}`, `keep ${REFRESH_3}`]));
    expect(apiCalls(sent)).toHaveLength(1);
    release();
    const result = await call;

    expect(result.isError).toBeUndefined();
    expect(tokenCalls(sent).map(entry => entry.body?.refresh_token)).toEqual([REFRESH_1, REFRESH_2]);
  });

  it('renews once for concurrent calls', async () => {
    const { fetchImpl, sent } = fakeZendesk({ tokens: [{ access_token: ACCESS_1, expires_in: 1800 }], valid: [ACCESS_1] });
    const gw = oauthGateway(fetchImpl);
    const results = await Promise.all(
      ['101', '102', '103', '104'].map(ticketId => gw.callTool('get_ticket', { ticketId })),
    );
    expect(results.every(result => result.isError === undefined)).toBe(true);
    expect(tokenCalls(sent)).toHaveLength(1);
  });

  it('renews when the access token is within 60 seconds of expiring, not before', async () => {
    let now = 1_000_000;
    const { fetchImpl, sent } = fakeZendesk({
      tokens: [
        { access_token: ACCESS_1, refresh_token: REFRESH_2, expires_in: 300 },
        { access_token: ACCESS_2, refresh_token: REFRESH_3, expires_in: 300 },
      ],
      valid: [ACCESS_1, ACCESS_2],
    });
    const gw = oauthGateway(fetchImpl, { now: () => now });
    await gw.callTool('list_groups', {});
    now += 239_000;
    await gw.callTool('list_groups', {});
    expect(tokenCalls(sent)).toHaveLength(1);
    now += 2_000;
    await gw.callTool('list_groups', {});
    expect(tokenCalls(sent)).toHaveLength(2);
    expect(apiCalls(sent).at(-1)?.authorization).toBe(`Bearer ${ACCESS_2}`);
  });

  it('uses a given access token, and after a 401 renews once and sends the write again', async () => {
    const { fetchImpl, sent } = fakeZendesk({
      tokens: [{ access_token: ACCESS_1, refresh_token: REFRESH_2, expires_in: 1800 }],
      valid: [ACCESS_1],
      api: () => json({ organization: { id: 7, name: 'Example' } }, 201),
    });
    const gw = oauthGateway(fetchImpl, { accessToken: ACCESS_0, policy: { enableWrites: true } });

    const result = await gw.callTool('create_organization', { name: 'Example' });

    expect(result.isError).toBeUndefined();
    expect(sent.map(entry => `${entry.method} ${entry.url} ${entry.authorization ?? ''}`)).toEqual([
      `POST ${API}/organizations ${'Bearer ' + ACCESS_0}`,
      `POST ${TOKEN_URL} `,
      `POST ${API}/organizations ${'Bearer ' + ACCESS_1}`,
    ]);
  });

  it('renews only once after a 401: a second 401 is an error', async () => {
    const { fetchImpl, sent } = fakeZendesk({ tokens: [{ access_token: ACCESS_1, expires_in: 1800 }], valid: [] });
    const gw = oauthGateway(fetchImpl, { accessToken: ACCESS_0, policy: { enableWrites: true } });
    const result = await gw.callTool('create_organization', { name: 'Example' });
    expect(result.isError).toBe(true);
    expect(result.failure).toEqual({ httpStatus: 401 });
    expect(apiCalls(sent)).toHaveLength(2);
    expect(tokenCalls(sent)).toHaveLength(1);
  });

  it('never sends a write again after anything but a 401', async () => {
    for (const status of [500, 502, 503, 429, 422]) {
      const { fetchImpl, sent } = fakeZendesk({
        tokens: [{ access_token: ACCESS_1, expires_in: 1800 }],
        valid: [ACCESS_1],
        api: () => json({ error: 'nope' }, status),
      });
      const gw = oauthGateway(fetchImpl, { policy: { enableWrites: true }, maxAttempts: 3, sleep: async () => undefined });
      const result = await gw.callTool('create_organization', { name: 'Example' });
      expect(result.isError, String(status)).toBe(true);
      expect(apiCalls(sent), String(status)).toHaveLength(1);
      expect(tokenCalls(sent), String(status)).toHaveLength(1);
    }
  });

  it('turns a refused renewal into "the connection must be renewed", with nothing of Zendesk\'s text', async () => {
    for (const status of [400, 401, 403]) {
      const { fetchImpl, sent } = fakeZendesk({
        tokens: [json({ error: 'invalid_grant', error_description: `The refresh token ${REFRESH_1} is invalid` }, status)],
      });
      const gw = oauthGateway(fetchImpl);
      const result = await gw.callTool('get_ticket', { ticketId: '101' });
      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toMatch(/The connection must be renewed/);
      expect(result.failure).toEqual({ httpStatus: status });
      expect(allText(result)).not.toMatch(/invalid_grant|is invalid/);
      expect(allText(result)).not.toContain(REFRESH_1);
      expect(apiCalls(sent)).toEqual([]);
    }
  });

  it('reports another failure of the token endpoint by its status only, and does not retry it', async () => {
    const { fetchImpl, sent } = fakeZendesk({ tokens: [json({ error: 'server_error', detail: 'stack trace here' }, 500)] });
    const gw = oauthGateway(fetchImpl, { maxAttempts: 3, sleep: async () => undefined });
    const result = await gw.callTool('get_ticket', { ticketId: '101' });
    expect(result.isError).toBe(true);
    expect(result.failure).toEqual({ httpStatus: 500 });
    expect(allText(result)).not.toMatch(/server_error|stack trace/);
    expect(tokenCalls(sent)).toHaveLength(1);
  });

  it('refuses an answer without an access token, using nothing in it', async () => {
    const { fetchImpl, sent } = fakeZendesk({ tokens: [{ refresh_token: REFRESH_2 }] });
    const kept: string[] = [];
    const gw = oauthGateway(fetchImpl, { onRefreshToken: token => void kept.push(token) });
    const result = await gw.callTool('get_ticket', { ticketId: '101' });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toMatch(/without an access token/);
    expect(kept).toEqual([]);
    expect(apiCalls(sent)).toEqual([]);
  });

  it('stops the call unsent when onRefreshToken throws, and offers the token again on the next call', async () => {
    const { fetchImpl, sent } = fakeZendesk({
      tokens: [
        { access_token: ACCESS_1, refresh_token: REFRESH_2, expires_in: 1800 },
        { access_token: ACCESS_2, refresh_token: REFRESH_3, expires_in: 1800 },
      ],
      valid: [ACCESS_1, ACCESS_2],
    });
    let fail = true;
    const kept: string[] = [];
    const gw = oauthGateway(fetchImpl, {
      onRefreshToken: async token => {
        if (fail) throw new Error(`database down while saving ${token}`);
        kept.push(token);
      },
    });

    const first = await gw.callTool('get_ticket', { ticketId: '101' });
    expect(first.isError).toBe(true);
    expect(first.content[0]?.text).toBe(REFRESH_NOT_KEPT);
    expect(allText(first)).not.toContain(REFRESH_2);
    expect(apiCalls(sent)).toEqual([]);

    fail = false;
    const second = await gw.callTool('get_ticket', { ticketId: '101' });
    expect(second.isError).toBeUndefined();
    expect(tokenCalls(sent).map(entry => entry.body?.refresh_token)).toEqual([REFRESH_1, REFRESH_2]);
    expect(kept).toEqual([REFRESH_3]);
    expect(apiCalls(sent).every(entry => entry.authorization === `Bearer ${ACCESS_2}`)).toBe(true);
  });

  it('never returns the client secret, a refresh token or an access token', async () => {
    const echo = { ticket: { id: 101, subject: `${CLIENT_SECRET} ${REFRESH_1} ${REFRESH_2} ${ACCESS_0} ${ACCESS_1}` } };
    const { fetchImpl } = fakeZendesk({
      tokens: [{ access_token: ACCESS_1, refresh_token: REFRESH_2, expires_in: 1800 }],
      valid: [ACCESS_1],
      api: () => json(echo),
    });
    const records: unknown[] = [];
    const gw = oauthGateway(fetchImpl, {
      accessToken: ACCESS_0,
      policy: { audit: record => void records.push(record) },
    });
    const result = await gw.callTool('get_ticket', { ticketId: '101' });
    const failed = await gw.callTool('get_ticket', { ticketId: '101', [ACCESS_1]: CLIENT_SECRET });
    const text = allText([result, failed, records]);
    for (const secret of [CLIENT_SECRET, REFRESH_1, REFRESH_2, ACCESS_0, ACCESS_1]) {
      expect(text).not.toContain(secret);
    }
    expect(text).toContain('‹redacted›');
  });

  it('accepts exactly one way to authenticate, checked strictly', () => {
    const base = { subdomain: 'acme', clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, refreshToken: REFRESH_1 };
    expect(() => createZendeskGateway({ ...base, apiKey: ACCESS_0 } as never)).toThrow(/either options\.apiKey or/);
    expect(() => createZendeskGateway({ subdomain: 'acme', apiKey: ACCESS_0, onRefreshToken: () => undefined } as never)).toThrow(
      /either options\.apiKey or/,
    );
    expect(() => createZendeskGateway({ ...base, email: 'agent@example.com' } as never)).toThrow(/options\.email goes with an API token/);
    expect(() => createZendeskGateway({ ...base, clientId: undefined } as never)).toThrow(/requires options\.clientId/);
    expect(() => createZendeskGateway({ ...base, clientId: 'has space' } as never)).toThrow(/requires options\.clientId/);
    expect(() => createZendeskGateway({ ...base, clientSecret: undefined } as never)).toThrow(/requires options\.clientSecret/);
    expect(() => createZendeskGateway({ ...base, refreshToken: '' } as never)).toThrow(/requires options\.refreshToken/);
    expect(() => createZendeskGateway({ ...base, accessToken: '' } as never)).toThrow(/requires options\.accessToken/);
    expect(() => createZendeskGateway({ ...base, onRefreshToken: 'save' } as never)).toThrow(/onRefreshToken must be a function/);
    expect(() => createZendeskGateway({ ...base, refreshToken: CLIENT_SECRET } as never)).toThrow(/key was refused/);
    expect(() => createZendeskGateway({ ...base, refreshToken: 'short' } as never)).toThrow(/key was refused/);
    expect(() => createZendeskGateway({ ...base, subdomain: undefined } as never)).toThrow(/requires options\.subdomain or options\.baseUrl/);
    expect(() => createZendeskGateway({ clientId: CLIENT_ID, subdomain: 'acme' } as never)).toThrow(/requires options\.clientSecret/);
    expect(() => createZendeskGateway({ ...base })).not.toThrow();
  });

  it('never shows a secret in a construction error', () => {
    const base = { subdomain: 'acme', clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, refreshToken: REFRESH_1 };
    for (const options of [
      { ...base, apiKey: ACCESS_0 },
      { ...base, email: 'agent@example.com' },
      { ...base, onRefreshToken: 'save' },
      { ...base, refreshToken: CLIENT_SECRET },
      { ...base, subdomain: `bad ${REFRESH_1}` },
    ]) {
      let message = '';
      try {
        createZendeskGateway(options as never);
      } catch (error) {
        message = `${(error as Error).name} ${(error as Error).message} ${(error as Error).stack ?? ''}`;
      }
      expect(message).not.toBe('');
      for (const secret of [CLIENT_SECRET, REFRESH_1, ACCESS_0]) expect(message).not.toContain(secret);
    }
  });
});

describe('gateway OAuth: the token endpoint stays on Zendesk', () => {
  it('refuses another host even when custom base URLs are allowed, and sends nothing', () => {
    process.env.ZENDESK_ALLOW_CUSTOM_BASE_URL = 'true';
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    const base = { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, refreshToken: REFRESH_1, fetchImpl };
    for (const options of [
      { ...base, baseUrl: 'https://other.example/api/v2', allowCustomBaseUrl: true },
      { ...base, baseUrl: 'https://other.example/api/v2', allowCustomBaseUrl: true, policy: {} },
      { ...base, baseUrl: 'https://other.example/api/v2' },
      { ...base, baseUrl: 'http://acme.zendesk.com/api/v2', allowCustomBaseUrl: true },
    ]) {
      expect(() => createZendeskGateway(options as never), options.baseUrl).toThrow(/sent to no other host/);
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('lets go of replaced refresh tokens after two renewals, and keeps the current ones redacted', async () => {
    const extra = ['rt4-Gz5Hy2Kd8Wq1Nx6Vb', 'rt5-Mf3Tc9Ls4Rp7Ej2Ao']; // gitleaks:allow
    let now = 0;
    const { fetchImpl } = fakeZendesk({
      tokens: [REFRESH_2, REFRESH_3, ...extra].map((refresh_token, i) => ({
        access_token: `${ACCESS_1}-${i}`,
        refresh_token,
        expires_in: 120,
      })),
      valid: [0, 1, 2, 3].map(i => `${ACCESS_1}-${i}`),
      api: () => json({ ticket: { id: 101, subject: `${REFRESH_1} ${extra[1]}` } }),
    });
    const gw = oauthGateway(fetchImpl, { now: () => now });
    let last: unknown;
    for (let i = 0; i < 4; i += 1) {
      last = await gw.callTool('get_ticket', { ticketId: '101' });
      now += 120_000;
    }
    const text = allText(last);
    // REFRESH_1 was replaced four renewals ago and is no longer redacted; the current refresh token is.
    expect(text).toContain(REFRESH_1);
    expect(text).not.toContain(extra[1]);
  });
});
