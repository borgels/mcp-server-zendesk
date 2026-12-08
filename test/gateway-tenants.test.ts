import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { API_KEY_HEADER, ZendeskClient } from '../src/zendesk/client.js';
import { createZendeskGateway, zendeskGatewayTools, zendeskToolCatalog, type GatewayJsonObject } from '../src/gateway.js';
import { ZENDESK_TOOLS } from '../src/tools/zendesk.js';
import { BASE, auditLines, connect, stubFetch, texts } from './helpers.js';

const originalEnv = { ...process.env };
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'zendesk-mcp-'));
  for (const name of Object.keys(process.env)) {
    if (name.startsWith('ZENDESK_')) {
      delete process.env[name];
    }
  }
});

afterEach(() => {
  process.env = { ...originalEnv };
  rmSync(dir, { recursive: true, force: true });
});

/** Placeholder credentials, built at runtime: long enough to be redacted by value. */
const fakeKey = (label: string) => `${label}-${'x'.repeat(12)}`;
// Keys with no piece of six characters in common: the redactor also removes any such piece of its own key.
const KEY_A = 'alpha-0123456789-kq';
const KEY_B = 'bravo-zyxwvutsrq-MP';
const ENV_KEY = 'envkey-ABCDEFGHIJ-77';

/** Upstream that answers every request with an error body echoing `echo`. */
function echoingFetch(echo: string) {
  return vi.fn(
    async () =>
      new Response(`upstream rejected credentials ${echo}`, { status: 400, headers: { 'content-type': 'text/plain' } }),
  ) as unknown as typeof fetch;
}

function headersOf(init?: RequestInit): Record<string, string> {
  return (init?.headers ?? {}) as Record<string, string>;
}

describe('explicit gateway credentials', () => {
  it('requires apiKey and baseUrl and ignores the environment', () => {
    process.env.ZENDESK_API_KEY = ENV_KEY;
    process.env.ZENDESK_BASE_URL = BASE;

    expect(() => createZendeskGateway({ baseUrl: BASE } as never)).toThrow(/requires options\.apiKey/);
    expect(() => createZendeskGateway({ apiKey: KEY_A } as never)).toThrow(/requires options\.subdomain or options\.baseUrl/);
    expect(() => createZendeskGateway({ apiKey: '  ', baseUrl: BASE })).toThrow(/requires options\.apiKey/);
    expect(() => createZendeskGateway(undefined as never)).toThrow(/requires options\.apiKey/);
  });

  it('never reads credential variables from process.env, even when they are set', async () => {
    const reads = new Set<string>();
    const env = { ...process.env, ZENDESK_API_KEY: ENV_KEY, ZENDESK_BASE_URL: BASE };
    process.env = new Proxy(env, {
      get(target, property, receiver) {
        if (typeof property === 'string') {
          reads.add(property);
        }
        return Reflect.get(target, property, receiver);
      },
    });

    expect(() => createZendeskGateway({ baseUrl: BASE } as never)).toThrow(/requires options\.apiKey/);

    const fetchImpl = stubFetch({ [`GET ${BASE}/tickets/101`]: { body: { id: 'i1' } } });
    const gw = createZendeskGateway({ apiKey: KEY_A, baseUrl: BASE, fetchImpl: fetchImpl as unknown as typeof fetch });
    const result = await gw.callTool('get_ticket', { ticketId: '101' });
    expect(result.isError).toBeUndefined();
    expect(headersOf(fetchImpl.mock.calls[0]?.[1])[API_KEY_HEADER]).toBe(`Bearer ${KEY_A}`);

    expect(reads.has('ZENDESK_API_KEY')).toBe(false);
    expect(reads.has('ZENDESK_BASE_URL')).toBe(false);
  });

  it('still reads credentials from the environment in the standalone client', async () => {
    process.env.ZENDESK_API_KEY = ENV_KEY;
    process.env.ZENDESK_BASE_URL = BASE;
    const fetchImpl = vi.fn(async () => Response.json({})) as unknown as typeof fetch & ReturnType<typeof vi.fn>;
    await new ZendeskClient({ fetchImpl }).get('/tickets/1');
    expect(headersOf(fetchImpl.mock.calls[0]?.[1] as RequestInit)[API_KEY_HEADER]).toBe(`Bearer ${ENV_KEY}`);
  });
});

describe('per-instance redaction', () => {
  it('redacts each instance’s own key in its tool results', async () => {
    const a = createZendeskGateway({ apiKey: KEY_A, baseUrl: BASE, fetchImpl: echoingFetch(KEY_A) });
    const b = createZendeskGateway({ apiKey: KEY_B, baseUrl: BASE, fetchImpl: echoingFetch(KEY_B) });

    const resultA = texts(await a.callTool('get_ticket', { ticketId: '101' })).join(' ');
    const resultB = texts(await b.callTool('get_ticket', { ticketId: '101' })).join(' ');
    // The echoing error body is never read into the result; the key is not there in any form.
    expect(resultA).not.toContain(KEY_A);
    expect(resultB).not.toContain(KEY_B);
  });

  it('keeps redactors separate: an instance holds only its own secrets', () => {
    const a = new ZendeskClient({ apiKey: KEY_A, baseUrl: BASE, credentialEnv: {} });
    const b = new ZendeskClient({ apiKey: KEY_B, baseUrl: BASE, credentialEnv: {} });
    expect(a.redactor.hasSecret(KEY_A)).toBe(true);
    expect(a.redactor.hasSecret(KEY_B)).toBe(false);
    expect(b.redactor.hasSecret(KEY_B)).toBe(true);
    expect(b.redactor.hasSecret(KEY_A)).toBe(false);
    // B neither knows nor needs A's key: its text is only redacted for its own.
    expect(b.redactor.redact(`a=${KEY_A} b ${KEY_B}`)).toBe(`a=${KEY_A} b ‹redacted›`);
  });

  it('does not accumulate keys of earlier instances', () => {
    for (let index = 0; index < 200; index += 1) {
      createZendeskGateway({ apiKey: `short-lived-key-${index}`, baseUrl: BASE });
    }
    const fresh = new ZendeskClient({ apiKey: KEY_A, baseUrl: BASE, credentialEnv: {} });
    expect(fresh.redactor.redact('short-lived-key-7')).toBe('short-lived-key-7');
  });

  it('redacts audit records with the key of the instance that ran the call', async () => {
    process.env.ZENDESK_AUDIT_LOG = join(dir, 'audit.jsonl');
    const failing = (key: string) =>
      vi.fn(async () => {
        throw new TypeError(`connection refused while sending ${key}`);
      }) as unknown as typeof fetch;
    const a = createZendeskGateway({ apiKey: KEY_A, baseUrl: BASE, fetchImpl: failing(KEY_A), maxAttempts: 1 });
    const b = createZendeskGateway({ apiKey: KEY_B, baseUrl: BASE, fetchImpl: failing(KEY_B), maxAttempts: 1 });
    await a.callTool('get_ticket', { ticketId: '101' }, { requestId: 'a' });
    await b.callTool('get_ticket', { ticketId: '101' }, { requestId: 'b' });

    const errors = auditLines(process.env.ZENDESK_AUDIT_LOG).filter(line => line.action === 'error');
    expect(errors.map(line => line.requestId)).toEqual(['a', 'b']);
    const log = JSON.stringify(errors);
    expect(log).not.toContain(KEY_A);
    expect(log).not.toContain(KEY_B);
  });

  it('redacts with the server client’s key on the MCP path', async () => {
    const tool = ZENDESK_TOOLS.find(t => t.name === 'zendesk_get_ticket')!;
    const original = tool.handler;
    tool.handler = async () => {
      throw new Error('failed with test-api-key');
    };
    try {
      const { mcpClient } = await connect();
      const result = await mcpClient.callTool({ name: 'zendesk_get_ticket', arguments: { ticketId: '101' } });
      expect(texts(result).join(' ')).not.toContain('test-api-key');
    } finally {
      tool.handler = original;
    }
  });

  it('lets a dropped instance and its key be garbage collected', async () => {
    setFlagsFromString('--expose-gc');
    const gc = runInNewContext('gc') as () => void;
    let gateway: ReturnType<typeof createZendeskGateway> | undefined = createZendeskGateway({
      apiKey: fakeKey('collectable'),
      baseUrl: BASE,
    });
    const ref = new WeakRef(gateway);
    gateway = undefined;
    for (let attempt = 0; attempt < 10 && ref.deref(); attempt += 1) {
      await new Promise(resolve => setImmediate(resolve));
      gc();
    }
    expect(ref.deref()).toBeUndefined();
  });
});

/** Sample input per tool, used to check each tool's declared upstream requests. */
const SAMPLE_INPUTS: Record<string, GatewayJsonObject> = {
  whoami: {},
  search_tickets: { assignee: 'me', status: ['open'] },
  get_ticket: { ticketId: '101', includeComments: true },
  get_ticket_metrics: { ticketId: '101' },
  queue_overview: { groupId: '5' },
  sla_risk: { groupId: '5' },
  reply_times: { from: '2026-11-01', to: '2026-11-30' },
  count_tickets: { from: '2026-11-01', groupBy: 'tag' },
  agent_workload: { groupId: '5' },
  customer_history: { organizationId: '21' },
  show_attachment: { ticketId: '5', attachmentId: '7' },
  ticket_history: { ticketId: '5' },
  list_tags: {},
  list_custom_statuses: {},
  get_help_center_article: { articleId: '9' },
  list_views: { includeCounts: true },
  view_tickets: { viewId: '7' },
  list_satisfaction_ratings: { score: 'bad', since: '2026-11-01' },
  search_users: { query: 'jane' },
  get_user: { userId: '11', includeTickets: true },
  search_organizations: { name: 'Ac' },
  get_organization: { organizationId: '21', includeTickets: true },
  list_groups: { groupId: '5' },
  list_macros: { query: 'refund' },
  preview_macro: { ticketId: '101', macroId: '31' },
  list_ticket_fields: {},
  search_help_center: { query: 'password' },
  get_job_status: { jobId: 'abc123' },
  create_ticket: { subject: 'Printer', body: 'It is broken.', requesterEmail: 'jane@example.test' },
  reply_ticket: { ticketId: '101', body: 'Thanks', public: true, status: 'pending' },
  update_ticket: { ticketId: '101', status: 'solved', addTags: ['done'] },
  update_tickets: { items: [{ ticketId: '101', assigneeId: 'none' }] },
  apply_macro: { ticketId: '101', macroId: '31' },
  merge_tickets: { targetTicketId: '101', sourceTicketIds: ['102'] },
  create_user: { name: 'Jane Doe', email: 'jane@example.test' },
  update_user: { userId: '11', phone: '+4512345678' },
  create_organization: { name: 'New item' },
  create_organizations: { items: [{ name: 'New item' }] },
  update_organization: { organizationId: '21', notes: 'VIP' },
};

/** Answers a tool needs to go through to its write; every other request gets `{ ok: true }`. */
const SAMPLE_ANSWERS: Record<string, unknown> = {
  show_attachment: { comments: [{ attachments: [{ id: 7, file_name: 'a.pdf', content_type: 'application/pdf', size: 10 }] }] },
  apply_macro: { result: { ticket: { status: 'solved' }, comment: { body: 'Done', public: true } } },
  update_user: { user: { id: 11, role: 'end-user' } },
  merge_tickets: { tickets: [{ id: 101, requester_id: 1 }, { id: 102, requester_id: 1 }], job_status: { id: 'abc', status: 'queued' } },
};

describe('tool catalog', () => {
  it('lists every registered tool, matching the gateway definitions', async () => {
    expect(zendeskToolCatalog.map(entry => entry.name)).toEqual(zendeskGatewayTools.map(tool => tool.name));
    for (const entry of zendeskToolCatalog) {
      const { upstream, broad, ...definition } = entry;
      expect(typeof broad).toBe('boolean');
      if (broad) expect(entry.riskLevel).toBe('read');
      expect(definition).toEqual(zendeskGatewayTools.find(tool => tool.name === entry.name));
      expect(upstream.length).toBeGreaterThan(0);
      for (const operation of upstream) {
        expect(operation.access === 'read' ? operation.method === 'GET' : true).toBe(true);
        if (entry.riskLevel === 'read') {
          expect(operation.access).toBe('read');
        }
      }
    }

    const { mcpClient } = await connect();
    const { tools } = await mcpClient.listTools();
    expect(tools.map(tool => tool.name).sort()).toEqual(
      zendeskToolCatalog.map(entry => `zendesk_${entry.name}`).sort(),
    );
    for (const tool of tools) {
      const entry = zendeskToolCatalog.find(e => `zendesk_${e.name}` === tool.name)!;
      expect(entry.title).toBe(tool.title);
      expect(entry.description).toBe(tool.description);
      expect(Object.keys(entry.inputSchema.properties as object).sort()).toEqual(
        Object.keys(tool.inputSchema.properties ?? {}).sort(),
      );
    }
  });

  it('is deeply frozen', () => {
    expect(Object.isFrozen(zendeskToolCatalog)).toBe(true);
    const visit = (value: unknown) => {
      if (typeof value === 'object' && value !== null) {
        expect(Object.isFrozen(value)).toBe(true);
        Object.values(value).forEach(visit);
      }
    };
    visit(zendeskToolCatalog);
    expect(() => {
      (zendeskToolCatalog[0] as { name: string }).name = 'changed';
    }).toThrow(TypeError);
  });

  it('declares exactly the upstream requests each tool makes', async () => {
    process.env.ZENDESK_ENABLE_WRITES = 'true';
    for (const entry of zendeskToolCatalog) {
      const input = SAMPLE_INPUTS[entry.name];
      expect(input, `sample input for ${entry.name}`).toBeDefined();
      const fetchImpl = vi.fn(async () => Response.json(SAMPLE_ANSWERS[entry.name] ?? { ok: true }));
      const gw = createZendeskGateway({ apiKey: KEY_A, baseUrl: BASE, fetchImpl: fetchImpl as unknown as typeof fetch });
      const result = await gw.callTool(entry.name, input!);
      expect(result.isError, texts(result).join(' ')).toBeUndefined();

      const declared = entry.upstream.map(op => ({
        method: op.method,
        path: op.path.replace(/\{(\w+)\}/g, (_, name: string) => encodeURIComponent(String(input![name] ?? (input!.items as GatewayJsonObject[] | undefined)?.[0]?.[name] ?? ''))),
      }));
      const made = (fetchImpl.mock.calls as unknown as Array<[string, RequestInit]>).map(([url, init]) => ({
        method: init.method,
        path: new URL(url).pathname.slice(new URL(BASE).pathname.length),
      }));
      for (const request of made) {
        expect(declared, `${entry.name} made ${request.method} ${request.path}`).toContainEqual(request);
      }
    }
  });
});
