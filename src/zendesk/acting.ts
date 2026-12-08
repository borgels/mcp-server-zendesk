import { ActAsRefusedError } from '../act-as.js';
import type { UpstreamClient } from './client.js';
import { currentActAs } from './policy.js';
import { idText, list, record } from './form.js';

/** The request a change makes to find the person it is made for (declared in each write tool's `upstream`). */
export const ACT_AS_LOOKUP = { access: 'read', method: 'GET', path: '/users/search' } as const;

/**
 * The Zendesk user id of the person the host asked the call to be made for (`actAs`), or undefined when the host gave
 * none. The person must be exactly one active, unsuspended agent or admin whose email matches case-insensitively;
 * otherwise the change is refused (ActAsRefusedError 'no_user') and nothing is sent. A change is never made as the
 * key's own user instead.
 *
 * The id goes on the change where Zendesk records who did it: a comment's `author_id` and a new ticket's
 * `submitter_id`. Reads always go as the key's own user.
 */
export async function actingUserId(client: UpstreamClient): Promise<number | undefined> {
  const actAs = currentActAs();
  if (!actAs) return undefined;
  const answer = record(await client.get(ACT_AS_LOOKUP.path, { query: `email:${actAs.email}` }));
  const matches = list(answer.users)
    .map(record)
    .filter(
      user =>
        typeof user.email === 'string' &&
        user.email.trim().toLowerCase() === actAs.email &&
        user.active !== false &&
        user.suspended !== true &&
        (user.role === 'agent' || user.role === 'admin'),
    );
  const id = matches.length === 1 ? idText(matches[0]?.id) : null;
  if (id === null) throw new ActAsRefusedError('no_user');
  return Number(id);
}
