// Escalate in one call: change the ticket, add an internal note with the reason, and set CCs and followers.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NEW_RECIPIENT_NEEDED } from '../src/zendesk/tickets.js';
import { BASE, gateway, texts } from './helpers.js';

const originalEnv = { ...process.env };
beforeEach(() => {
  for (const name of Object.keys(process.env)) if (name.startsWith('ZENDESK_')) delete process.env[name];
  process.env.ZENDESK_ENABLE_WRITES = 'true';
});
afterEach(() => {
  process.env = { ...originalEnv };
});

const sentBody = (fetchImpl: { mock: { calls: unknown[][] } }) => {
  const call = fetchImpl.mock.calls.find(([, init]) => ['PUT', 'POST'].includes(String((init as RequestInit | undefined)?.method)));
  return call ? (JSON.parse(String((call[1] as RequestInit).body)) as Record<string, unknown>) : undefined;
};

const answer = { ticket: { id: 5, status: 'open', email_cc_ids: [31, 32], follower_ids: [41] } };

describe('update_ticket', () => {
  it('escalates with an internal note in the same change', async () => {
    const { gw, fetchImpl } = gateway({ [`PUT ${BASE}/tickets/5`]: { body: answer } });
    const result = await gw.callTool('update_ticket', { ticketId: '5', groupId: '70', priority: 'urgent', note: 'Escalated: payment failed twice.' });
    expect(result.isError).toBeUndefined();
    expect(sentBody(fetchImpl)).toEqual({
      ticket: { priority: 'urgent', group_id: 70, comment: { body: 'Escalated: payment failed twice.', public: false } },
    });
    expect(result.structuredContent).toMatchObject({ ccIds: ['31', '32'], followerIds: ['41'] });
  });

  it('takes a note alone', async () => {
    const { gw, fetchImpl } = gateway({ [`PUT ${BASE}/tickets/5`]: { body: answer } });
    expect((await gw.callTool('update_ticket', { ticketId: '5', note: 'Waiting for the supplier.' })).isError).toBeUndefined();
    expect(sentBody(fetchImpl)).toEqual({ ticket: { comment: { body: 'Waiting for the supplier.', public: false } } });
    expect((await gw.callTool('update_ticket', { ticketId: '5' })).isError).toBe(true);
  });

  it('adds and removes CCs and followers by id or email; a new CC needs newRecipient', async () => {
    const { gw, fetchImpl } = gateway({ [`PUT ${BASE}/tickets/5`]: { body: answer } });
    const refused = await gw.callTool('update_ticket', { ticketId: '5', addCcs: ['someone@example.test'] });
    expect(texts(refused)[0]).toBe(NEW_RECIPIENT_NEEDED);
    expect(fetchImpl).not.toHaveBeenCalled();
    const result = await gw.callTool('update_ticket', {
      ticketId: '5',
      addCcs: ['someone@example.test', '31'],
      removeCcs: ['32'],
      addFollowers: ['41'],
      removeFollowers: ['lead@example.test'],
      newRecipient: true,
    });
    expect(result.isError).toBeUndefined();
    expect(sentBody(fetchImpl)).toEqual({
      ticket: {
        email_ccs: [
          { user_email: 'someone@example.test', action: 'put' },
          { user_id: 31, action: 'put' },
          { user_id: 32, action: 'delete' },
        ],
        followers: [
          { user_id: 41, action: 'put' },
          { user_email: 'lead@example.test', action: 'delete' },
        ],
      },
    });
    // Removing a CC emails nobody new.
    expect((await gw.callTool('update_ticket', { ticketId: '5', removeCcs: ['32'] })).isError).toBeUndefined();
  });
});

describe('create_ticket', () => {
  it('CCs people on a new ticket when the caller says yes to new recipients', async () => {
    const { gw, fetchImpl } = gateway({ [`POST ${BASE}/tickets`]: { body: answer } });
    expect(texts(await gw.callTool('create_ticket', { subject: 'S', body: 'B', ccs: ['31'] }))[0]).toBe(NEW_RECIPIENT_NEEDED);
    await gw.callTool('create_ticket', { subject: 'S', body: 'B', ccs: ['31'], newRecipient: true });
    expect(sentBody(fetchImpl)).toMatchObject({ ticket: { email_ccs: [{ user_id: 31, action: 'put' }] } });
  });
});
