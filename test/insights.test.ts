// The everyday overviews: SLA risk, reply times, counts, workload and a customer's history, against answers shaped as
// in Zendesk's API reference (search export with a cursor, show_many with sideloads, search count).
import { describe, expect, it } from 'vitest';
import { agentWorkload, countTickets, customerHistory, replyTimes, slaRisk } from '../src/zendesk/insights.js';
import { runInCallScope } from '../src/zendesk/policy.js';
import { BASE, makeClient } from './helpers.js';

const NOW = new Date('2026-12-08T12:00:00Z');
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

type Handler = (url: URL) => unknown;

function fake(handler: Handler) {
  const requests: URL[] = [];
  const fetchImpl = async (input: string | URL | Request) => {
    const url = new URL(String(input));
    requests.push(url);
    return json(handler(url) ?? {});
  };
  return { client: makeClient(fetchImpl), requests };
}

const path = (url: URL) => url.pathname.replace('/api/v2', '');

const t = (id: number, fields: Record<string, unknown> = {}) => ({
  id,
  subject: `T${id}`,
  status: 'open',
  priority: 'normal',
  requester_id: 9,
  assignee_id: 501,
  group_id: 70,
  tags: [],
  created_at: '2026-11-02T10:00:00Z',
  updated_at: '2026-12-01T10:00:00Z',
  ...fields,
});

describe('SLA risk', () => {
  it('finds tickets past or near an active target and counts them per group and agent', async () => {
    const { client, requests } = fake(url => {
      if (path(url) === '/search/export') return { results: [t(1), t(2), t(3), t(4)], meta: { has_more: false } };
      if (path(url) === '/tickets/show_many') {
        return {
          tickets: [
            t(1, { slas: { policy_metrics: [{ metric: 'first_reply_time', stage: 'active', breach_at: '2026-12-08T11:00:00Z' }] } }),
            t(2, { group_id: 71, assignee_id: 502, slas: { policy_metrics: [{ metric: 'next_reply_time', stage: 'active', breach_at: '2026-12-08T13:00:00Z' }] } }),
            t(3, { slas: { policy_metrics: [{ metric: 'first_reply_time', stage: 'achieved', breach_at: '2026-12-08T11:00:00Z' }] } }),
            t(4, { slas: { policy_metrics: [{ metric: 'agent_work_time', stage: 'active', breach_at: '2026-12-09T12:00:00Z' }] } }),
          ],
        };
      }
      return undefined;
    });
    const result = await slaRisk(client, { groupId: '70' }, NOW);
    expect(requests[0]?.searchParams.get('query')).toBe('type:ticket status<solved group:70');
    expect(requests[0]?.searchParams.get('filter[type]')).toBe('ticket');
    expect(requests[1]?.searchParams.get('include')).toBe('slas');
    expect(requests[1]?.searchParams.get('ids')).toBe('1,2,3,4');
    expect(result).toMatchObject({ checked: 4, complete: true, breached: 1, atRisk: 1 });
    expect(result.tickets.map(row => [row.id, row.metric, row.minutesLeft])).toEqual([
      ['1', 'first_reply_time', -60],
      ['2', 'next_reply_time', 60],
    ]);
    expect(result.byGroup).toEqual([
      { groupId: '70', breached: 1, atRisk: 0 },
      { groupId: '71', breached: 0, atRisk: 1 },
    ]);
    expect(result.byAgent).toContainEqual({ assigneeId: '502', breached: 0, atRisk: 1 });
  });
});

describe('reply times', () => {
  it('gives median, average and 90th percentile per group, without people', async () => {
    const { client, requests } = fake(url => {
      if (path(url) === '/search/export') return { results: [t(1), t(2), t(3, { group_id: 71 })], meta: { has_more: false } };
      if (path(url) === '/tickets/show_many') {
        return {
          tickets: [t(1), t(2), t(3, { group_id: 71 })],
          metric_sets: [
            { ticket_id: 1, reopens: 0, reply_time_in_minutes: { calendar: 10, business: 5 }, full_resolution_time_in_minutes: { calendar: 100, business: 50 } },
            { ticket_id: 2, reopens: 1, reply_time_in_minutes: { calendar: 30, business: 20 }, full_resolution_time_in_minutes: { calendar: 300, business: 200 } },
            { ticket_id: 3, reopens: 0, reply_time_in_minutes: { calendar: 60, business: null }, full_resolution_time_in_minutes: { calendar: 600, business: 400 } },
          ],
        };
      }
      return undefined;
    });
    const result = await replyTimes(client, { from: '2026-11-01', to: '2026-11-30' }, NOW);
    expect(requests[0]?.searchParams.get('query')).toBe('type:ticket solved>=2026-11-01 solved<=2026-11-30');
    expect(requests[1]?.searchParams.get('include')).toBe('metric_sets');
    expect(result.total).toMatchObject({ tickets: 3, reopened: 1, firstReply: { median: 30, average: 33, p90: 60 } });
    expect(result.total.firstReplyBusiness).toEqual({ median: 5, average: 13, p90: 20 });
    expect(result.byGroup.map(group => [group.groupId, group.times.tickets])).toEqual([
      ['70', 2],
      ['71', 1],
    ]);
    expect(JSON.stringify(result)).not.toContain('501');
  });
});

describe('counting tickets', () => {
  it('counts by status exactly with one count per status', async () => {
    const { client, requests } = fake(url => (path(url) === '/search/count' ? { count: url.searchParams.get('query')?.endsWith('open') ? 4 : 1 } : undefined));
    const result = await countTickets(client, { from: '2026-11-01', to: '2026-11-30', groupBy: 'status', status: ['open', 'solved'] }, NOW);
    expect(requests.map(url => url.searchParams.get('query'))).toEqual([
      'type:ticket created>=2026-11-01 created<=2026-11-30 status:open',
      'type:ticket created>=2026-11-01 created<=2026-11-30 status:solved',
    ]);
    expect(result).toMatchObject({ total: 5, counted: 5, complete: true, groups: [{ key: 'open', count: 4 }, { key: 'solved', count: 1 }] });
  });

  it('counts by tag over every page of the export, with the total beside it', async () => {
    const { client, requests } = fake(url => {
      if (path(url) === '/search/count') return { count: 3 };
      if (url.searchParams.get('page[after]') === 'c2') return { results: [t(3, { tags: ['vip'] })], meta: { has_more: false } };
      return { results: [t(1, { tags: ['vip', 'billing'] }), t(2)], meta: { has_more: true, after_cursor: 'c2' } };
    });
    const result = await countTickets(client, { from: '2026-11-01', groupBy: 'tag' }, NOW);
    expect(requests.filter(url => path(url) === '/search/export')).toHaveLength(2);
    expect(result).toMatchObject({ to: '2026-12-08', total: 3, counted: 3, complete: true });
    expect(result.groups).toEqual([
      { key: 'vip', count: 2 },
      { key: 'billing', count: 1 },
      { key: null, count: 1 },
    ]);
  });

  it('stops at the ceiling and says so', async () => {
    let n = 0;
    const { client, requests } = fake(url => {
      if (path(url) === '/search/count') return { count: 5000 };
      const results = Array.from({ length: 100 }, () => t((n += 1)));
      return { results, meta: { has_more: true, after_cursor: `c${n}` } };
    });
    const result = await countTickets(client, { from: '2026-01-01', groupBy: 'agent' }, NOW);
    expect(result).toMatchObject({ total: 5000, counted: 2000, complete: false });
    expect(requests.filter(url => path(url) === '/search/export')).toHaveLength(20);
  });
});

describe('agent workload', () => {
  it("tallies each agent's unsolved tickets and names the group's agents, also those without any", async () => {
    const { client } = fake(url => {
      if (path(url) === '/search/export') {
        return {
          results: [
            t(1, { status: 'new', priority: 'urgent', updated_at: '2026-11-01T00:00:00Z' }),
            t(2, { status: 'pending' }),
            t(3, { assignee_id: null }),
            t(4, { assignee_id: 503, status: 'hold' }),
          ],
          meta: { has_more: false },
        };
      }
      if (path(url) === '/groups/70/users') return { users: [{ id: 501, name: 'Agent A' }, { id: 502, name: 'Agent B' }] };
      if (path(url) === '/users/show_many') return { users: [{ id: 503, name: 'Agent C' }] };
      return undefined;
    });
    const result = await agentWorkload(client, { groupId: '70' });
    expect(result.unassigned).toBe(1);
    expect(result.agents).toEqual([
      { agentId: '501', name: 'Agent A', new: 1, open: 0, pending: 1, onHold: 0, urgentOrHigh: 1, oldestUpdatedAt: '2026-11-01T00:00:00Z' },
      { agentId: '503', name: 'Agent C', new: 0, open: 0, pending: 0, onHold: 1, urgentOrHigh: 0, oldestUpdatedAt: '2026-12-01T10:00:00Z' },
      { agentId: '502', name: 'Agent B', new: 0, open: 0, pending: 0, onHold: 0, urgentOrHigh: 0, oldestUpdatedAt: null },
    ]);
  });

  it("counts nothing outside the person's groups, even for a group filter (Zendesk reads repeats as \"or\")", async () => {
    const { client, requests } = fake(url => {
      if (path(url) === '/users/search') return { users: [{ id: 501, email: 'a@example.test', role: 'agent', ticket_restriction: 'groups' }] };
      if (path(url).endsWith('/group_memberships')) return { group_memberships: [{ group_id: 70 }, { group_id: 71 }] };
      if (path(url) === '/search/count') return { count: 9 };
      return { results: [], meta: { has_more: false } };
    });
    const actAs = { actAs: { email: 'a@example.test' } };
    const outside = await runInCallScope(actAs, () => countTickets(client, { from: '2026-11-01', groupBy: 'status', groupId: '99' }, NOW));
    expect(outside).toMatchObject({ total: 0, groups: [] });
    expect(requests.some(url => path(url).startsWith('/search'))).toBe(false);
    await runInCallScope(actAs, () => countTickets(client, { from: '2026-11-01', groupBy: 'status', groupId: '71', status: ['open'] }, NOW));
    expect(requests.find(url => path(url) === '/search/count')?.searchParams.get('query')).toBe('type:ticket group:71 created>=2026-11-01 created<=2026-12-08 status:open');
  });

  it('shows a person who sees only their own tickets only their own workload', async () => {
    const { client, requests } = fake(url => {
      if (path(url) === '/users/search') return { users: [{ id: 501, email: 'a@example.test', role: 'agent', ticket_restriction: 'assigned' }] };
      if (path(url) === '/search/export') return { results: [t(1), t(4, { assignee_id: 503 })], meta: { has_more: false } };
      if (path(url) === '/groups/70/users') return { users: [{ id: 501, name: 'Agent A' }, { id: 502, name: 'Agent B' }] };
      return undefined;
    });
    const result = await runInCallScope({ actAs: { email: 'a@example.test' } }, () => agentWorkload(client, { groupId: '70' }));
    expect(requests.find(url => path(url) === '/search/export')?.searchParams.get('query')).toBe('type:ticket status<solved assignee:501 group:70');
    expect(result.agents.map(agent => agent.agentId)).toEqual(['501']);
  });
});

describe("a customer's history", () => {
  it('counts per status and month and lists the most recent tickets', async () => {
    const { client, requests } = fake(url =>
      path(url) === '/search/export'
        ? {
            results: [
              t(1, { status: 'solved', created_at: '2026-10-05T00:00:00Z', tags: ['billing'] }),
              t(2, { created_at: '2026-11-20T00:00:00Z', tags: ['billing', 'vip'] }),
              t(3, { status: 'closed', created_at: '2026-11-01T00:00:00Z' }),
            ],
            meta: { has_more: false },
          }
        : undefined,
    );
    const result = await customerHistory(client, { organizationId: '21' }, NOW);
    expect(requests[0]?.searchParams.get('query')).toBe('type:ticket organization:21 created>=2025-12-01');
    expect(result.byMonth).toEqual([
      { month: '2026-10', created: 1, solved: 1 },
      { month: '2026-11', created: 2, solved: 1 },
    ]);
    expect(result.topTags[0]).toEqual({ tag: 'billing', count: 2 });
    expect(result.recent.map(ticket => ticket.id)).toEqual(['2', '3', '1']);
    await expect(customerHistory(client, {}, NOW)).rejects.toThrow(/one of them/);
    expect(BASE).toContain('zendesk');
  });
});
