import {
  boolean,
  check,
  index,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { projects } from './project.entity';

export const clients = pgTable(
  'clients',
  {
    clientId: varchar('client_id', { length: 255 }).primaryKey(),
    projectId: uuid('project_id')
      .references(() => projects.id, { onDelete: 'cascade' })
      .notNull(),
    name: varchar('name', { length: 255 }).notNull(),
    kind: varchar('kind', { length: 16 }).notNull(),
    authMethod: varchar('auth_method', { length: 32 }).notNull(),
    secretHash: varchar('secret_hash', { length: 255 }),
    secretPrefix: varchar('secret_prefix', { length: 64 }),
    secretCreatedAt: timestamp('secret_created_at', { withTimezone: true }),
    secretLastUsedAt: timestamp('secret_last_used_at', { withTimezone: true }),
    postLogoutRedirectUris: text('post_logout_redirect_uris')
      .array()
      .default([])
      .notNull(),
    backchannelLogoutUri: text('backchannel_logout_uri'),
    isActive: boolean('is_active').default(true).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => ({
    projectIdx: index('clients_project_id_idx').on(t.projectId),
    kindCheck: check(
      'clients_kind_check',
      sql`${t.kind} in ('web', 'spa', 'native', 'service')`,
    ),
    authMethodCheck: check(
      'clients_auth_method_check',
      sql`(${t.kind} in ('web', 'service') and ${t.authMethod} = 'client_secret_basic') or (${t.kind} in ('spa', 'native') and ${t.authMethod} = 'none')`,
    ),
    secretCheck: check(
      'clients_secret_check',
      sql`(${t.authMethod} = 'none' and ${t.secretHash} is null and ${t.secretPrefix} is null and ${t.secretCreatedAt} is null) or (${t.authMethod} = 'client_secret_basic' and ${t.secretHash} is not null and ${t.secretCreatedAt} is not null)`,
    ),
  }),
);

export const clientRedirectUris = pgTable(
  'client_redirect_uris',
  {
    clientId: varchar('client_id', { length: 255 })
      .references(() => clients.clientId, { onDelete: 'cascade' })
      .notNull(),
    uri: text('uri').notNull(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.clientId, t.uri] }),
  }),
);

export type Client = typeof clients.$inferSelect;
export type ClientRedirectUri = typeof clientRedirectUris.$inferSelect;
