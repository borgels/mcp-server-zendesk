// Answers in a fixed form (outputSchema): a tool that declares one maps the vendor's response into it, lists it on the
// MCP server and in the gateway catalog, and returns its data as structuredContent in that form. An answer that does
// not fit is never refused: it goes on as text only.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { zendeskGatewayTools, zendeskToolCatalog } from '../src/gateway.js';
import { ZENDESK_TOOLS, mcpToolResult, OUTPUT_NOT_IN_FORM_NOTE } from '../src/tools/zendesk.js';
import { BASE, connect, gateway, texts } from './helpers.js';

const originalEnv = { ...process.env };

beforeEach(() => {
  for (const name of Object.keys(process.env)) {
    if (name.startsWith('ZENDESK_')) delete process.env[name];
  }
});

afterEach(() => {
  process.env = { ...originalEnv };
});

// The search answer as Zendesk documents it (Search API, results with result_type), with fields outside the form.
const SEARCH = {
  results: [
    {
      result_type: 'ticket',
      id: 35436,
      subject: 'Help, my printer is on fire!',
      status: 'open',
      priority: 'high',
      type: 'incident',
      requester_id: 20978392,
      assignee_id: 235323,
      group_id: 98738,
      organization_id: 509974,
      tags: ['enterprise', 'other_tag'],
      created_at: '2026-11-20T22:55:29Z',
      updated_at: '2026-11-21T08:10:01Z',
      due_at: null,
      description: 'The fire is very colorful.',
      via: { channel: 'email' },
    },
  ],
  count: 1,
  next_page: null,
  previous_page: null,
};
const IN_FORM = {
  tickets: [
    {
      id: '35436',
      subject: 'Help, my printer is on fire!',
      status: 'open',
      priority: 'high',
      type: 'incident',
      requesterId: '20978392',
      assigneeId: '235323',
      groupId: '98738',
      organizationId: '509974',
      tags: ['enterprise', 'other_tag'],
      createdAt: '2026-11-20T22:55:29Z',
      updatedAt: '2026-11-21T08:10:01Z',
      dueAt: null,
      ccIds: [],
      followerIds: [],
    },
  ],
  count: 1,
  nextPage: null,
};
const ROUTES = { [`GET ${BASE}/search`]: { body: SEARCH } };

describe('the form', () => {
  it('is declared as an object schema on the tools that have one, without format or $schema', () => {
    const search = zendeskGatewayTools.find(t => t.name === 'search_tickets')!;
    expect(search.outputSchema?.type).toBe('object');
    expect(search.outputSchema?.additionalProperties).toBe(false);
    expect(JSON.stringify(search.outputSchema)).not.toMatch(/"format"|\$schema/);
    expect(zendeskGatewayTools.find(t => t.name === 'get_ticket')).not.toHaveProperty('outputSchema');
    expect(zendeskToolCatalog.find(t => t.name === 'search_tickets')?.outputSchema).toEqual(search.outputSchema);
  });

  it('has an object root on every tool that declares one', () => {
    for (const tool of zendeskGatewayTools.filter(t => t.outputSchema)) expect(tool.outputSchema?.type, tool.name).toBe('object');
  });
});

describe('the gateway', () => {
  it('returns the data in the form as structuredContent and as text', async () => {
    const { gw } = gateway(ROUTES);
    const result = await gw.callTool('search_tickets', { status: ['open'] });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toEqual(IN_FORM);
    const tool = ZENDESK_TOOLS.find(t => t.name === 'zendesk_search_tickets')!;
    expect(tool.outputSchema!.safeParse(result.structuredContent).success).toBe(true);
    expect(texts(result)[0]).toContain(JSON.stringify(IN_FORM));
  });

  it('keeps the form for a field Zendesk did not give: null, never left out', async () => {
    const { gw } = gateway({ [`GET ${BASE}/search`]: { body: { results: [{ id: 7 }], next_page: 'https://acme.zendesk.com/api/v2/search?page=2' } } });
    const result = await gw.callTool('search_tickets', {});
    expect(result.structuredContent).toEqual({
      tickets: [
        {
          id: '7',
          subject: null,
          status: null,
          priority: null,
          type: null,
          requesterId: null,
          assigneeId: null,
          groupId: null,
          organizationId: null,
          tags: [],
          createdAt: null,
          updatedAt: null,
          dueAt: null,
          ccIds: [],
          followerIds: [],
        },
      ],
      count: null,
      nextPage: 2,
    });
  });

  it('gives every fixed-form tool an answer in its form, also from an empty body', async () => {
    for (const tool of ZENDESK_TOOLS.filter(t => t.outputSchema && !t.batch && t.annotations.readOnlyHint)) {
      const { gw } = gateway({});
      const name = tool.name.replace(/^zendesk_/, '');
      const input: Record<string, unknown> = { search_users: { query: 'a' }, view_tickets: { viewId: '1' } }[name] ?? {};
      const result = await gw.callTool(name, input as never);
      if (result.isError) continue; // a 404 from the stub is an error, not an answer
      expect(tool.outputSchema!.safeParse(result.structuredContent).success, name).toBe(true);
    }
  });
});

describe('the MCP server', () => {
  it('lists the form and returns structuredContent the SDK client checks against it', async () => {
    const { mcpClient } = await connect(ROUTES);
    const { tools } = await mcpClient.listTools();
    expect(tools.find(t => t.name === 'zendesk_search_tickets')?.outputSchema?.type).toBe('object');
    expect(tools.find(t => t.name === 'zendesk_get_ticket')?.outputSchema).toBeUndefined();
    const result = await mcpClient.callTool({ name: 'zendesk_search_tickets', arguments: { status: ['open'] } });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual(IN_FORM);
    expect(texts(result)[0]).toBe(JSON.stringify(IN_FORM));
  });

  it('passes an answer that does not fit on as text only, never refused', () => {
    const tool = ZENDESK_TOOLS.find(t => t.name === 'zendesk_search_tickets')!;
    const wrong = { ...IN_FORM, count: '1' };
    const result = mcpToolResult(tool, wrong);
    expect(result).not.toHaveProperty('structuredContent');
    expect(result.isError).toBe(true);
    expect(texts(result)[0]).toBe(OUTPUT_NOT_IN_FORM_NOTE);
    expect(texts(result)[1]).toBe(JSON.stringify(wrong));
  });

  it('leaves a tool without a form as it was: text only', () => {
    const tool = ZENDESK_TOOLS.find(t => t.name === 'zendesk_get_ticket')!;
    expect(mcpToolResult(tool, { id: '101' })).not.toHaveProperty('structuredContent');
  });
});
