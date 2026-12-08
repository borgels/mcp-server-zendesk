import { shownContentOf } from './zendesk/attachments.js';
import { z } from 'zod/v4';
import { UNTRUSTED_CONTENT_NOTE } from './zendesk/annotations.js';
import {
  normalizeZendeskSubdomain,
  ZendeskClient,
  zendeskBaseUrl,
  type ZendeskClientOptions,
  type ZendeskOAuthCredentials,
} from './zendesk/client.js';
import {
  isToolDisabled,
  resolveInstancePolicy,
  runInCallScope,
  TOOL_PREFIX,
  type InstancePolicy,
} from './zendesk/policy.js';
import { ActAsRefusedError, actAsRefusalInForm, normaliseActAs, type ActAs, type ActAsRefusal } from './act-as.js';
import { ConfigError } from './config-env.js';
import { failureMetadata, formatUnknownError, redactDeep, SecretRedactor, vendorRequestId, type FailureMetadata, type Redactor } from './errors.js';
import { fixedOutputs, withheldBatchResult, withheldResult } from './fallbacks.js';
import { admitsKey, keyRefusedText, leaksSecret, sealedError } from './key-admission.js';
import { batchChangedNothing, batchSummary, MAX_BATCH_ITEMS } from './batch.js';
import { FUNCTIONS_VERSION, type FunctionId } from './functions.js';
import {
  asBatchOutcome,
  auditRejectedCall,
  ZENDESK_TOOLS,
  executeTool,
  findTool,
  validateStartupConfig,
  type CallContext,
  type ToolDefinition,
  type UpstreamOperation,
} from './tools/zendesk.js';

/**
 * Embeddable entry point (package export `./gateway`): an embedding host,
 * such as an MCP gateway that does its own per-user authorization, lists
 * `tools` and invokes `callTool`. Tool definitions, input validation,
 * instance policy and audit are shared with the MCP server in
 * src/tools/zendesk.ts.
 *
 * Several gateway instances (for example one per tenant) can run in one
 * process. Each instance uses only the credentials passed to
 * createZendeskGateway (never ZENDESK_API_KEY or ZENDESK_BASE_URL from the
 * environment) and redacts errors with its own secrets only.
 *
 * Instance policy (writes, disabled tools, audit) comes from the host when it
 * passes `policy`: that instance then reads none of ZENDESK_ENABLE_WRITES,
 * ZENDESK_DISABLED_TOOLS, ZENDESK_AUDIT_LOG or ZENDESK_ALLOW_CUSTOM_BASE_URL,
 * so two tenants in one process can have different settings. Without
 * `policy` the instance uses the environment, as the MCP server does. Limits
 * (timeouts, retries) are still read from the environment and apply to every
 * instance.
 */

export type { AuditSink, InstancePolicy } from './zendesk/policy.js';
export { ACT_AS_REFUSALS, ACT_AS_TEXTS } from './act-as.js';
export { MAX_BATCH_ITEMS } from './batch.js';
export { FUNCTIONS, FUNCTIONS_VERSION, functionLabelProblems, isFunctionId } from './functions.js';
export type { BusinessFunction as GatewayBusinessFunction, FunctionId as GatewayFunctionId } from './functions.js';
export type { BatchItemOutcome as GatewayBatchItemOutcome, BatchOutcome as GatewayBatchOutcome, BatchStatus as GatewayBatchStatus } from './batch.js';

/**
 * A batch tool (src/batch.ts): it changes many independent rows in one call. The rows are in the input field
 * `itemsField` (always `items`), 1 to `maxItems` of them (never more than MAX_BATCH_ITEMS, 200). Every row is checked
 * before anything is sent, and a successful answer's `structuredContent` is a GatewayBatchOutcome: counts, and one
 * outcome per row (`ok`, `failed` with a reason, or `unknown`: may have been carried out), tied to its row by `index`.
 *
 * For the host's log: `itemLogFields` names the fields of a row that are safe to log (ids, numbers, amounts; never free
 * text), so the host can write one line per row before it calls the tool, and one outcome per row after it. The call
 * is one call for the host's permission check: the role that may use the tool may use it for every row.
 */
export interface GatewayBatch {
  readonly itemsField: 'items';
  readonly maxItems: number;
  readonly itemLogFields: readonly string[];
}

/** The person a call is made for (CallContext.actAs; see src/act-as.ts). */
export type GatewayActAs = ActAs;
/** Why a call was not made as the person: `invalid` actAs, `no_user` in the system, or the key is `not_permitted` to. */
export type GatewayActAsRefusal = ActAsRefusal;

export type GatewayRiskLevel = 'read' | 'write' | 'destructive';
export type GatewayJsonValue = string | number | boolean | null | GatewayJsonValue[] | { [key: string]: GatewayJsonValue };
export type GatewayJsonObject = { [key: string]: GatewayJsonValue };

export interface GatewayToolDefinition {
  name: string;
  title: string;
  description: string;
  riskLevel: GatewayRiskLevel;
  enabledByDefault: boolean;
  inputSchema: GatewayJsonObject;
  /**
   * The fixed form of the tool's answer (MCP outputSchema), as JSON Schema with an object root, when the tool has one.
   * A successful call then returns its data as `structuredContent` in this form, so a host can list the form and check
   * each answer against it. Absent for a tool that passes the vendor's data on as it is.
   */
  outputSchema?: GatewayJsonObject;
  /** Present on a batch tool only (see GatewayBatch). */
  batch?: GatewayBatch;
  /** The business functions the tool carries out (src/functions.ts); `[]` for a read tool and a write tool that does none. */
  functions: readonly FunctionId[];
}

/**
 * Metadata about a failed call, on an error result whose cause is known: the HTTP status the upstream API answered
 * with, and the vendor's own request id when a response header gives one as a UUID or hex id. For a host that counts
 * failures without reading their text. Never the response body, the vendor's error code or message, or the input.
 */
export type GatewayFailure = FailureMetadata;

/** An image in an answer (show_attachment): base64 image data, passed on as it is. */
export interface GatewayImageContent {
  type: 'image';
  data: string;
  mimeType: string;
}

export interface GatewayToolResult {
  content: Array<{ type: 'text'; text: string }>;
  /**
   * What show_attachment shows, in MCP content form, for the host to put after `content` in the answer it passes on:
   * an image behind a text caption, or a text file as text. Absent on other tools and on errors. Text is redacted like
   * the rest of the result; image data is never redacted or changed (its bytes were checked for the instance's
   * secrets before they were encoded, and an image that holds one is not shown).
   */
  shown?: Array<{ type: 'text'; text: string } | GatewayImageContent>;
  structuredContent?: GatewayJsonValue;
  isError?: boolean;
  /** On an error result from the upstream API only: its HTTP status and request id (see GatewayFailure). */
  failure?: GatewayFailure;
  /**
   * On an error result only: the call was not made, because it could not be made as the person in `actAs`. The host
   * tells the person in its own words; the text is fixed and never holds the email.
   */
  actAsRefused?: GatewayActAsRefusal;
}

export type GatewayCallContext = CallContext;

/** Deeply read-only JSON, as found in the frozen tool catalog. */
export type GatewayReadonlyJsonValue =
  | string
  | number
  | boolean
  | null
  | readonly GatewayReadonlyJsonValue[]
  | { readonly [key: string]: GatewayReadonlyJsonValue };

/** One upstream request a tool may make (method and path template relative to the base URL). */
export type GatewayUpstreamOperation = Readonly<UpstreamOperation>;

/** A tool catalog entry: the gateway definition plus the upstream requests the tool may make. */
export interface GatewayToolCatalogEntry {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly riskLevel: GatewayRiskLevel;
  readonly enabledByDefault: boolean;
  readonly inputSchema: { readonly [key: string]: GatewayReadonlyJsonValue };
  /** The fixed form of the tool's answer, when it has one (see GatewayToolDefinition.outputSchema). */
  readonly outputSchema?: { readonly [key: string]: GatewayReadonlyJsonValue };
  /** Present on a batch tool only (see GatewayBatch). */
  readonly batch?: GatewayBatch;
  /** The business functions the tool carries out (see GatewayToolDefinition.functions). */
  readonly functions: readonly FunctionId[];
  readonly upstream: readonly GatewayUpstreamOperation[];
  /**
   * True when the tool can read more than its name says (anything in the
   * system, chosen by the input). A host that grants tools per role gives a
   * broad tool only to roles that may read everything. From the tool table
   * (`broad`), false unless a tool declares it.
   */
  readonly broad: boolean;
}

interface ZendeskGatewayCommonOptions
  extends Omit<ZendeskClientOptions, 'apiKey' | 'email' | 'baseUrl' | 'credentialEnv' | 'oauth'> {
  /** The account's subdomain (`acme` or `acme.zendesk.com`). This or `baseUrl` is required. */
  subdomain?: string;
  /** API base URL of this instance (`https://acme.zendesk.com/api/v2`). This or `subdomain` is required. */
  baseUrl?: string;
  /**
   * Instance policy from the host. When given, the instance reads no policy
   * or audit variables from the environment (see InstancePolicy). A host
   * serving several tenants should always pass it.
   */
  policy?: InstancePolicy;
}

/** An instance with one fixed secret: an OAuth access token, or an API token with `email`. */
export interface ZendeskGatewayApiKeyOptions extends ZendeskGatewayCommonOptions {
  /**
   * The secret of this instance: an OAuth access token, or, with `email`, a Zendesk API token. Never read from the
   * environment.
   */
  apiKey: string;
  /** The email of the user an API token belongs to. Only with an API token; leave it out for an OAuth access token. */
  email?: string;
  clientId?: never;
  clientSecret?: never;
  refreshToken?: never;
  accessToken?: never;
  onRefreshToken?: never;
  currentRefreshToken?: never;
  renewalLock?: never;
}

/**
 * An instance that renews its own OAuth access token with a refresh token (see ZendeskOAuthCredentials): the access
 * token is fetched from `https://{subdomain}.zendesk.com/oauth/tokens` before the first call, renewed within 60 seconds
 * of expiring and once after a 401, and Zendesk's new refresh token is handed to `onRefreshToken` (and awaited)
 * before the new access token is used. One renewal at a time per instance.
 */
export interface ZendeskGatewayOAuthOptions extends ZendeskGatewayCommonOptions {
  /** The OAuth client's unique identifier. Required; not a secret. */
  clientId: string;
  /** The OAuth client's secret. Required; a secret. */
  clientSecret: string;
  /** The connection's refresh token. Required; a secret. Zendesk replaces it at every renewal: save the new one from `onRefreshToken`. */
  refreshToken: string;
  /** Called with each new refresh token, and awaited before it is relied on. When it throws, the call fails unsent. */
  onRefreshToken?: (refreshToken: string) => void | Promise<void>;
  /** An access token to start with (optional; a secret). Used until Zendesk answers 401, then renewed. */
  accessToken?: string;
  /**
   * For a connection several instances share: the refresh token the host holds now, read before every renewal (see
   * ZendeskOAuthCredentials.currentRefreshToken).
   */
  currentRefreshToken?: () => string | Promise<string>;
  /** For a connection several instances share: the host's lock around each renewal (see ZendeskOAuthCredentials.renewalLock). */
  renewalLock?: <T>(renew: () => Promise<T>) => Promise<T>;
  apiKey?: never;
  email?: never;
}

/** Exactly one of the two: `apiKey` (with `email` for an API token), or `clientId`, `clientSecret` and `refreshToken`. */
export type ZendeskGatewayOptions = ZendeskGatewayApiKeyOptions | ZendeskGatewayOAuthOptions;

/**
 * JSON Schema for a gateway tool's input or answer, derived from the tool's zod schema.
 * `format` is dropped: validators such as Ajv reject unknown formats in
 * strict mode unless format plugins are installed, and zod already checks
 * these values when the call runs.
 */
function toGatewayJsonSchema(schemaOf: z.ZodObject, io: 'input' | 'output' = 'input'): GatewayJsonObject {
  const { $schema: _ignored, ...schema } = z.toJSONSchema(schemaOf, {
    io,
    override: ctx => {
      delete (ctx.jsonSchema as Record<string, unknown>).format;
    },
  }) as Record<string, unknown>;
  return schema as GatewayJsonObject;
}

function stripPrefix(name: string): string {
  return name.startsWith(TOOL_PREFIX) ? name.slice(TOOL_PREFIX.length) : name;
}

function toGatewayDefinition(tool: ToolDefinition): GatewayToolDefinition {
  return {
    name: stripPrefix(tool.name),
    title: tool.title,
    description: tool.description,
    riskLevel: tool.annotations.readOnlyHint ? 'read' : tool.annotations.destructiveHint ? 'destructive' : 'write',
    enabledByDefault: tool.annotations.readOnlyHint,
    inputSchema: toGatewayJsonSchema(tool.inputSchema),
    ...(tool.outputSchema ? { outputSchema: toGatewayJsonSchema(tool.outputSchema, 'output') } : {}),
    ...(tool.batch ? { batch: gatewayBatch(tool) } : {}),
    functions: [...tool.functions],
  };
}

function gatewayBatch(tool: ToolDefinition): GatewayBatch {
  const batch = tool.batch as NonNullable<ToolDefinition['batch']>;
  if (!Number.isInteger(batch.maxItems) || batch.maxItems < 1 || batch.maxItems > MAX_BATCH_ITEMS) {
    throw new Error(`${tool.name}: a batch tool takes 1 to ${MAX_BATCH_ITEMS} rows per call.`);
  }
  // The limit the catalog names is the one the input schema enforces.
  const items = (toGatewayJsonSchema(tool.inputSchema).properties as Record<string, { maxItems?: unknown }> | undefined)?.items;
  if (items?.maxItems !== batch.maxItems) {
    throw new Error(`${tool.name}: batch.maxItems must equal the limit of its items (batchItems).`);
  }
  return { itemsField: 'items', maxItems: batch.maxItems, itemLogFields: [...batch.itemLogFields] };
}

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    for (const entry of Object.values(value)) {
      deepFreeze(entry);
    }
    Object.freeze(value);
  }
  return value;
}

/** All tools, as gateway definitions (names without the prefix). */
export const zendeskGatewayTools: GatewayToolDefinition[] = ZENDESK_TOOLS.map(toGatewayDefinition);

/**
 * The tool catalog: every tool with its gateway definition and the upstream
 * requests it may make. Generated from the same tool table as the MCP server
 * and `zendeskGatewayTools`, and deeply frozen. Hosts can use it to build
 * their own permission model without creating a gateway instance.
 */
export const zendeskToolCatalog: readonly GatewayToolCatalogEntry[] = deepFreeze(
  ZENDESK_TOOLS.map(tool => ({
    ...toGatewayDefinition(tool),
    upstream: tool.upstream.map(operation => ({ ...operation })),
    broad: tool.broad === true,
  })),
);

/**
 * What the server says about itself for a host that labels and checks tools: the version of the business function
 * list its tools are labelled against (src/functions.ts), and the vendor's API version when it is known (`"v2"`, a
 * date), so a host can see when either has changed. Here: the Zendesk Support API v2.
 */
export interface GatewayServerInfo {
  readonly functionsVersion: number;
  readonly vendorApi: string | null;
}

export const zendeskServerInfo: GatewayServerInfo = Object.freeze({ functionsVersion: FUNCTIONS_VERSION, vendorApi: 'Zendesk Support API v2' });

export { normalizeZendeskSubdomain, zendeskBaseUrl };

type SecretName = 'apiKey' | 'clientSecret' | 'refreshToken' | 'accessToken';
const SECRET_NAMES: readonly SecretName[] = ['apiKey', 'clientSecret', 'refreshToken', 'accessToken'];
const OAUTH_OPTIONS = ['clientId', 'clientSecret', 'refreshToken', 'accessToken', 'onRefreshToken', 'currentRefreshToken', 'renewalLock'] as const;

/** One option, read without trusting the shape of what the host passed. */
function optionOf(options: ZendeskGatewayOptions, name: string): unknown {
  return typeof options === 'object' && options !== null ? (options as unknown as Record<string, unknown>)[name] : undefined;
}

function requiredCredential(options: ZendeskGatewayOptions, name: SecretName | 'baseUrl'): string {
  const value = optionOf(options, name);
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ConfigError(
      name === 'baseUrl'
        ? 'createZendeskGateway requires options.subdomain or options.baseUrl. Embedded instances do not read credentials from the environment.'
        : `createZendeskGateway requires options.${name}. Embedded instances do not read credentials from the environment.`,
    );
  }
  // Key admission (src/key-admission.ts): printable ASCII of 16 characters or more, sharing no piece with any text of
  // ours. Checked before anything is built from the key; the refusal is a fixed text that holds no piece of it.
  if (name !== 'baseUrl' && !admitsKey(value.trim())) {
    throw new ConfigError(keyRefusedText(value.trim()));
  }
  return value.trim();
}

/** The given form of each secret option, admitted or not, so every error can be masked against it. */
function givenSecrets(options: ZendeskGatewayOptions): string[] {
  const forms: string[] = [];
  for (const name of SECRET_NAMES) {
    const value = optionOf(options, name);
    if (typeof value === 'string' && value !== '') forms.push(value, value.trim());
  }
  return forms;
}

/** The credentials of one instance, admitted: an API key, or OAuth with a refresh token. */
type GatewayCredentials =
  | { kind: 'apiKey'; apiKey: string; secrets: string[] }
  | { kind: 'oauth'; oauth: ZendeskOAuthCredentials; secrets: string[] };

/**
 * Exactly one way to authenticate, checked strictly: `apiKey` (and `email` for an API token), or `clientId`,
 * `clientSecret` and `refreshToken` (with `accessToken` and `onRefreshToken` if wanted). A mix of the two is refused.
 * Every secret is admitted (src/key-admission.ts) and registered with `guard` as soon as it is admitted.
 */
function admittedCredentials(options: ZendeskGatewayOptions, guard: SecretRedactor): GatewayCredentials {
  const has = (name: string) => optionOf(options, name) !== undefined;
  const oauthGiven = OAUTH_OPTIONS.filter(has);
  if (has('apiKey') && oauthGiven.length > 0) {
    throw new ConfigError(
      'createZendeskGateway takes either options.apiKey or options.clientId, options.clientSecret and options.refreshToken, not both.',
    );
  }
  if (oauthGiven.length === 0) {
    const apiKey = requiredCredential(options, 'apiKey');
    guard.addSecret(apiKey);
    return { kind: 'apiKey', apiKey, secrets: [apiKey] };
  }
  if (has('email')) {
    throw new ConfigError('createZendeskGateway: options.email goes with an API token in options.apiKey, not with OAuth.');
  }
  const clientSecret = requiredCredential(options, 'clientSecret');
  guard.addSecret(clientSecret);
  const refreshToken = requiredCredential(options, 'refreshToken');
  guard.addSecret(refreshToken);
  const accessToken = has('accessToken') ? requiredCredential(options, 'accessToken') : undefined;
  guard.addSecret(accessToken);
  const secrets = [clientSecret, refreshToken, ...(accessToken === undefined ? [] : [accessToken])];
  if (new Set(secrets).size !== secrets.length) {
    throw new ConfigError(keyRefusedText(clientSecret));
  }
  const clientId = optionOf(options, 'clientId');
  // The client id is not a secret, but it is sent to the token endpoint: printable ASCII without spaces.
  if (typeof clientId !== 'string' || !/^[\x21-\x7e]{1,200}$/.test(clientId.trim())) {
    throw new ConfigError('createZendeskGateway requires options.clientId, the OAuth client\'s unique identifier.');
  }
  const onRefreshToken = optionOf(options, 'onRefreshToken');
  if (onRefreshToken !== undefined && typeof onRefreshToken !== 'function') {
    throw new ConfigError('createZendeskGateway: options.onRefreshToken must be a function that keeps the new refresh token.');
  }
  const currentRefreshToken = optionOf(options, 'currentRefreshToken');
  if (currentRefreshToken !== undefined && typeof currentRefreshToken !== 'function') {
    throw new ConfigError('createZendeskGateway: options.currentRefreshToken must be a function that reads the refresh token the host holds now.');
  }
  const renewalLock = optionOf(options, 'renewalLock');
  if (renewalLock !== undefined && typeof renewalLock !== 'function') {
    throw new ConfigError('createZendeskGateway: options.renewalLock must be a function that runs a renewal under the host\'s lock.');
  }
  return {
    kind: 'oauth',
    oauth: {
      clientId: clientId.trim(),
      clientSecret,
      refreshToken,
      ...(accessToken === undefined ? {} : { accessToken }),
      ...(onRefreshToken === undefined ? {} : { onRefreshToken: onRefreshToken as ZendeskOAuthCredentials['onRefreshToken'] }),
      ...(currentRefreshToken === undefined
        ? {}
        : { currentRefreshToken: currentRefreshToken as ZendeskOAuthCredentials['currentRefreshToken'] }),
      ...(renewalLock === undefined ? {} : { renewalLock: renewalLock as ZendeskOAuthCredentials['renewalLock'] }),
    },
    secrets,
  };
}

/**
 * Create one gateway instance. Exactly one way to authenticate is required (`apiKey`, or `clientId`, `clientSecret`
 * and `refreshToken`), and `subdomain` or `baseUrl`; these are the only credentials the instance uses, and a missing
 * or mixed value fails here.
 */
export function createZendeskGateway(options: ZendeskGatewayOptions) {
  let first: string | undefined;
  const guard = new SecretRedactor();
  // What the host gave, admitted or not: every error is masked against it.
  const secrets = givenSecrets(options);
  const refusal = () => keyRefusedText(first ?? '');
  try {
    // Every given secret is known to the guard before any validation that can throw.
    for (const form of secrets) guard.addSecret(form);
    // Admission first, before a client is built from the keys.
    const credentials = admittedCredentials(options, guard);
    first = credentials.secrets[0];
    // Our own fixed texts, the tool list and a construction error are checked by piece (forRecords): none of them
    // holds text from a caller or from the system.
    // The fixed outputs of the sink check (src/fallbacks.ts) must hold no piece of a key.
    if (leaksSecret(fixedOutputs(), guard.forRecords)) {
      throw new ConfigError(refusal());
    }
    const gateway = buildGateway(options, credentials);
    // The tool list leaves the gateway as it is: a key that shares a piece with it is refused.
    if (leaksSecret(gateway.tools, guard.forRecords)) {
      throw new ConfigError(refusal());
    }
    return gateway;
  } catch (error) {
    const raw = error instanceof Error ? error.message : String(error);
    let message = raw;
    if (secrets.length > 0) {
      // Redacted, then checked whole as the very last step: a message that still holds a piece of a key becomes
      // the fixed refusal.
      message = guard.forRecords.redact(raw);
      if (leaksSecret(message, guard.forRecords)) message = refusal();
    }
    // A fresh error in final form (src/key-admission.ts, sealedError): no cause, a stack without frames, and name,
    // message and stack masked against every key. Then the sink check on the finished object.
    const final = sealedError(error instanceof ConfigError ? new ConfigError(message) : new Error(message), ...secrets);
    if (secrets.length > 0 && leaksSecret(final, guard.forRecords)) {
      throw sealedError(new ConfigError(refusal()), ...secrets);
    }
    throw final;
  }
}

function buildGateway(options: ZendeskGatewayOptions, credentials: GatewayCredentials) {
  const {
    policy: hostPolicy,
    subdomain,
    email,
    apiKey: _apiKey,
    clientId: _clientId,
    clientSecret: _clientSecret,
    refreshToken: _refreshToken,
    accessToken: _accessToken,
    onRefreshToken: _onRefreshToken,
    currentRefreshToken: _currentRefreshToken,
    renewalLock: _renewalLock,
    ...clientOptions
  } = options;
  const baseUrl =
    typeof subdomain === 'string' && subdomain.trim() !== '' && options.baseUrl === undefined
      ? zendeskBaseUrl(subdomain)
      : requiredCredential(options, 'baseUrl');
  if (email !== undefined && (typeof email !== 'string' || !/^[^\s@]+@[^\s@]+$/.test(email.trim()))) {
    throw new ConfigError('createZendeskGateway: options.email must be the email of the user the API token belongs to.');
  }
  const policy =
    hostPolicy === undefined ? undefined : resolveInstancePolicy(hostPolicy, ZENDESK_TOOLS.map(tool => tool.name));
  if (policy === undefined) {
    // In a scope of its own: a gateway created from inside another instance's call (its audit sink or its fetch)
    // validates against the environment, never against that instance's policy.
    runInCallScope({}, () => validateStartupConfig());
  }
  const client = new ZendeskClient({
    ...clientOptions,
    ...(credentials.kind === 'oauth' ? { oauth: credentials.oauth } : { apiKey: credentials.apiKey }),
    ...(credentials.kind === 'apiKey' && email !== undefined ? { email: email.trim() } : {}),
    baseUrl,
    credentialEnv: {},
    // Under a host's policy nothing is read from the environment, this switch included.
    ...(policy ? { allowCustomBaseUrl: clientOptions.allowCustomBaseUrl ?? false } : {}),
  });
  const redactor: SecretRedactor = client.redactor;
  // Every call in a scope of its own, with or without a host policy: a call made from inside another
  // instance's call (its audit sink or its fetch) never runs under that instance's policy, sink or redactor.
  const underPolicy = <T>(work: () => T, actAs?: Readonly<ActAs>): T =>
    runInCallScope({ ...(policy ? { policy } : {}), redactor, ...(actAs ? { actAs } : {}) }, work);

  return {
    /** Tools enabled on this instance (the policy's or ZENDESK_DISABLED_TOOLS' disabled tools are left out). */
    tools: underPolicy(() => zendeskGatewayTools.filter(tool => !isToolDisabled(tool.name))),
    callTool(toolName: string, input: GatewayJsonObject = {}, context?: GatewayCallContext): Promise<GatewayToolResult> {
      // The whole result, text and data (keys included, numbers by their string form), with this instance's secrets
      // redacted: upstream data can echo the key, and so can an error. Redacted first, as data and depth-limited, and
      // only then copied as JSON, so no key is serialised and no deep value can exhaust the stack.
      // Only a whole secret (as it is, URL-encoded or JSON-escaped) is matched here, never a piece of one: the
      // system's data is passed on as it came, and a text that only shares some characters with the key is ordinary
      // data. Pieces are redacted in audit records only (SecretRedactor.forRecords).
      // The person to act as, checked before anything else: a malformed one refuses the call, so it never runs as the
      // key's own user by mistake. The refusal goes through the same redaction and sink check as every other result.
      let actAs: Readonly<ActAs> | undefined;
      let invalid = false;
      try {
        actAs = normaliseActAs(context?.actAs);
      } catch {
        invalid = true;
      }
      return underPolicy(() =>
        (invalid ? Promise.resolve(actAsRefused('invalid')) : runCall(toolName, input, context)).then(
          // A second pass covers what the first one inserted (the depth placeholder). Then the sink check, as the very
          // last step: a result that still holds the whole key anywhere, outer fields included, is withheld whole.
          result => {
            // Image data is set aside before redaction and put back unchanged afterwards (its bytes were checked for
            // the secrets before they were encoded); everything else is redacted and checked as before.
            const { result: textOnly, images } = setImagesAside(result);
            // The data also goes into the text, built from this final, redacted copy, so the sink check covers it.
            const final = withDataInText(
              withFailureInForm(
                JSON.parse(JSON.stringify(redactDeep(redactDeep(textOnly, redactor), redactor))) as GatewayToolResult,
              ),
            );
            // A withheld batch never reads as if nothing happened: its rows may have been carried out.
            if (!leaksSecret(final, redactor)) return putImagesBack(final, images);
            return isBatchTool(toolName) ? withheldBatchResult() : withheldResult();
          },
        ),
      actAs);
    },
  };

  async function runCall(
    toolName: string,
    input: GatewayJsonObject,
    context: GatewayCallContext | undefined,
  ): Promise<GatewayToolResult> {
    try {
      const name = typeof toolName === 'string' ? toolName.trim() : '';
      const tool = name ? findTool(`${TOOL_PREFIX}${stripPrefix(name)}`) : undefined;
      if (!tool) {
        // Redacted before it is cut short: a cut key would no longer match the redactor.
        const reason = `Unsupported Zendesk gateway tool: ${redactor.redact(String(toolName)).slice(0, 100)}`;
        await auditRejectedCall(String(toolName), input, reason, context);
        return errorResult(redactor.redact(reason));
      }

      const parsed = tool.inputSchema.safeParse(input ?? {});
      if (!parsed.success) {
        const reason = `Invalid input for ${name}: ${z.prettifyError(parsed.error)}`;
        await auditRejectedCall(tool.name, input, 'invalid input', context);
        return errorResult(redactor.redact(reason));
      }

      const data = await executeTool(tool, client, parsed.data as Record<string, unknown>, context ?? undefined);
      const batch = asBatchOutcome(tool, data);
      const summary = batch ? batchSummary(batch) : tool.summary;
      const text = tool.returnsUpstreamContent ? `${summary} ${UNTRUSTED_CONTENT_NOTE}` : summary;
      // A batch in which every row certainly failed is an error, with its outcome per row kept for the host's log.
      if (batch && batchChangedNothing(batch)) return { ...jsonResult(text, data), isError: true };
      const shown = shownContentOf(data);
      return shown ? { ...jsonResult(text, data), shown: [...shown] } : jsonResult(text, data);
    } catch (error) {
      if (error instanceof ActAsRefusedError) return actAsRefused(error.refusal);
      return errorResult(formatUnknownError(error, redactor), failureMetadata(error));
    }
  }
}

/** True for the name (with or without the prefix) of a batch tool. */
function isBatchTool(toolName: unknown): boolean {
  const name = typeof toolName === 'string' ? toolName.trim() : '';
  return name !== '' && findTool(`${TOOL_PREFIX}${stripPrefix(name)}`)?.batch !== undefined;
}

/** A call not made as the person: our fixed text and the refusal, nothing else. */
function actAsRefused(refusal: ActAsRefusal): GatewayToolResult {
  return { ...errorResult(new ActAsRefusedError(refusal).message), actAsRefused: refusal };
}

/** One gateway instance, as returned by createZendeskGateway. */
export type ZendeskGateway = ReturnType<typeof createZendeskGateway>;

/** Placeholder text an image stands as while the rest of the result is redacted. */
const IMAGE_SLOT = '\u0000image\u0000';
const SHOWN_IMAGE_TYPE = /^image\/(jpeg|png|gif|webp)$/;

/** The result with each shown image replaced by a placeholder text, and the images in order. */
function setImagesAside(result: GatewayToolResult): { result: GatewayToolResult; images: GatewayImageContent[] } {
  const images: GatewayImageContent[] = [];
  if (!Array.isArray(result.shown)) return { result, images };
  const shown = result.shown.map(block => {
    if (block.type === 'image' && typeof block.data === 'string' && SHOWN_IMAGE_TYPE.test(block.mimeType)) {
      images.push({ type: 'image', data: block.data, mimeType: block.mimeType });
      return { type: 'text' as const, text: IMAGE_SLOT };
    }
    return block;
  });
  return { result: { ...result, shown }, images };
}

function putImagesBack(result: GatewayToolResult, images: GatewayImageContent[]): GatewayToolResult {
  if (!Array.isArray(result.shown)) return result;
  let next = 0;
  return {
    ...result,
    shown: result.shown.flatMap(block =>
      block.type === 'text' && block.text === IMAGE_SLOT ? (next < images.length ? [images[next++]!] : []) : [block],
    ),
  };
}

/** The data as it came; callTool redacts it and only then copies it as JSON. */
function jsonResult(text: string, structuredContent: unknown): GatewayToolResult {
  return {
    content: [{ type: 'text', text }],
    structuredContent: (structuredContent ?? null) as GatewayJsonValue,
  };
}

/**
 * The redacted data, also as compact JSON in the text block after the summary, as the MCP spec asks of a tool
 * that returns structured content: many clients read only the text. Built from the final, redacted copy, so the
 * text holds exactly `structuredContent` and nothing more. Error results have no data and are left as they are.
 */
function withDataInText(result: GatewayToolResult): GatewayToolResult {
  if (result.isError || result.structuredContent === undefined) return result;
  const [first, ...rest] = result.content;
  const summary = first?.text ?? '';
  return {
    ...result,
    content: [{ type: 'text', text: `${summary}\n\n${JSON.stringify(result.structuredContent)}` }, ...rest],
  };
}

function errorResult(text: string, failure?: GatewayFailure): GatewayToolResult {
  return {
    isError: true,
    content: [{ type: 'text', text }],
    ...(failure ? { failure } : {}),
  };
}

/**
 * The failure metadata as it must be after redaction: on an error result only, a status of 100-599 and a request id
 * still in the form of one (redaction can have changed it). Anything else is dropped, never passed on.
 */
function withFailureInForm(result: GatewayToolResult): GatewayToolResult {
  const { failure, actAsRefused: refusal, ...withoutRefusal } = result;
  // The refusal stays only on an error result, and only as one of ours.
  const kept = result.isError ? actAsRefusalInForm(refusal) : undefined;
  const rest: GatewayToolResult = kept ? { ...withoutRefusal, actAsRefused: kept } : withoutRefusal;
  if (!result.isError || failure === undefined || failure === null || typeof failure !== 'object') return rest;
  const status = failure.httpStatus;
  if (typeof status !== 'number' || !Number.isInteger(status) || status < 100 || status > 599) return rest;
  const requestId = vendorRequestId(failure.requestId);
  return { ...rest, failure: requestId === undefined ? { httpStatus: status } : { httpStatus: status, requestId } };
}
