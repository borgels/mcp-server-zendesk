import { z } from 'zod/v4';
import { actingPerson, assertPersonMay, maySeeTicket } from './acting.js';
import { rowWrite, runBatch, type BatchOutcome } from '../batch.js';
import { formatUnknownError, nestedFailuresAsStatus, nestedFailureText } from '../errors.js';
import { encodePathParam } from '../path-params.js';
import type { UpstreamClient } from './client.js';
import {
  idNumber,
  idSchema,
  idText,
  list,
  nextPage,
  record,
  text,
  toOrganizationSummary,
  toTicketSummary,
  toUserSummary,
} from './form.js';
import { redactInScope } from './policy.js';
import { tagSchema } from './tickets.js';

const userPath = (userId: string) => `/users/${encodePathParam(userId, 'userId')}`;
const organizationPath = (organizationId: string) => `/organizations/${encodePathParam(organizationId, 'organizationId')}`;

/** Custom user or organization fields: key to value, as Zendesk names them. */
export const customValuesSchema = z
  .record(
    z.string().trim().min(1).max(100).regex(/^[a-z0-9_]+$/, 'a field key is lowercase letters, digits and _'),
    z.union([z.string().max(10_000), z.number(), z.boolean(), z.null()]),
  )
  .describe('Custom field values by field key.');

// ---------------------------------------------------------------------------------------------------------------
// The connected user

export async function whoami(client: UpstreamClient) {
  const user = record(record(await client.get('/users/me')).user);
  return {
    id: idText(user.id),
    name: text(user.name),
    email: text(user.email),
    role: text(user.role),
    locale: text(user.locale),
    timeZone: text(user.time_zone),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Users

export async function searchUsers(
  client: UpstreamClient,
  input: { query: string; role?: string; page?: number; perPage?: number },
) {
  const page = input.page ?? 1;
  const body = record(
    await client.get('/users/search', {
      query: input.role ? `role:${input.role} ${input.query}` : input.query,
      page,
      per_page: input.perPage ?? 25,
    }),
  );
  return { users: list(body.users).map(toUserSummary), nextPage: nextPage(body, page) };
}

export async function getUser(client: UpstreamClient, input: { userId: string; includeTickets?: boolean }) {
  const person = await actingPerson(client);
  const user = toUserSummary(record(await client.get(userPath(input.userId))).user);
  if (!input.includeTickets) return { user };
  const tickets = await client
    .get(`${userPath(input.userId)}/tickets/requested`, { sort_by: 'updated_at', sort_order: 'desc', per_page: 25 })
    .then(
      // For a person, only the tickets they may see.
      body => list(record(body).tickets).map(toTicketSummary).filter(ticket => maySeeTicket(person, ticket)),
      (error: unknown) => ({ error: nestedFailureText(error) }),
    );
  return { user, tickets };
}

/**
 * The explicit yes to change which tickets customers can see: a customer's organization, or an organization's email
 * domains (everyone with an address on the domain joins it). A model reading text from a ticket could be led to give
 * an outsider access to an organization's tickets; this field is the person's own decision, written to the audit.
 */
export const accessChangeSchema = z
  .literal(true)
  .optional()
  .describe(
    "Set to true only when the person asked for it: the change sets a customer's organization or an organization's email domains, which decides whose tickets customers can see. Recorded in the audit.",
  );

export const ACCESS_CHANGE_NEEDED =
  "This changes which tickets customers can see (a customer's organization or an organization's email domains). Give allowAccessChange: true only when the person asked for exactly that; nothing was changed.";

export const userFieldsShape = {
  name: z.string().trim().min(1).max(200),
  phone: z.string().trim().max(50),
  organizationId: idSchema.describe("Default organization id: the customer can see that organization's shared tickets. Needs allowAccessChange."),
  notes: z.string().max(10_000).describe('Notes about the customer, only agents see them.'),
  details: z.string().max(10_000).describe('Details, such as an address.'),
  tags: z.array(tagSchema).max(50).describe('Tags (replaces the existing tags).'),
  externalId: z.string().trim().max(200).describe("The customer's id in another system."),
  userFields: customValuesSchema,
};

type UserFields = {
  allowAccessChange?: true;
  name?: string;
  phone?: string;
  organizationId?: string;
  notes?: string;
  details?: string;
  tags?: string[];
  externalId?: string;
  userFields?: Record<string, unknown>;
};

function userBody(input: UserFields): Record<string, unknown> {
  const user: Record<string, unknown> = {};
  if (input.name !== undefined) user.name = input.name;
  if (input.phone !== undefined) user.phone = input.phone;
  if (input.organizationId !== undefined) user.organization_id = idNumber(input.organizationId);
  if (input.notes !== undefined) user.notes = input.notes;
  if (input.details !== undefined) user.details = input.details;
  if (input.tags !== undefined) user.tags = input.tags;
  if (input.externalId !== undefined) user.external_id = input.externalId;
  if (input.userFields !== undefined) user.user_fields = input.userFields;
  return user;
}

/** A customer (end user). Agents and administrators are made in Zendesk itself: the role is always end-user. */
export async function createUser(client: UpstreamClient, input: UserFields & { name: string; email?: string }) {
  if (input.organizationId !== undefined && input.allowAccessChange !== true) throw new Error(ACCESS_CHANGE_NEEDED);
  const user = { ...userBody(input), ...(input.email ? { email: input.email } : {}), role: 'end-user' };
  const person = await actingPerson(client);
  await assertPersonMay(client, person, { endUser: { organizationId: input.organizationId ?? null } });
  return { user: toUserSummary(record(await client.post('/users', { user })).user) };
}

export const NOT_A_CUSTOMER =
  'Only customers (end users) can be changed here. Agents and administrators are managed in Zendesk Admin Center; nothing was changed.';

/** Changes a customer's profile. A user who is not an end user is refused before anything is sent. */
export async function updateUser(client: UpstreamClient, input: UserFields & { userId: string }) {
  const user = userBody(input);
  if (Object.keys(user).length === 0) throw new Error('Nothing to change: give at least one field.');
  if (input.organizationId !== undefined && input.allowAccessChange !== true) throw new Error(ACCESS_CHANGE_NEEDED);
  const person = await actingPerson(client);
  const current = record(record(await client.get(userPath(input.userId))).user);
  if (current.role !== 'end-user') throw new Error(NOT_A_CUSTOMER);
  // The person's role must allow changing this customer, and, when the change moves them, the organization moved to.
  await assertPersonMay(client, person, { endUser: { organizationId: idText(current.organization_id) } });
  if (input.organizationId !== undefined) await assertPersonMay(client, person, { endUser: { organizationId: input.organizationId } });
  return { user: toUserSummary(record(await client.put(userPath(input.userId), { user })).user) };
}

// ---------------------------------------------------------------------------------------------------------------
// Organizations

export async function searchOrganizations(client: UpstreamClient, input: { name?: string; page?: number }) {
  const page = input.page ?? 1;
  const body = record(
    input.name
      ? await client.get('/organizations/autocomplete', { name: input.name, page, per_page: 25 })
      : await client.get('/organizations', { page, per_page: 25 }),
  );
  return { organizations: list(body.organizations).map(toOrganizationSummary), nextPage: nextPage(body, page) };
}

export async function getOrganization(client: UpstreamClient, input: { organizationId: string; includeTickets?: boolean }) {
  const person = await actingPerson(client);
  const organization = toOrganizationSummary(record(await client.get(organizationPath(input.organizationId))).organization);
  if (!input.includeTickets) return { organization };
  const tickets = await client
    .get(`${organizationPath(input.organizationId)}/tickets`, { sort_by: 'updated_at', sort_order: 'desc', per_page: 25 })
    .then(
      // For a person, only the tickets they may see.
      body => list(record(body).tickets).map(toTicketSummary).filter(ticket => maySeeTicket(person, ticket)),
      (error: unknown) => ({ error: nestedFailureText(error) }),
    );
  return { organization, tickets };
}

export const organizationFieldsShape = {
  notes: z.string().max(10_000).describe('Notes, only agents see them.'),
  details: z.string().max(10_000).describe('Details, such as an address.'),
  domainNames: z
    .array(z.string().trim().toLowerCase().regex(/^[a-z0-9.-]+\.[a-z]{2,}$/, 'a domain such as example.com'))
    .max(50)
    .describe('Email domains whose new users join this organization and can see its shared tickets (replaces the existing list). Needs allowAccessChange.'),
  tags: z.array(tagSchema).max(50).describe('Tags (replaces the existing tags).'),
  groupId: idSchema.describe("Group that gets the organization's new tickets."),
  externalId: z.string().trim().max(200).describe("The organization's id in another system."),
  organizationFields: customValuesSchema,
};

type OrganizationFields = {
  allowAccessChange?: true;
  name?: string;
  notes?: string;
  details?: string;
  domainNames?: string[];
  tags?: string[];
  groupId?: string;
  externalId?: string;
  organizationFields?: Record<string, unknown>;
};

function organizationBody(input: OrganizationFields): Record<string, unknown> {
  if (input.domainNames !== undefined && input.allowAccessChange !== true) throw new Error(ACCESS_CHANGE_NEEDED);
  const organization: Record<string, unknown> = {};
  if (input.name !== undefined) organization.name = input.name;
  if (input.notes !== undefined) organization.notes = input.notes;
  if (input.details !== undefined) organization.details = input.details;
  if (input.domainNames !== undefined) organization.domain_names = input.domainNames;
  if (input.tags !== undefined) organization.tags = input.tags;
  if (input.groupId !== undefined) organization.group_id = idNumber(input.groupId);
  if (input.externalId !== undefined) organization.external_id = input.externalId;
  if (input.organizationFields !== undefined) organization.organization_fields = input.organizationFields;
  return organization;
}

/**
 * The organization as Zendesk answered, with failures reported inside it reduced to their status. Not mapped: a
 * create answers with the whole record.
 */
export async function createOrganization(client: UpstreamClient, input: OrganizationFields & { name: string }) {
  organizationBody(input);
  await assertPersonMay(client, await actingPerson(client), { organizations: true });
  return postOrganization(client, input);
}

async function postOrganization(client: UpstreamClient, input: OrganizationFields & { name: string }) {
  return nestedFailuresAsStatus(await client.post('/organizations', { organization: organizationBody(input) }));
}

export const CREATE_ORGANIZATIONS_MAX = 100;

/** Create up to 100 organizations, each its own request, so each row has its own outcome (src/batch.ts). */
export async function createOrganizations(
  client: UpstreamClient,
  input: { items: Array<OrganizationFields & { name: string }> },
): Promise<BatchOutcome> {
  const key = (name: string) => name.trim().toLowerCase();
  // The person is resolved once, before any row: a refusal sends nothing.
  await assertPersonMay(client, await actingPerson(client), { organizations: true });
  return runBatch(input.items, {
    // Zendesk refuses a second organization with the same name; two rows with one name would fail half-way.
    check: (row, index) =>
      input.items.findIndex(other => key(other.name) === key(row.name)) !== index
        ? 'the same name as an earlier row'
        : row.domainNames !== undefined && row.allowAccessChange !== true
          ? 'email domains need allowAccessChange: true'
          : undefined,
    sendOne: row => rowWrite(postOrganization(client, row)),
    describeError: (error: unknown) => redactInScope(formatUnknownError(error)),
  });
}

export async function updateOrganization(client: UpstreamClient, input: OrganizationFields & { organizationId: string }) {
  const organization = organizationBody(input);
  if (Object.keys(organization).length === 0) throw new Error('Nothing to change: give at least one field.');
  await assertPersonMay(client, await actingPerson(client), { organizations: true });
  const answer = record(await client.put(organizationPath(input.organizationId), { organization }));
  return { organization: toOrganizationSummary(answer.organization) };
}

// ---------------------------------------------------------------------------------------------------------------
// Groups

export async function listGroups(client: UpstreamClient, input: { groupId?: string }) {
  if (input.groupId) {
    const body = record(await client.get(`/groups/${encodePathParam(input.groupId, 'groupId')}/users`, { per_page: 100 }));
    return {
      groupId: input.groupId,
      agents: list(body.users)
        .map(record)
        .filter(user => user.active !== false && user.suspended !== true)
        .map(user => ({ id: idText(user.id), name: text(user.name), role: text(user.role) })),
    };
  }
  const body = record(await client.get('/groups/assignable', { per_page: 100 }));
  return {
    groups: list(body.groups)
      .map(record)
      .filter(group => group.deleted !== true)
      .map(group => ({ id: idText(group.id), name: text(group.name), description: text(group.description), isDefault: group.default === true })),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Help Center

export async function searchHelpCenter(client: UpstreamClient, input: { query: string; locale?: string; perPage?: number }) {
  const body = record(
    await client.get('/help_center/articles/search', { query: input.query, locale: input.locale, per_page: input.perPage ?? 10 }),
  );
  return {
    articles: list(body.results).map(value => {
      const article = record(value);
      return {
        id: idText(article.id),
        title: text(article.title),
        snippet: text(article.snippet),
        url: text(article.html_url),
        locale: text(article.locale),
        updatedAt: text(article.updated_at),
      };
    }),
  };
}
