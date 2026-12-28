import { Inject, Injectable } from '@nestjs/common';
import { asc, eq, sql } from 'drizzle-orm';
import { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { DRIZZLE } from '../../database/database.module';
import * as schema from '../../database/entities';
import type { SigningKeyRow } from '../../database/entities';

export type NewSigningKey = Omit<SigningKeyRow, 'createdAt'>;
export type SigningKeyPatch = Partial<
  Pick<SigningKeyRow, 'signFrom' | 'unpublishAt'>
>;

/** What the schedule may do while it holds the lock. */
export interface SigningKeyWriter {
  findAll(): Promise<SigningKeyRow[]>;
  insert(row: NewSigningKey): Promise<void>;
  update(kid: string, patch: SigningKeyPatch): Promise<void>;
}

/**
 * Any number from a fixed space, the same in every instance: two instances
 * planning at once queue on it instead of both creating a key.
 */
const SCHEDULE_LOCK_ID = 310_001;

type Db = NodePgDatabase<typeof schema>;

@Injectable()
export class KeysRepository {
  constructor(@Inject(DRIZZLE) private readonly db: Db) {}

  findAll(): Promise<SigningKeyRow[]> {
    return this.findAllIn(this.db);
  }

  /**
   * Runs `work` in one transaction holding a Postgres advisory lock, released
   * at commit or rollback. Every change to the key timeline goes through here.
   */
  withScheduleLock<T>(
    work: (writer: SigningKeyWriter) => Promise<T>,
  ): Promise<T> {
    return this.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(${SCHEDULE_LOCK_ID})`);
      return work({
        findAll: () => this.findAllIn(tx),
        insert: async (row) => {
          await tx.insert(schema.signingKeys).values(row);
        },
        update: async (kid, patch) => {
          await tx
            .update(schema.signingKeys)
            .set(patch)
            .where(eq(schema.signingKeys.kid, kid));
        },
      });
    });
  }

  private findAllIn(db: Pick<Db, 'select'>): Promise<SigningKeyRow[]> {
    return db
      .select()
      .from(schema.signingKeys)
      .orderBy(asc(schema.signingKeys.signFrom));
  }
}
