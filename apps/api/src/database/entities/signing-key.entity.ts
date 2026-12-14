import { jsonb, pgTable, text, timestamp, varchar } from 'drizzle-orm/pg-core';

/**
 * The ES256 keys MCID signs its tokens with. The public half is published in
 * the JWKS; the private half is stored sealed (AES-256-GCM) under
 * SIGNING_MASTER_KEY and only KeysService opens it.
 *
 * A key signs from `sign_from` until the next key's `sign_from`, and is
 * published until `unpublish_at` (for good while that is null).
 */
export const signingKeys = pgTable('signing_keys', {
  /** RFC 7638 thumbprint of the public key, base64url. */
  kid: varchar('kid', { length: 64 }).primaryKey(),
  alg: varchar('alg', { length: 16 }).notNull(),
  publicJwk: jsonb('public_jwk').$type<Record<string, string>>().notNull(),
  /** `v1.<iv>.<tag>.<ciphertext>`, bound to the kid as additional data. */
  sealedPrivate: text('sealed_private').notNull(),
  /** Which master key sealed it, so the master key can be rotated later. */
  masterKeyId: varchar('master_key_id', { length: 32 }).notNull(),
  signFrom: timestamp('sign_from', { withTimezone: true }).notNull(),
  unpublishAt: timestamp('unpublish_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true })
    .defaultNow()
    .notNull(),
});

export type SigningKeyRow = typeof signingKeys.$inferSelect;
