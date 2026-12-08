import { ActAsRefusedError } from '../act-as.js';
import { encodePathParam } from '../path-params.js';
import type { UpstreamClient } from './client.js';
import { currentActAs } from './policy.js';
import { idText, list, record } from './form.js';

/** The request a call makes to find the person it is made for (declared in each tool's `upstream`). */
export const ACT_AS_LOOKUP = { access: 'read', method: 'GET', path: '/users/search' } as const;
/** The requests that find which groups or organizations a restricted person may see tickets in. */
export const ACCESS_LOOKUPS = [
  { access: 'read', method: 'GET', path: '/users/{userId}/group_memberships' },
  { access: 'read', method: 'GET', path: '/users/{userId}/organization_memberships' },
] as const;
/** The request a change makes to read what the person's role allows (only for an agent with a custom role). */
export const ROLE_LOOKUP = { access: 'read', method: 'GET', path: '/custom_roles' } as const;
/** Everything a read makes to find the person and what they may see. */
export const PERSON_READ_LOOKUPS = [ACT_AS_LOOKUP, ...ACCESS_LOOKUPS] as const;
/** Everything a change makes to find the person, what they may see and what their role allows. */
export const PERSON_WRITE_LOOKUPS = [ACT_AS_LOOKUP, ...ACCESS_LOOKUPS, ROLE_LOOKUP] as const;

/**
 * Which tickets a person may see and change, from their Zendesk user's `ticket_restriction`: all of them, those
 * assigned to them, those they requested, or those in their groups or organizations.
 */
export type TicketAccess =
  | { readonly kind: 'all' }
  | { readonly kind: 'assigned' }
  | { readonly kind: 'requested' }
  | { readonly kind: 'groups'; readonly ids: readonly string[] }
  | { readonly kind: 'organization'; readonly ids: readonly string[] };

/** The person a call is made for, as Zendesk knows them. */
export interface ActingPerson {
  /** Their Zendesk user id, as a number for request bodies. */
  readonly id: number;
  readonly role: 'agent' | 'admin';
  /** The tickets they may see and change. */
  readonly access: TicketAccess;
  /** They may only write internal notes (a light agent, `only_private_comments`). */
  readonly privateCommentsOnly: boolean;
  /** Their custom role, when they have one (agents only); read from Zendesk only when a change needs it. */
  readonly customRoleId: string | null;
}

/** Why a call was refused for the person's own access in Zendesk. Our own fixed texts. */
export type PersonRefusal =
  | 'unknown_access'
  | 'ticket'
  | 'public_comment'
  | 'ticket_editing'
  | 'merge'
  | 'end_users'
  | 'organizations'
  | 'ratings';

export const PERSON_REFUSAL_TEXTS: Readonly<Record<PersonRefusal, string>> = Object.freeze({
  unknown_access: "Refused: the person's access in Zendesk could not be read, so nothing was done.",
  ticket: 'Refused: the person does not have access to this ticket in Zendesk; nothing was done.',
  public_comment: 'Refused: the person may only write internal notes in Zendesk; nothing was sent.',
  ticket_editing: "Refused: the person's role in Zendesk does not allow changing tickets; nothing was changed.",
  merge: "Refused: the person's role in Zendesk does not allow merging tickets; nothing was changed.",
  end_users: "Refused: the person's role in Zendesk does not allow changing this customer; nothing was changed.",
  organizations: "Refused: the person's role in Zendesk does not allow changing organizations; nothing was changed.",
  ratings: 'Refused: the person sees only some tickets in Zendesk, and satisfaction ratings cannot be limited to them; nothing was read.',
});

/** Thrown when the person's own access in Zendesk does not allow the call. Nothing is sent after it. */
export class PersonAccessError extends Error {
  readonly refusal: PersonRefusal;

  constructor(refusal: PersonRefusal) {
    super(PERSON_REFUSAL_TEXTS[refusal]);
    this.name = 'PersonAccessError';
    this.refusal = refusal;
  }
}

const RESTRICTIONS = new Set(['assigned', 'requested', 'groups', 'organization']);

async function membershipIds(client: UpstreamClient, userId: string, kind: 'group' | 'organization'): Promise<string[]> {
  const path = `/users/${encodePathParam(userId, 'userId')}/${kind}_memberships`;
  const answer = record(await client.get(path, { per_page: 100 }));
  if (typeof answer.next_page === 'string' && answer.next_page !== '') {
    // More than 100 memberships: rather than guess at the rest, the call is refused.
    throw new PersonAccessError('unknown_access');
  }
  const ids = list(answer[`${kind}_memberships`])
    .map(record)
    .map(membership => idText(membership[`${kind}_id`]))
    .filter((id): id is string => id !== null);
  return [...new Set(ids)];
}

/**
 * The person the host asked the call to be made for (`actAs`), or undefined when the host gave none. The person must
 * be exactly one active, unsuspended agent or admin whose email matches case-insensitively; otherwise the call is
 * refused (ActAsRefusedError 'no_user') and nothing is sent. A call is never made as the key's own user instead.
 *
 * With the person come the limits Zendesk puts on them: which tickets they may see (`ticket_restriction`) and whether
 * they may write public replies (`only_private_comments`). A value this server does not know (a new restriction, a
 * restricted agent without one and without a custom role, more than 100 memberships) refuses the call rather than guess.
 */
export async function actingPerson(client: UpstreamClient): Promise<ActingPerson | undefined> {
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
  const user = matches.length === 1 ? matches[0] : undefined;
  const id = user ? idText(user.id) : null;
  if (!user || id === null) throw new ActAsRefusedError('no_user');
  const role = user.role as 'agent' | 'admin';
  if (role === 'admin') {
    return Object.freeze({ id: Number(id), role, access: Object.freeze({ kind: 'all' as const }), privateCommentsOnly: false, customRoleId: null });
  }

  const restriction = user.ticket_restriction;
  const customRoleId = idText(user.custom_role_id);
  let access: TicketAccess;
  if (restriction === null || restriction === undefined) {
    // A restricted agent without a ticket restriction is limited in a way only a custom role says; without one to read,
    // this server cannot tell what the person may do.
    if (user.restricted_agent === true && customRoleId === null) throw new PersonAccessError('unknown_access');
    access = { kind: 'all' };
  } else if (typeof restriction === 'string' && RESTRICTIONS.has(restriction)) {
    if (restriction === 'groups') access = { kind: 'groups', ids: await membershipIds(client, id, 'group') };
    else if (restriction === 'organization') access = { kind: 'organization', ids: await membershipIds(client, id, 'organization') };
    else access = { kind: restriction as 'assigned' | 'requested' };
  } else {
    throw new PersonAccessError('unknown_access');
  }
  return Object.freeze({
    id: Number(id),
    role,
    access: Object.freeze(access),
    privateCommentsOnly: user.only_private_comments === true,
    customRoleId,
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Which tickets the person may see

/** The fields of a ticket that decide whether a person may see it (from Zendesk's record or a ticket summary). */
export interface TicketOwnership {
  assigneeId: string | null;
  requesterId: string | null;
  groupId: string | null;
  organizationId: string | null;
}

/** The ownership fields of a ticket record as Zendesk gives it. */
export function ownershipOf(ticket: Record<string, unknown>): TicketOwnership {
  return {
    assigneeId: idText(ticket.assignee_id),
    requesterId: idText(ticket.requester_id),
    groupId: idText(ticket.group_id),
    organizationId: idText(ticket.organization_id),
  };
}

/** Whether the person may see (and so change) a ticket. Without a person: always. */
export function maySeeTicket(person: ActingPerson | undefined, ticket: TicketOwnership): boolean {
  if (!person) return true;
  const access = person.access;
  const self = String(person.id);
  switch (access.kind) {
    case 'all':
      return true;
    case 'assigned':
      return ticket.assigneeId === self;
    case 'requested':
      return ticket.requesterId === self;
    case 'groups':
      return ticket.groupId !== null && access.ids.includes(ticket.groupId);
    case 'organization':
      return ticket.organizationId !== null && access.ids.includes(ticket.organizationId);
  }
}

/**
 * Search terms that limit a Zendesk search to the tickets the person may see; Zendesk joins repeated terms for one
 * property with OR. `null` when the person may see no tickets at all (no groups or organizations), so nothing need be
 * asked. Search results are also checked one by one with maySeeTicket, whatever the search answered.
 */
export function accessTerms(person: ActingPerson | undefined): string[] | null {
  if (!person) return [];
  const access = person.access;
  switch (access.kind) {
    case 'all':
      return [];
    case 'assigned':
      return [`assignee:${person.id}`];
    case 'requested':
      return [`requester:${person.id}`];
    case 'groups':
      return access.ids.length === 0 ? null : access.ids.map(id => `group:${id}`);
    case 'organization':
      return access.ids.length === 0 ? null : access.ids.map(id => `organization:${id}`);
  }
}

/**
 * The person's access terms together with a search's own terms. Zendesk reads a keyword given more than once as "or"
 * (`group:1 group:2 group:70` finds the tickets in any of them), so a filter on the keyword the access is made of is
 * not simply added: when every such filter lies within the access, the filters alone narrow it; when one lies outside,
 * no ticket can match and the result is null. Null access (the person sees no tickets) stays null.
 */
export function scopeTerms(access: readonly string[] | null, filters: ReadonlyArray<string | undefined | null | false>): string[] | null {
  if (access === null) return null;
  const given = filters.filter((term): term is string => typeof term === 'string' && term !== '');
  const keywordOf = (term: string) => {
    const colon = term.indexOf(':');
    return colon > 0 && /^[a-z_]+$/.test(term.slice(0, colon)) ? term.slice(0, colon) : null;
  };
  const accessKeyword = access.length > 0 ? keywordOf(access[0]!) : null;
  if (accessKeyword === null) return [...access, ...given];
  const same = given.filter(term => keywordOf(term) === accessKeyword);
  if (same.length === 0) return [...access, ...given];
  return same.every(term => access.includes(term)) ? given : null;
}

/** Whether the person sees only some tickets. */
export function isRestricted(person: ActingPerson | undefined): person is ActingPerson {
  return person !== undefined && person.access.kind !== 'all';
}

// ---------------------------------------------------------------------------------------------------------------
// What the person's role allows

/** What a custom role allows, from its `configuration` (Zendesk custom roles API). */
interface RoleConfiguration {
  ticket_editing?: unknown;
  ticket_merge?: unknown;
  ticket_comment_access?: unknown;
  end_user_profile_access?: unknown;
  organization_editing?: unknown;
}

/** The configuration of the person's custom role, or null when they have none. Refuses when it cannot be read. */
async function roleConfiguration(client: UpstreamClient, person: ActingPerson): Promise<RoleConfiguration | null> {
  if (person.role === 'admin' || person.customRoleId === null) return null;
  let answer: Record<string, unknown>;
  try {
    answer = record(await client.get(ROLE_LOOKUP.path));
  } catch {
    throw new PersonAccessError('unknown_access');
  }
  const role = list(answer.custom_roles)
    .map(record)
    .find(candidate => idText(candidate.id) === person.customRoleId);
  if (!role || typeof role.configuration !== 'object' || role.configuration === null) throw new PersonAccessError('unknown_access');
  return role.configuration as RoleConfiguration;
}

/** What a change needs the person's role in Zendesk to allow. */
export interface ChangeNeeds {
  /** A public reply or a public first message. */
  publicComment?: boolean;
  /** Changing ticket fields (status, assignee, tags, ...). */
  ticketEditing?: boolean;
  merge?: boolean;
  /** Changing a customer whose default organization is this (null: none). */
  endUser?: { organizationId: string | null };
  organizations?: boolean;
}

/**
 * Refuses (PersonAccessError) a change the person may not make in Zendesk: a public comment from someone who may only
 * write internal notes, and what their custom role does not allow. Without a person, nothing is checked.
 */
export async function assertPersonMay(client: UpstreamClient, person: ActingPerson | undefined, needs: ChangeNeeds): Promise<void> {
  if (!person) return;
  if (needs.publicComment && person.privateCommentsOnly) throw new PersonAccessError('public_comment');
  const configuration = await roleConfiguration(client, person);
  if (!configuration) return;
  if (needs.publicComment && configuration.ticket_comment_access !== undefined && configuration.ticket_comment_access !== 'public') {
    throw new PersonAccessError('public_comment');
  }
  if ((needs.ticketEditing || needs.merge) && configuration.ticket_editing === false) throw new PersonAccessError('ticket_editing');
  if (needs.merge && configuration.ticket_merge === false) throw new PersonAccessError('merge');
  if (needs.organizations && configuration.organization_editing === false) throw new PersonAccessError('organizations');
  if (needs.endUser) {
    const level = configuration.end_user_profile_access;
    if (level === 'edit' || level === 'full' || level === undefined) return;
    if (level === 'edit-within-org') {
      const own = await membershipIds(client, String(person.id), 'organization');
      if (needs.endUser.organizationId !== null && own.includes(needs.endUser.organizationId)) return;
    }
    throw new PersonAccessError('end_users');
  }
}

/** Reads one ticket and refuses (PersonAccessError 'ticket') when the person may not see it. Returns the record. */
export async function ticketForPerson(
  client: UpstreamClient,
  person: ActingPerson | undefined,
  path: string,
): Promise<Record<string, unknown>> {
  const ticket = record(record(await client.get(path)).ticket);
  if (!maySeeTicket(person, ownershipOf(ticket))) throw new PersonAccessError('ticket');
  return ticket;
}
