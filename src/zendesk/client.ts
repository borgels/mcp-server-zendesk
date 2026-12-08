import { ConfigError, readEnvBoolean, readEnvInteger, readEnvString, type Env } from '../config-env.js';
import { ZendeskHttpError, ZendeskTokenError, describeUrl, parseRetryAfterMs, requestIdFrom, SecretRedactor, UpstreamRedirectError } from '../errors.js';
import { USER_AGENT } from '../version.js';

export { ZendeskTokenError };

/**
 * OAuth with a refresh token, instead of `apiKey`: Zendesk's authorization code flow
 * (https://developer.zendesk.com/api-reference/ticketing/oauth/grant_type_tokens/). A person with access to the
 * account connects it to the OAuth client once; the host keeps the refresh token from that. The client exchanges it,
 * with the OAuth client's id and secret, at `https://{subdomain}.zendesk.com/oauth/tokens` (the origin of the base
 * URL, never another address) for an access token, before the first request, when the access token is within 60
 * seconds of expiring, and once after a 401. Zendesk hands out a new refresh token at every renewal and the old one
 * stops working, so the client gives the new one to the host (`onRefreshToken`) before it uses the new access token.
 */
export interface ZendeskOAuthCredentials {
  /** The OAuth client's unique identifier. Not a secret. */
  clientId: string;
  /** The OAuth client's secret. A secret. */
  clientSecret: string;
  /** The refresh token the connection gave. A secret; replaced at every renewal. */
  refreshToken: string;
  /**
   * An access token to start with (optional; a secret). Its lifetime is not known, so it is used until Zendesk
   * answers 401, and then renewed. Without it the client renews before its first request.
   */
  accessToken?: string;
  /**
   * Called with the new refresh token when Zendesk rotates it, and awaited before the new access token is used. A host
   * that stores tokens must save it here, or the connection is lost. When it throws, the call fails and nothing is
   * sent to the API; the next call renews again (with the new refresh token, kept in memory) and offers the newer one.
   */
  onRefreshToken?: (refreshToken: string) => void | Promise<void>;
  /**
   * For a connection that several instances share (processes, servers): the refresh token the host holds now, read
   * before every renewal, so an instance renews with the newest token even when another instance renewed since. When
   * Zendesk refuses a renewal (400, 401, 403) and this returns another token than the one just tried, the renewal is
   * tried once more with it. The value is a secret and must look like one (printable ASCII, 16 characters or more).
   */
  currentRefreshToken?: () => string | Promise<string>;
  /**
   * For a connection that several instances share: runs each renewal under the host's own lock for this connection (a
   * database advisory lock, say), so two instances never renew at the same time. The client calls it with the renewal
   * and awaits it; inside it, `currentRefreshToken` is read, Zendesk is asked and `onRefreshToken` is awaited. A lock
   * that throws fails the call unsent.
   */
  renewalLock?: <T>(renew: () => Promise<T>) => Promise<T>;
}

export interface ZendeskClientOptions {
  /**
   * The secret: an OAuth access token (sent as `Authorization: Bearer`), or, together with `email`, a Zendesk API
   * token (sent as Basic `{email}/token:{token}`). When omitted, read from ZENDESK_API_KEY in `credentialEnv`.
   */
  apiKey?: string;
  /**
   * The email of the user an API token belongs to. Given: `apiKey` is an API token. Left out: `apiKey` is an OAuth
   * access token. When omitted, read from ZENDESK_EMAIL in `credentialEnv`.
   */
  email?: string;
  /** OAuth with a refresh token, instead of `apiKey` and `email` (see ZendeskOAuthCredentials). Never read from the environment. */
  oauth?: ZendeskOAuthCredentials;
  /**
   * API base URL (`https://{subdomain}.zendesk.com/api/v2`). When omitted, built from ZENDESK_SUBDOMAIN, or read from
   * ZENDESK_BASE_URL, in `credentialEnv`.
   */
  baseUrl?: string;
  /**
   * Where omitted credentials (apiKey, email, baseUrl) are read from. Defaults to
   * process.env for the standalone server. The gateway passes `{}`, so an
   * embedded instance only ever uses the credentials it was given.
   */
  credentialEnv?: Env;
  fetchImpl?: typeof fetch;
  /** Per-attempt timeout covering headers and body (default 30 s, env ZENDESK_TIMEOUT_MS). */
  timeoutMs?: number;
  /** Maximum number of concurrent upstream requests from this client (default 4, env ZENDESK_MAX_CONCURRENCY). */
  maxConcurrency?: number;
  /** Largest successful response body read, in bytes (default 10 MB, env ZENDESK_MAX_RESPONSE_BYTES). */
  maxResponseBytes?: number;
  /** Total attempts for idempotent GETs on 429/502/503/504 and transient network errors (default 3). */
  maxAttempts?: number;
  /** Base delay of the exponential backoff between retries (default 500 ms). */
  retryBaseDelayMs?: number;
  /**
   * Total time one call may spend waiting between retries (default 10 s). A
   * Retry-After that does not fit in the remaining budget is not waited for;
   * the response is returned to the caller instead.
   */
  retryBudgetMs?: number;
  /** Allow a base URL outside UPSTREAM_HOST_SUFFIXES (env ZENDESK_ALLOW_CUSTOM_BASE_URL=true). */
  allowCustomBaseUrl?: boolean;
  /** Injectable for tests. */
  sleep?: (ms: number) => Promise<void>;
  /** Injectable for tests: the clock that access token lifetimes are measured against. */
  now?: () => number;
}

export type QueryValue = string | number | boolean | null | undefined;

type HttpMethod = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';

/** Header that carries the credentials; error text redaction follows it. */
export const API_KEY_HEADER = 'Authorization';

/**
 * Hosts the credentials may be sent to (exact host or any subdomain). Loopback http is always allowed for local mocks.
 */
export const UPSTREAM_HOST_SUFFIXES: readonly string[] = ['zendesk.com'];

/** A Zendesk subdomain: the `acme` in acme.zendesk.com. */
const SUBDOMAIN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * The subdomain from what a person typed: `acme`, `acme.zendesk.com` or an address such as
 * `https://acme.zendesk.com/agent/tickets/1`. Throws ConfigError (without quoting the input) for anything else.
 */
export function normalizeZendeskSubdomain(input: string): string {
  let value = typeof input === 'string' ? input.trim().toLowerCase() : '';
  value = value.replace(/^https?:\/\//, '').split(/[/?#]/)[0] ?? '';
  if (value.endsWith('.zendesk.com')) value = value.slice(0, -'.zendesk.com'.length);
  if (!SUBDOMAIN.test(value)) {
    throw new ConfigError('That is not a Zendesk address. Give the subdomain, as in acme or acme.zendesk.com.');
  }
  return value;
}

/** The API base URL of a Zendesk account. */
export function zendeskBaseUrl(subdomain: string): string {
  return `https://${normalizeZendeskSubdomain(subdomain)}.zendesk.com/api/v2`;
}

/** An access token is renewed this long before it expires. */
const TOKEN_EARLY_RENEWAL_MS = 60_000;
/** Path of Zendesk's token endpoint, on the account's own host. */
const TOKEN_PATH = '/oauth/tokens';
/** The error when the host could not keep the refresh token Zendesk rotated to. Nothing was sent to the API. */
export const REFRESH_NOT_KEPT =
  'Refused: the new refresh token from Zendesk could not be kept by the host, so nothing was sent to Zendesk. Retry the call.';
/** With OAuth the address must be Zendesk's own: the client secret is never sent anywhere else. */
const OAUTH_HOST_REFUSED =
  'With OAuth the address must be https://{subdomain}.zendesk.com: the client secret and refresh token are sent to no other host.';
/** The error when the host's current refresh token is not one. Nothing was sent. */
export const HOST_REFRESH_TOKEN_REFUSED =
  "Refused: the refresh token the host holds now is not a usable token, so nothing was sent to Zendesk.";
/** What a refresh token looks like: printable ASCII, 16 to 8192 characters. */
const REFRESH_TOKEN_FORM = /^[\x21-\x7e]{16,8192}$/;
/** Access tokens replaced by a renewal that stay redacted (an error in flight may still hold one). */
const RETIRED_TOKENS_KEPT = 2;

export const DEFAULT_MAX_RESPONSE_BYTES = 10 * 1024 * 1024;
const MAX_RESPONSE_BYTES_LIMIT = 100 * 1024 * 1024;

const RETRYABLE_STATUS = new Set([429, 502, 503, 504]);
/** Largest delay accepted by Node timers. */
const MAX_TIMER_MS = 2_147_483_647;
/** Error codes (on `error.cause`) of connection-level failures worth retrying. */
/** System error codes a network error may name: a fixed list, so no other text from a cause is ever shown. */
const SHOWN_NETWORK_CODES: ReadonlySet<string> = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'ETIMEDOUT',
  'EPIPE',
  'EAI_AGAIN',
  'ENOTFOUND',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
  'CERT_HAS_EXPIRED',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'ERR_TLS_CERT_ALTNAME_INVALID',
]);

const TRANSIENT_NETWORK_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'ETIMEDOUT',
  'EPIPE',
  'EAI_AGAIN',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'UND_ERR_SOCKET',
  'UND_ERR_CLOSED',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
]);

/**
 * The client as handed to tool handlers. Read-only tools get a view whose
 * non-GET methods throw (see readOnlyClient), so the write gate does not
 * depend on tool annotations alone.
 */
export interface UpstreamClient {
  get<T>(path: string, query?: Record<string, QueryValue>): Promise<T>;
  post<T>(path: string, body?: unknown, query?: Record<string, QueryValue>): Promise<T>;
  patch<T>(path: string, body?: unknown): Promise<T>;
  put<T>(path: string, body?: unknown, query?: Record<string, QueryValue>): Promise<T>;
  /** Read a file at an address Zendesk gave (an attachment's content_url), at most `maxBytes` (see ZendeskClient.download). */
  download(url: string, maxBytes: number): Promise<DownloadedFile>;
  /** Send a file's bytes in a POST (an upload), sent once and never retried (see ZendeskClient.postBinary). */
  postBinary<T>(path: string, bytes: Uint8Array, contentType: string, query?: Record<string, QueryValue>): Promise<T>;
}

/** A file read with download(): its bytes and the content type the server gave. */
export interface DownloadedFile {
  bytes: Uint8Array;
  contentType: string | null;
}

/** Hosts a file may be read from: the account's own Zendesk host, and Zendesk's file host for signed addresses. */
export const FILE_HOST_SUFFIXES: readonly string[] = ['zendesk.com', 'zdusercontent.com'];
/** At most this many redirects are followed when reading a file (Zendesk sends a file to a signed address). */
const MAX_FILE_REDIRECTS = 2;
export const FILE_HOST_REFUSED = 'Refused: the file is not on a Zendesk address, so it was not read.';

/**
 * A view of the client that only allows GET. A read-only tool that needs a
 * POST (e.g. a search endpoint that takes a body) should get an explicit,
 * named method here rather than the full client.
 */
export function readOnlyClient(client: UpstreamClient, toolName: string): UpstreamClient {
  const refuse = (method: string) => async () => {
    throw new Error(`Read-only tool ${toolName} attempted an upstream ${method}; refused.`);
  };
  return {
    get: (path, query) => client.get(path, query),
    download: (url, maxBytes) => client.download(url, maxBytes),
    post: refuse('POST'),
    patch: refuse('PATCH'),
    put: refuse('PUT'),
    postBinary: refuse('POST'),
  };
}

/**
 * Client for the Zendesk API. Authenticates with an OAuth access token (Bearer) or an API token (Basic).
 *
 * Redirects are never followed, so the key cannot be forwarded to another
 * origin. Idempotent GETs are retried with backoff on throttling, gateway
 * errors and transient network failures; other methods are never retried.
 * A missing API key or base URL only fails when a request is made, so the
 * tool list can be read without credentials.
 *
 * Each client owns a SecretRedactor holding its own key and key header;
 * errors raised by the client, and the audit and tool results of calls
 * made through it, are redacted with it.
 */
export class ZendeskClient implements UpstreamClient {
  readonly redactor: SecretRedactor;
  private readonly authorization?: string;
  private readonly oauth?: Omit<ZendeskOAuthCredentials, 'refreshToken' | 'accessToken'>;
  private refreshToken?: string;
  /**
   * A refresh token Zendesk handed out that the host could not keep (onRefreshToken failed). It is the only one that
   * still works, so the host's older one never replaces it, until the host has kept a newer one.
   */
  private unkeptRefreshToken?: string;
  private access?: { token: string; expiresAt: number };
  private readonly retired: string[] = [];
  private readonly retiredRefreshTokens: string[] = [];
  private pendingToken?: Promise<string>;
  private readonly now: () => number;
  readonly baseUrl?: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly maxResponseBytes: number;
  private readonly maxAttempts: number;
  private readonly retryBaseDelayMs: number;
  private readonly retryBudgetMs: number;
  private readonly semaphore: Semaphore;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(options: ZendeskClientOptions = {}) {
    const credentialEnv = options.credentialEnv ?? process.env;
    const oauth = options.oauth;
    // With OAuth no API key or email is used, from the options or the environment.
    const apiKey = oauth ? undefined : (options.apiKey ?? readEnvString('ZENDESK_API_KEY', credentialEnv));
    const email = oauth
      ? undefined
      : (options.email ?? (options.apiKey === undefined ? readEnvString('ZENDESK_EMAIL', credentialEnv) : undefined));
    this.redactor = new SecretRedactor().addHeader(API_KEY_HEADER).addSecret(apiKey);
    if (oauth) {
      this.oauth = {
        clientId: oauth.clientId,
        clientSecret: oauth.clientSecret,
        onRefreshToken: oauth.onRefreshToken,
        currentRefreshToken: oauth.currentRefreshToken,
        renewalLock: oauth.renewalLock,
      };
      this.refreshToken = oauth.refreshToken;
      this.redactor.addSecret(oauth.clientSecret).addSecret(oauth.refreshToken).addSecret(oauth.accessToken);
      // A given access token's lifetime is not known: it is used until Zendesk answers 401.
      if (oauth.accessToken) this.access = { token: oauth.accessToken, expiresAt: Number.POSITIVE_INFINITY };
    } else if (apiKey) {
      if (email !== undefined) {
        // An API token goes as Basic {email}/token:{token}. The encoded form begins with the email, which is not
        // secret, so it is matched whole only.
        const basic = Buffer.from(`${email.trim()}/token:${apiKey}`, 'utf8').toString('base64');
        this.redactor.addDerived(basic);
        this.authorization = `Basic ${basic}`;
      } else {
        this.authorization = `Bearer ${apiKey}`;
      }
    }
    const subdomain = options.baseUrl === undefined ? readEnvString('ZENDESK_SUBDOMAIN', credentialEnv) : undefined;
    const baseUrl =
      options.baseUrl ?? (subdomain !== undefined ? zendeskBaseUrl(subdomain) : readEnvString('ZENDESK_BASE_URL', credentialEnv));
    if (baseUrl !== undefined) {
      this.baseUrl = trimTrailingSlash(baseUrl);
      // With OAuth the client secret and refresh token go to the base URL's host: only ever Zendesk's (or loopback for
      // local mocks), whatever allowCustomBaseUrl or the environment says.
      if (oauth) {
        try {
          assertSafeBaseUrl(this.baseUrl, false);
        } catch {
          throw new ConfigError(OAUTH_HOST_REFUSED);
        }
      } else {
        assertSafeBaseUrl(this.baseUrl, options.allowCustomBaseUrl ?? readEnvBoolean('ZENDESK_ALLOW_CUSTOM_BASE_URL', false));
      }
    }
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = intOption('timeoutMs', options.timeoutMs, 'ZENDESK_TIMEOUT_MS', 30_000, 1, MAX_TIMER_MS);
    this.maxResponseBytes = intOption(
      'maxResponseBytes',
      options.maxResponseBytes,
      'ZENDESK_MAX_RESPONSE_BYTES',
      DEFAULT_MAX_RESPONSE_BYTES,
      1,
      MAX_RESPONSE_BYTES_LIMIT,
    );
    this.semaphore = new Semaphore(
      intOption('maxConcurrency', options.maxConcurrency, 'ZENDESK_MAX_CONCURRENCY', 4, 1, 64),
    );
    this.maxAttempts = intOption('maxAttempts', options.maxAttempts, undefined, 3, 1, 10);
    this.retryBaseDelayMs = intOption('retryBaseDelayMs', options.retryBaseDelayMs, undefined, 500, 0, 60_000);
    this.retryBudgetMs = intOption('retryBudgetMs', options.retryBudgetMs, undefined, 10_000, 0, 600_000);
    this.sleep = options.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
    this.now = options.now ?? Date.now;
  }

  async get<T>(path: string, query?: Record<string, QueryValue>): Promise<T> {
    return this.request<T>('GET', this.buildUrl(path, query));
  }

  async post<T>(path: string, body?: unknown, query?: Record<string, QueryValue>): Promise<T> {
    return this.request<T>('POST', this.buildUrl(path, query), body);
  }

  async patch<T>(path: string, body?: unknown): Promise<T> {
    return this.request<T>('PATCH', this.buildUrl(path), body);
  }

  async put<T>(path: string, body?: unknown, query?: Record<string, QueryValue>): Promise<T> {
    return this.request<T>('PUT', this.buildUrl(path, query), body);
  }

  /**
   * POST a file's bytes (Zendesk's uploads) with its content type. Sent once, never retried; with OAuth a 401 renews
   * the token and sends it once more, as for every request.
   */
  async postBinary<T>(path: string, bytes: Uint8Array, contentType: string, query?: Record<string, QueryValue>): Promise<T> {
    return this.request<T>('POST', this.buildUrl(path, query), { bytes, contentType });
  }

  /**
   * Read a file at an address Zendesk gave (an attachment's `content_url`), at most `maxBytes`. Only https addresses on
   * Zendesk's hosts (FILE_HOST_SUFFIXES; loopback for local mocks) are read. The credentials go only to the account's
   * own host (the origin of the base URL), never elsewhere: Zendesk answers a private file with a redirect to a signed
   * address on its file host, which is followed without them, at most twice and only to Zendesk's hosts.
   */
  async download(url: string, maxBytes: number): Promise<DownloadedFile> {
    if (!this.baseUrl) throw new Error('Missing ZENDESK_SUBDOMAIN. Set it in the MCP server environment.');
    const own = new URL(this.baseUrl).origin;
    let target = fileUrl(url);
    for (let hop = 0; ; hop += 1) {
      const authorised = target.origin === own;
      const token = authorised && this.oauth ? await this.accessToken() : undefined;
      const headers: Record<string, string> = { Accept: '*/*', 'User-Agent': USER_AGENT };
      if (authorised) headers[API_KEY_HEADER] = this.headers(token)[API_KEY_HEADER] as string;
      const answer = await this.execute<{ file: DownloadedFile } | { redirect: string | null }>('GET', target.toString(), { method: 'GET', headers }, async response => {
        if (isRedirect(response.status)) {
          const location = response.headers.get('location');
          await discardBody(response);
          return { redirect: location };
        }
        if (!response.ok) {
          await discardBody(response);
          throw new ZendeskHttpError({
            status: response.status,
            url: describeUrl(target.toString()),
            retryAfter: response.headers.get('retry-after') ?? undefined,
            requestId: requestIdFrom(response.headers),
          });
        }
        const declared = Number(response.headers.get('content-length') ?? 0);
        if (Number.isFinite(declared) && declared > maxBytes) {
          await discardBody(response);
          throw new Error(`The file is larger than ${maxBytes} bytes, so it was not read.`);
        }
        const read = await readUpTo(response, maxBytes);
        if (read.exceeded) throw new Error(`The file is larger than ${maxBytes} bytes, so it was not read.`);
        return { file: { bytes: read.bytes, contentType: response.headers.get('content-type') } };
      });
      if ('file' in answer) return answer.file;
      if (!answer.redirect || hop >= MAX_FILE_REDIRECTS) throw new Error('Zendesk did not give the file; nothing was read.');
      target = fileUrl(new URL(answer.redirect, target).toString());
    }
  }

  buildUrl(path: string, query?: Record<string, QueryValue>): string {
    if (!this.baseUrl) {
      throw new Error('Missing ZENDESK_SUBDOMAIN. Set it in the MCP server environment.');
    }
    const normalizedPath = path.startsWith('/') ? path : `/${path}`;
    const url = new URL(`${this.baseUrl}${normalizedPath}`);

    for (const [key, value] of Object.entries(query ?? {})) {
      if (value === undefined || value === null || value === '') {
        continue;
      }
      url.searchParams.set(key, String(value));
    }

    return url.toString();
  }

  private headers(token?: string): Record<string, string> {
    const authorization = token !== undefined ? `Bearer ${token}` : this.authorization;
    if (!authorization) {
      throw new Error('Missing ZENDESK_API_KEY. Set it in the MCP server environment.');
    }
    return {
      Accept: 'application/json',
      'User-Agent': USER_AGENT,
      [API_KEY_HEADER]: authorization,
    };
  }

  private async request<T>(method: HttpMethod, url: string, body?: unknown | { bytes: Uint8Array; contentType: string }): Promise<T> {
    // With OAuth, a 401 means the access token was not accepted and nothing was done: renew it once and send again.
    // Nothing else is ever sent twice (a write is sent once, see execute()).
    for (let attempt = 1; ; attempt += 1) {
      const token = this.oauth ? await this.accessToken() : undefined;
      const headers = this.headers(token);
      const init: RequestInit = { method, headers };
      if (isBinaryBody(body)) {
        headers['Content-Type'] = body.contentType;
        init.body = body.bytes;
      } else if (body !== undefined) {
        headers['Content-Type'] = 'application/json';
        init.body = JSON.stringify(body);
      }

      const result = await this.execute(method, url, init, async response => {
        if (isRedirect(response.status)) {
          await discardBody(response);
          throw new UpstreamRedirectError(this.redactor.redact(redirectRefusedMessage(response, method, url)), {
            status: response.status,
            requestId: requestIdFrom(response.headers),
          });
        }

        if (token !== undefined && response.status === 401 && attempt === 1) {
          await discardBody(response);
          return { unauthorised: true as const };
        }

        if (!response.ok) {
          // The body is the vendor's text: it is never read into an error, a result or an audit record.
          await discardBody(response);
          throw new ZendeskHttpError({
            status: response.status,
            url: describeUrl(url),
            retryAfter: response.headers.get('retry-after') ?? undefined,
            requestId: requestIdFrom(response.headers),
          });
        }

        return { body: (await readResponseBody(response, this.maxResponseBytes)) as T };
      });
      if ('unauthorised' in result) {
        this.dropAccessToken(token as string);
        continue;
      }
      return result.body;
    }
  }

  /** The token endpoint: always /oauth/tokens on the host of the base URL (https://{subdomain}.zendesk.com). */
  private tokenUrl(): string {
    if (!this.baseUrl) {
      throw new Error('Missing ZENDESK_SUBDOMAIN. Set it in the MCP server environment.');
    }
    const url = new URL(TOKEN_PATH, new URL(this.baseUrl).origin);
    // Checked again where it is used: the token request goes to Zendesk (or loopback for local mocks) only.
    try {
      assertSafeBaseUrl(url.origin, false);
    } catch {
      throw new ConfigError(OAUTH_HOST_REFUSED);
    }
    return url.toString();
  }

  /**
   * The access token in use, renewed when it is about to expire. One renewal at a time per client; with the host's
   * renewalLock, one at a time per connection across instances.
   */
  private async accessToken(): Promise<string> {
    if (this.access && this.access.expiresAt - TOKEN_EARLY_RENEWAL_MS > this.now()) return this.access.token;
    this.pendingToken ??= this.renewShared().finally(() => {
      this.pendingToken = undefined;
    });
    return this.pendingToken;
  }

  /** Forget the access token (after a 401), so the next request renews it, unless another call already has. */
  private dropAccessToken(token: string): void {
    if (this.access?.token === token) {
      this.access = undefined;
      this.retire(token);
    }
  }

  /**
   * One renewal for a connection that may be shared: under the host's lock when it gives one, with the newest refresh
   * token the host holds, and once more when Zendesk refused the token just tried and the host now holds another
   * (another instance renewed in the meantime).
   */
  private async renewShared(): Promise<string> {
    const oauth = this.oauth as NonNullable<typeof this.oauth>;
    const renew = async (): Promise<string> => {
      await this.takeHostRefreshToken();
      const tried = this.refreshToken;
      try {
        return await this.renewAccessToken();
      } catch (error) {
        if (!(error instanceof ZendeskTokenError) || !oauth.currentRefreshToken) throw error;
        await this.takeHostRefreshToken();
        if (this.refreshToken === tried) throw error;
        return this.renewAccessToken();
      }
    };
    if (!oauth.renewalLock) return renew();
    let renewed: string | undefined;
    await oauth.renewalLock(async () => {
      renewed = await renew();
    });
    if (renewed === undefined) throw new Error('The host\'s renewal lock returned without renewing; nothing was sent to Zendesk.');
    return renewed;
  }

  /** Takes the refresh token the host holds now (currentRefreshToken), when it gives one and it differs from ours. */
  private async takeHostRefreshToken(): Promise<void> {
    const read = this.oauth?.currentRefreshToken;
    if (!read) return;
    let token: unknown;
    try {
      token = await read();
    } catch {
      throw new Error(HOST_REFRESH_TOKEN_REFUSED);
    }
    if (typeof token !== 'string' || !REFRESH_TOKEN_FORM.test(token.trim())) throw new Error(HOST_REFRESH_TOKEN_REFUSED);
    const current = token.trim();
    if (current === this.refreshToken) return;
    // The host still holds the token before the one it could not keep, which Zendesk no longer takes: ours stays.
    if (this.unkeptRefreshToken !== undefined && this.unkeptRefreshToken === this.refreshToken) return;
    this.redactor.addSecret(current);
    const replaced = this.refreshToken;
    this.refreshToken = current;
    if (replaced) this.retireRefreshToken(replaced);
  }

  /** A replaced refresh token stays redacted for RETIRED_TOKENS_KEPT renewals; older ones are let go. */
  private retireRefreshToken(token: string): void {
    this.retiredRefreshTokens.push(token);
    while (this.retiredRefreshTokens.length > RETIRED_TOKENS_KEPT) {
      this.redactor.removeSecret(this.retiredRefreshTokens.shift() as string);
    }
  }

  /** A replaced access token stays redacted for RETIRED_TOKENS_KEPT renewals; older ones are let go. */
  private retire(token: string): void {
    this.retired.push(token);
    while (this.retired.length > RETIRED_TOKENS_KEPT) this.redactor.removeSecret(this.retired.shift() as string);
  }

  /**
   * POST a refresh-token grant to the token endpoint (sent once: a renewal that reached Zendesk has used up the
   * refresh token). The answer must hold an access_token; expires_in (seconds) sets its lifetime, and without it the
   * token is used until a 401. A new refresh_token replaces the one in use, and the host keeps it first.
   */
  private async renewAccessToken(): Promise<string> {
    const oauth = this.oauth as NonNullable<typeof this.oauth>;
    const tokenUrl = this.tokenUrl();
    const init: RequestInit = {
      method: 'POST',
      headers: { Accept: 'application/json', 'User-Agent': USER_AGENT, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'refresh_token',
        refresh_token: this.refreshToken,
        client_id: oauth.clientId,
        client_secret: oauth.clientSecret,
      }),
    };
    const answer = await this.execute('POST', tokenUrl, init, async response => {
      if (isRedirect(response.status)) {
        await discardBody(response);
        throw new UpstreamRedirectError(redirectRefusedMessage(response, 'POST', tokenUrl), {
          status: response.status,
          requestId: requestIdFrom(response.headers),
        });
      }
      if (!response.ok) {
        // The body is the token service's text: it is never read into an error. The status alone says what happened.
        await discardBody(response);
        if (response.status === 400 || response.status === 401 || response.status === 403) {
          throw new ZendeskTokenError(response.status, requestIdFrom(response.headers));
        }
        throw new ZendeskHttpError({
          status: response.status,
          url: describeUrl(tokenUrl),
          retryAfter: response.headers.get('retry-after') ?? undefined,
          requestId: requestIdFrom(response.headers),
        });
      }
      return readResponseBody(response, this.maxResponseBytes);
    });
    const value = answer && typeof answer === 'object' && !Array.isArray(answer) ? (answer as Record<string, unknown>) : {};
    const token = value.access_token;
    if (typeof token !== 'string' || !/^[\x21-\x7e]{16,16384}$/.test(token)) {
      throw new Error('Zendesk answered the token request without an access token. Nothing in the answer was used.');
    }
    if (value.token_type !== undefined && (typeof value.token_type !== 'string' || value.token_type.toLowerCase() !== 'bearer')) {
      throw new Error('Zendesk answered the token request with another token type than Bearer. Nothing in the answer was used.');
    }
    // Zendesk gives no lifetime for clients made before 30 April 2026: such a token is used until a 401.
    const expiresIn =
      typeof value.expires_in === 'number' && Number.isSafeInteger(value.expires_in) && value.expires_in > 0
        ? value.expires_in
        : undefined;
    this.redactor.addSecret(token);
    const rotated = value.refresh_token;
    if (typeof rotated === 'string' && REFRESH_TOKEN_FORM.test(rotated) && rotated !== this.refreshToken) {
      // Zendesk rotates refresh tokens and the old one stops working: the new one is used from now on, and both stay
      // redacted.
      this.redactor.addSecret(rotated);
      const replaced = this.refreshToken;
      this.refreshToken = rotated;
      // The replaced refresh token no longer works; it stays redacted for two renewals and is then let go.
      if (replaced) this.retireRefreshToken(replaced);
      // The host keeps the new token before anything is sent with the new access token. A host that cannot keep it
      // gets an error, nothing is sent, and the access token is not taken into use, so the next call renews with the
      // token kept here and offers the newer one.
      if (oauth.onRefreshToken) {
        try {
          await oauth.onRefreshToken(rotated);
          this.unkeptRefreshToken = undefined;
        } catch {
          // The access token just issued is never used; it is let go like a replaced one. The new refresh token is kept
          // here, and the host's older one does not replace it (takeHostRefreshToken).
          this.unkeptRefreshToken = rotated;
          this.retire(token);
          throw new Error(REFRESH_NOT_KEPT);
        }
      }
    }
    // Only a token taken into use retires the one before it. Retired tokens stay redacted for two renewals; older
    // ones have been replaced long ago and are let go, so a long-lived instance does not grow without end.
    const previous = this.access?.token;
    if (previous && previous !== token) this.retire(previous);
    this.access = {
      token,
      expiresAt: expiresIn === undefined ? Number.POSITIVE_INFINITY : this.now() + expiresIn * 1000,
    };
    return token;
  }

  /**
   * Run one logical request: limit concurrency, apply the timeout, and retry
   * idempotent GETs on retryable statuses and transient network errors
   * within the retry budget. `handle` runs while the concurrency slot is
   * held, so body reads count against it.
   */
  private async execute<R>(
    method: HttpMethod,
    url: string,
    init: RequestInit,
    handle: (response: Response) => Promise<R>,
  ): Promise<R> {
    const maxAttempts = method === 'GET' ? this.maxAttempts : 1;
    let slept = 0;

    for (let attempt = 1; ; attempt += 1) {
      const canRetry = attempt < maxAttempts;
      let delayMs: number | undefined;
      const release = await this.semaphore.acquire();
      try {
        const signal = AbortSignal.timeout(this.timeoutMs);
        let response: Response | undefined;
        try {
          response = await this.fetchImpl(url, { ...init, redirect: 'manual', signal });
        } catch (error) {
          delayMs = canRetry && isTransientNetworkError(error) ? this.retryDelay(attempt, undefined, slept) : undefined;
          if (delayMs === undefined) {
            throw this.transportError(method, url, error);
          }
        }

        if (response) {
          if (canRetry && RETRYABLE_STATUS.has(response.status)) {
            delayMs = this.retryDelay(attempt, parseRetryAfterMs(response.headers.get('retry-after')), slept);
          }
          if (delayMs === undefined) {
            try {
              return await handle(response);
            } catch (error) {
              // Failures while reading the body surface as raw fetch errors.
              if (isTimeoutError(error)) {
                throw this.transportError(method, url, error);
              }
              if (!isTransientNetworkError(error)) {
                throw error;
              }
              delayMs = canRetry ? this.retryDelay(attempt, undefined, slept) : undefined;
              if (delayMs === undefined) {
                throw this.transportError(method, url, error);
              }
            }
          }
          await discardBody(response);
        }
      } finally {
        release();
      }
      // Wait outside the concurrency slot.
      const wait = delayMs ?? 0;
      slept += wait;
      await this.sleep(wait);
    }
  }

  /**
   * Delay before the next attempt: exponential backoff with jitter, or the
   * server's Retry-After if longer. Undefined when the wait would exceed the
   * remaining retry budget (the caller then gives up).
   */
  private retryDelay(attempt: number, retryAfterMs: number | undefined, slept: number): number | undefined {
    const backoff = this.retryBaseDelayMs * 2 ** (attempt - 1) + Math.random() * this.retryBaseDelayMs;
    const delay = Math.max(backoff, retryAfterMs ?? 0);
    return slept + delay > this.retryBudgetMs ? undefined : delay;
  }

  // Our own words with the method only: the address is configuration and is not quoted.
  private transportError(method: HttpMethod, _url: string, error: unknown): Error {
    if (isTimeoutError(error)) {
      return new Error(this.redactor.redact(`Zendesk API request timed out after ${this.timeoutMs} ms (${method}).`));
    }
    // Only a system error code (ECONNREFUSED, ENOTFOUND, ...) from the cause, never its message.
    const code = (error instanceof Error ? (error.cause as { code?: unknown } | undefined)?.code : undefined) ?? undefined;
    const shown = typeof code === 'string' && SHOWN_NETWORK_CODES.has(code) ? ` (${code})` : '';
    return new Error(this.redactor.redact(`Network error calling the Zendesk API (${method})${shown}.`), { cause: error });
  }
}

/** Option value if given (validated), else the environment variable (if any), else the default. */
function intOption(
  optionName: string,
  value: number | undefined,
  envName: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (value !== undefined) {
    if (!Number.isSafeInteger(value) || value < min || value > max) {
      // The value is not quoted: an option may hold a secret put there by mistake.
      throw new ConfigError(`${optionName} must be an integer between ${min} and ${max}.`);
    }
    return value;
  }
  return envName ? readEnvInteger(envName, fallback, { min, max }) : fallback;
}

class Semaphore {
  private active = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(private readonly limit: number) {}

  async acquire(): Promise<() => void> {
    if (this.active >= this.limit) {
      await new Promise<void>(resolve => this.waiters.push(resolve));
    } else {
      this.active += 1;
    }
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      const next = this.waiters.shift();
      if (next) {
        next(); // hand the slot over directly
      } else {
        this.active -= 1;
      }
    };
  }
}

function isBinaryBody(body: unknown): body is { bytes: Uint8Array; contentType: string } {
  return typeof body === 'object' && body !== null && (body as { bytes?: unknown }).bytes instanceof Uint8Array;
}

/** An address a file may be read from (FILE_HOST_SUFFIXES over https, or loopback); refused otherwise. */
function fileUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(FILE_HOST_REFUSED);
  }
  const host = url.hostname.toLowerCase();
  if (url.username || url.password) throw new Error(FILE_HOST_REFUSED);
  if (isLocalHost(host) && (url.protocol === 'http:' || url.protocol === 'https:')) return url;
  if (url.protocol !== 'https:' || !FILE_HOST_SUFFIXES.some(suffix => host === suffix || host.endsWith(`.${suffix}`))) {
    throw new Error(FILE_HOST_REFUSED);
  }
  return url;
}

function isRedirect(status: number): boolean {
  return status >= 300 && status < 400;
}

/** The redirect's Location is the vendor's text and is never quoted; only the status and our own request. */
function redirectRefusedMessage(response: Response, method: HttpMethod, _url: string): string {
  return (
    `Zendesk API responded with a redirect (HTTP ${response.status}) for ${method}; ` +
    'redirects are not followed. Check the Zendesk subdomain.'
  );
}

function isTimeoutError(error: unknown): boolean {
  return error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
}

/** fetch reports connection failures as TypeError with a coded cause; only those are retried. */
function isTransientNetworkError(error: unknown): boolean {
  if (!(error instanceof TypeError)) {
    return false;
  }
  return causeCodes(error.cause).some(code => TRANSIENT_NETWORK_CODES.has(code));
}

function causeCodes(cause: unknown, depth = 0): string[] {
  if (typeof cause !== 'object' || cause === null || depth > 3) {
    return [];
  }
  const codes: string[] = [];
  const { code, errors, cause: inner } = cause as { code?: unknown; errors?: unknown; cause?: unknown };
  if (typeof code === 'string') {
    codes.push(code);
  }
  if (Array.isArray(errors)) {
    for (const entry of errors) {
      codes.push(...causeCodes(entry, depth + 1));
    }
  }
  codes.push(...causeCodes(inner, depth + 1));
  return codes;
}

/** Read at most `limit` bytes of the body; cancels the rest and reports whether it was longer. */
async function readUpTo(response: Response, limit: number): Promise<{ bytes: Uint8Array; exceeded: boolean }> {
  if (!response.body) {
    return { bytes: new Uint8Array(0), exceeded: false };
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let exceeded = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    if (total + value.byteLength > limit) {
      chunks.push(value.subarray(0, limit - total));
      total = limit;
      exceeded = true;
      await reader.cancel().catch(() => undefined);
      break;
    }
    chunks.push(value);
    total += value.byteLength;
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes, exceeded };
}

async function discardBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // ignore
  }
}

/** Successful bodies are read up to maxBytes; a larger response is an error, not a truncated result. */
async function readResponseBody(response: Response, maxBytes: number): Promise<unknown> {
  const declared = Number(response.headers.get('content-length') ?? 0);
  if (Number.isFinite(declared) && declared > maxBytes) {
    await discardBody(response);
    throw new Error(`Zendesk API response of ${declared} bytes exceeds the ${maxBytes} byte limit (ZENDESK_MAX_RESPONSE_BYTES).`);
  }
  let read: { bytes: Uint8Array; exceeded: boolean };
  try {
    read = await readUpTo(response, maxBytes);
  } catch (error) {
    // A timeout or a dropped connection goes on to execute(), which reports it as a transport error. Anything else
    // thrown while reading the body is replaced by a fixed text: its message is not ours.
    if (isTimeoutError(error) || isTransientNetworkError(error)) {
      throw error;
    }
    throw new Error('The Zendesk API response could not be read.');
  }
  const { bytes, exceeded } = read;
  if (exceeded) {
    throw new Error(`Zendesk API response exceeds the ${maxBytes} byte limit (ZENDESK_MAX_RESPONSE_BYTES).`);
  }
  const text = new TextDecoder().decode(bytes);
  if (!text) {
    return null;
  }
  const contentType = response.headers.get('content-type') ?? '';
  if (!contentType.includes('application/json')) {
    return text;
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

function trimTrailingSlash(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === '/') {
    end -= 1;
  }
  return value.slice(0, end);
}

function assertSafeBaseUrl(baseUrl: string, allowCustomHost: boolean): void {
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new ConfigError('ZENDESK_BASE_URL is not a valid URL.');
  }

  if (parsed.username || parsed.password || baseUrl.includes('?') || baseUrl.includes('#')) {
    throw new ConfigError('ZENDESK_BASE_URL must not contain credentials, a query string or a fragment.');
  }

  if (isLocalHost(parsed.hostname) && (parsed.protocol === 'http:' || parsed.protocol === 'https:')) {
    return;
  }

  if (parsed.protocol !== 'https:') {
    throw new ConfigError(
      // The scheme is not quoted: it is part of a configuration value.
      'Refusing to send the API key over a scheme other than https://. Use https:// (loopback http:// is allowed for local mocks).',
    );
  }

  const host = parsed.hostname.toLowerCase();
  if (
    UPSTREAM_HOST_SUFFIXES.length === 0 ||
    allowCustomHost ||
    UPSTREAM_HOST_SUFFIXES.some(suffix => host === suffix || host.endsWith(`.${suffix}`))
  ) {
    return;
  }

  // The host is not quoted: it is a configuration value.
  throw new ConfigError(
    `Refusing to send the API key to that host: ZENDESK_BASE_URL must be on ${UPSTREAM_HOST_SUFFIXES.join(', ')}. ` +
      'Set ZENDESK_ALLOW_CUSTOM_BASE_URL=true to allow another host.',
  );
}

function isLocalHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1' || hostname === '[::1]';
}
