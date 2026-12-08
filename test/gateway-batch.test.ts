// The batch tools through the gateway (src/batch.ts, src/zendesk/tickets.ts, src/zendesk/people.ts).
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { zendeskToolCatalog, MAX_BATCH_ITEMS } from '../src/gateway.js';
import { BASE, gateway, texts } from './helpers.js';

const originalEnv = { ...process.env };
beforeEach(() => {
  process.env.ZENDESK_ENABLE_WRITES = 'true';
});
afterEach(() => {
  process.env = { ...originalEnv };
});

describe('batch tools through the gateway', () => {
  it('exports the limit', () => {
    expect(MAX_BATCH_ITEMS).toBe(200);
  });

  it('publishes the batch in the catalog, with the fields a host may log per row', () => {
    const tickets = zendeskToolCatalog.find(entry => entry.name === 'update_tickets');
    expect(tickets?.batch).toEqual({
      itemsField: 'items',
      maxItems: 100,
      itemLogFields: ['ticketId', 'status', 'priority', 'assigneeId', 'groupId'],
    });
    expect(zendeskToolCatalog.find(entry => entry.name === 'create_organization')?.batch).toBeUndefined();
    for (const entry of zendeskToolCatalog.filter(e => e.batch)) {
      for (const field of entry.batch!.itemLogFields) {
        const items = (entry.inputSchema.properties as Record<string, { items: { properties: Record<string, unknown> } }>).items;
        expect(items?.items.properties, `${entry.name}.${field}`).toHaveProperty(field);
      }
    }
  });

  it('refuses a bad row before anything is sent', async () => {
    const { gw, fetchImpl } = gateway({});
    const result = await gw.callTool('update_tickets', { items: [{ ticketId: '101', status: 'solved' }, { ticketId: '102', status: 'done' }] });
    expect(result.isError).toBe(true);
    expect(texts(result).join(' ')).toContain('items[1].status');
    const empty = await gw.callTool('update_tickets', { items: [{ ticketId: '101', status: 'solved' }, { ticketId: '102' }] });
    expect(empty.isError).toBe(true);
    expect(texts(empty)[0]).toContain('Nothing was sent');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('refuses duplicate rows before anything is sent', async () => {
    const { gw, fetchImpl } = gateway({});
    const result = await gw.callTool('create_organizations', { items: [{ name: 'A' }, { name: 'A' }] });
    expect(result.isError).toBe(true);
    expect(texts(result)[0]).toContain('Nothing was sent');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('creates each row on its own and answers per row', async () => {
    const { gw, fetchImpl } = gateway({ [`POST ${BASE}/organizations`]: { status: 201, body: { id: 'n1' } } });
    const result = await gw.callTool('create_organizations', { items: [{ name: 'A' }, { name: 'B' }, { name: 'C' }] });
    expect(result.isError).toBeUndefined();
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(result.structuredContent).toMatchObject({ total: 3, ok: 3, failed: 0, unknown: 0 });
    expect(texts(result)[0]).toContain('All 3 rows were carried out.');
  });

  it('changes each ticket on its own, and a partly refused batch is not an error and says what happened', async () => {
    const { gw, fetchImpl } = gateway({
      [`PUT ${BASE}/tickets/101`]: { body: { ticket: { id: 101, status: 'solved' } } },
      [`PUT ${BASE}/tickets/102`]: { status: 404, body: { error: 'RecordNotFound' } },
      [`PUT ${BASE}/tickets/103`]: { status: 500, body: {} },
    });
    const result = await gw.callTool('update_tickets', {
      items: [
        { ticketId: '101', status: 'solved' },
        { ticketId: '102', status: 'solved' },
        { ticketId: '103', assigneeId: 'none', addTags: ['moved'] },
      ],
    });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    const bodies = fetchImpl.mock.calls.map(([, init]) => JSON.parse(String(init?.body)) as unknown);
    expect(bodies).toContainEqual({ ticket: { assignee_id: null, additional_tags: ['moved'] } });
    expect(result.isError).toBeUndefined();
    const data = result.structuredContent as { items: Array<{ status: string }> };
    expect(data.items.map(i => i.status)).toEqual(['ok', 'failed', 'unknown']);
    const text = texts(result)[0] ?? '';
    expect(text).toContain('1 of 3 rows were carried out.');
    expect(text).toContain('may have been carried out');
    expect(text).not.toContain('changed nothing');
  });

  it('is an error, with the outcome per row, only when every row failed', async () => {
    const { gw } = gateway({ [`POST ${BASE}/organizations`]: { status: 422, body: { message: 'bad' } } });
    const result = await gw.callTool('create_organizations', { items: [{ name: 'A' }, { name: 'B' }] });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ ok: 0, failed: 2, unknown: 0 });
    expect(texts(result)[0]).toContain('changed nothing');
  });

  it('is not an error when the system answered with a 5xx: the rows may have been carried out', async () => {
    const { gw } = gateway({ [`POST ${BASE}/organizations`]: { status: 500, body: {} } });
    const result = await gw.callTool('create_organizations', { items: [{ name: 'A' }] });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({ ok: 0, failed: 0, unknown: 1 });
    expect(texts(result)[0]).not.toContain('changed nothing');
  });

});
