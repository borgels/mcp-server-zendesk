// Lists past the first 100, tags, a ticket's history, custom statuses, and macros that name the current user applied
// for the person.
import { describe, expect, it } from 'vitest';
import { createZendeskGateway } from '../src/gateway.js';
import { BASE } from './helpers.js';

const KEY = 'Zq7pX2vK9mWb4TnR8yLc3HdJ6fGs1QeU'; // gitleaks:allow (a made-up key for the tests)
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

function setup(answer: (url: URL) => unknown) {
  const requests: Array<{ method: string; url: URL; body?: unknown }> = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    requests.push({ method: init?.method ?? 'GET', url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    return json(answer(url) ?? { ticket: { id: 101, status: 'open' } });
  };
  const gw = createZendeskGateway({ apiKey: KEY, baseUrl: BASE, fetchImpl, maxAttempts: 1, policy: { enableWrites: true } });
  return { gw, requests };
}

const path = (url: URL) => url.pathname.replace('/api/v2', '');
const page = (url: URL) => Number(url.searchParams.get('page') ?? 1);

describe('lists past the first 100', () => {
  it('reads every page of macros, views and fields', async () => {
    const answer = (key: string) => (url: URL) => ({
      [key]: Array.from({ length: page(url) < 3 ? 100 : 7 }, (_, i) => ({ id: page(url) * 1000 + i, title: `T${i}`, active: true })),
      next_page: page(url) < 3 ? 'next' : null,
    });
    for (const [tool, key, list] of [
      ['list_macros', 'macros', 'macros'],
      ['list_views', 'views', 'views'],
      ['list_ticket_fields', 'ticket_fields', 'fields'],
    ] as const) {
      const { gw, requests } = setup(answer(key));
      const result = await gw.callTool(tool, {});
      expect(result.isError, tool).toBeUndefined();
      expect(requests.map(request => page(request.url)), tool).toEqual([1, 2, 3]);
      const data = result.structuredContent as Record<string, unknown[]> & { complete: boolean };
      expect(data[list], tool).toHaveLength(207);
      expect(data.complete, tool).toBe(true);
    }
  });

  it('stops after 1,000 and says so', async () => {
    const { gw, requests } = setup(url => ({ macros: Array.from({ length: 100 }, (_, i) => ({ id: page(url) * 1000 + i })), next_page: 'next' }));
    const result = await gw.callTool('list_macros', {});
    expect(requests).toHaveLength(10);
    expect(result.structuredContent).toMatchObject({ complete: false });
  });
});

describe('tags', () => {
  it('lists the most used first, or those that begin with some letters', async () => {
    const { gw } = setup(url =>
      path(url) === '/tags'
        ? { tags: [{ name: 'billing', count: 3 }, { name: 'vip', count: 12 }], next_page: null }
        : { tags: ['vip', 'vip-gold'] },
    );
    expect((await gw.callTool('list_tags', {})).structuredContent).toEqual({ tags: [{ name: 'vip', count: 12 }, { name: 'billing', count: 3 }], complete: true });
    expect((await gw.callTool('list_tags', { query: 'vi' })).structuredContent).toMatchObject({ tags: [{ name: 'vip', count: null }, { name: 'vip-gold', count: null }] });
  });
});

describe("a ticket's history", () => {
  it('gives who changed what, through which channel and rule, without comment texts, over every page', async () => {
    const { gw, requests } = setup(url =>
      url.searchParams.get('page[after]') === 'c1'
        ? { audits: [{ created_at: '2026-12-02T10:00:00Z', author_id: -1, via: { channel: 'rule', source: { from: { title: 'Close after 4 days' } } }, events: [{ type: 'Change', field_name: 'status', value: 'closed', previous_value: 'solved' }] }], meta: { has_more: false } }
        : {
            audits: [{ created_at: '2026-12-01T10:00:00Z', author_id: 501, via: { channel: 'web' }, events: [{ type: 'Comment', body: 'secret text', public: false }, { type: 'Change', field_name: 'status', value: 'solved', previous_value: 'open' }] }],
            meta: { has_more: true, after_cursor: 'c1' },
          },
    );
    const result = await gw.callTool('ticket_history', { ticketId: '5' });
    expect(requests[0]?.url.pathname).toBe('/api/v2/tickets/5/audits');
    expect(JSON.stringify(result)).not.toContain('secret text');
    expect(result.structuredContent).toMatchObject({
      complete: true,
      changes: [
        { authorId: '501', channel: 'web', rule: null, events: [{ type: 'Comment', public: false }, { type: 'Change', field: 'status', value: 'solved', previousValue: 'open' }] },
        { authorId: '-1', channel: 'rule', rule: 'Close after 4 days' },
      ],
    });
  });
});

describe('custom statuses', () => {
  it('lists them and sets one on a ticket', async () => {
    const { gw, requests } = setup(url =>
      path(url) === '/custom_statuses'
        ? { custom_statuses: [{ id: 81, status_category: 'pending', agent_label: 'Waiting for supplier', end_user_label: 'Pending', active: true, default: false }] }
        : undefined,
    );
    expect((await gw.callTool('list_custom_statuses', {})).structuredContent).toEqual({
      statuses: [{ id: '81', category: 'pending', agentLabel: 'Waiting for supplier', endUserLabel: 'Pending', isDefault: false }],
    });
    await gw.callTool('update_ticket', { ticketId: '101', customStatusId: '81' });
    expect(requests.at(-1)?.body).toEqual({ ticket: { custom_status_id: 81 } });
  });
});

describe('macros that name the current user', () => {
  const answer = (actions: unknown[]) => (url: URL) => {
    if (path(url) === '/users/search') return { users: [{ id: 501, email: 'a@example.test', role: 'agent', active: true }] };
    if (path(url) === '/users/me') return { user: { id: 900 } };
    if (path(url) === '/macros/31') return { macro: { id: 31, actions } };
    if (path(url).endsWith('/macros/31/apply')) return { result: { ticket: { assignee_id: 900, follower_ids: [900, 12], status: 'open' }, comment: {} } };
    return undefined;
  };

  it('assigns to and adds as follower the person, not the connected user', async () => {
    const { gw, requests } = setup(answer([{ field: 'assignee_id', value: 'current_user' }, { field: 'follower', value: 'current_user' }, { field: 'status', value: 'open' }]));
    const result = await gw.callTool('apply_macro', { ticketId: '101', macroId: '31' }, { actAs: { email: 'a@example.test' } });
    expect(result.isError).toBeUndefined();
    expect(requests.at(-1)?.body).toEqual({ ticket: { status: 'open', assignee_id: 501, follower_ids: [12, 501] } });
    const preview = await gw.callTool('preview_macro', { ticketId: '101', macroId: '31' }, { actAs: { email: 'a@example.test' } });
    expect(preview.structuredContent).toMatchObject({ changes: { assignee_id: 501, follower_ids: [12, 501] } });
  });

  it("still refuses one that writes the current user's details into the reply", async () => {
    const { gw, requests } = setup(answer([{ field: 'comment_value', value: 'Best regards, {{current_user.name}}' }]));
    const result = await gw.callTool('apply_macro', { ticketId: '101', macroId: '31' }, { actAs: { email: 'a@example.test' } });
    expect(result.isError).toBe(true);
    expect(requests.some(request => request.method === 'PUT')).toBe(false);
  });

  it('without a person, applies the macro as Zendesk previews it', async () => {
    const { gw, requests } = setup(answer([{ field: 'assignee_id', value: 'current_user' }]));
    await gw.callTool('apply_macro', { ticketId: '101', macroId: '31' });
    expect(requests.some(request => path(request.url) === '/macros/31')).toBe(false);
    expect(requests.at(-1)?.body).toEqual({ ticket: { status: 'open', assignee_id: 900, follower_ids: [900, 12] } });
  });
});
