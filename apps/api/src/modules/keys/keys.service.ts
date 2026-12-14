import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { KeyObject } from 'crypto';
import type { SigningKeyRow } from '../../database/entities';
import { AuditService } from '../audit/audit.service';
import {
  generateSigningKey,
  masterKeyId,
  openPrivateKey,
  parseMasterKey,
  PublicJwk,
  sealPrivateKey,
  signEs256,
  SIGNING_ALG,
} from './key-material';
import {
  currentSigner,
  isPublished,
  KeyStatus,
  keyStatus,
  planSchedule,
  SchedulePolicy,
} from './key-schedule';
import { KeysRepository, SigningKeyWriter } from './keys.repository';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const RUN_EVERY_MS = 15 * 60 * 1000;
/** A first run right after boot, so a fresh deployment has a key at once. */
const FIRST_RUN_DELAY_MS = 1000;

/** Signs with the current key. The private key itself never leaves KeysService. */
export interface Signer {
  kid: string;
  alg: typeof SIGNING_ALG;
  sign(data: Buffer): Buffer;
}

export interface SigningKeySummary {
  kid: string;
  alg: string;
  status: KeyStatus;
  signFrom: string;
  unpublishAt: string | null;
  createdAt: string;
}

export interface Actor {
  memberId: string;
  ipAddress: string | null;
  userAgent: string | null;
}

/**
 * The only code that opens private signing keys. It keeps one key signing and
 * the next one published ahead of time, publishes the public halves for the
 * JWKS, and lets root withdraw a key at once.
 *
 * Without SIGNING_MASTER_KEY (allowed outside production) no key is created
 * and there is no signer; published keys and withdrawal still work.
 */
@Injectable()
export class KeysService {
  private readonly logger = new Logger(KeysService.name);
  private readonly master: Buffer | null;
  private readonly masterId: string | null;
  private readonly policy: SchedulePolicy;
  /** Opened private keys, by kid: opening is checked once per process. */
  private readonly opened = new Map<string, KeyObject>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private firstRun: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly repository: KeysRepository,
    config: ConfigService,
    private readonly audit: AuditService,
  ) {
    const raw = config.get<string>('app.signingMasterKey', '');
    this.master = raw ? parseMasterKey(raw) : null;
    this.masterId = this.master ? masterKeyId(this.master) : null;
    this.policy = {
      rotateEveryMs: config.get<number>('app.signingKeyRotateDays', 7) * DAY,
      publishAheadMs:
        config.get<number>('app.signingKeyPublishAheadHours', 24) * HOUR,
      keepAfterMs:
        config.get<number>('app.signingKeyKeepAfterHours', 24) * HOUR,
    };
  }

  get enabled(): boolean {
    return this.master !== null;
  }

  /** Creates or promotes keys as the schedule says. Safe on several instances. */
  async runSchedule(now = new Date()): Promise<{ created: string | null }> {
    if (!this.enabled) return { created: null };
    const created = await this.repository.withScheduleLock((writer) =>
      this.applyPlan(writer, now),
    );
    if (created) {
      this.logger.log(`Created signing key ${created}`);
    }
    return { created };
  }

  /**
   * Takes a key out of the JWKS now. If it was signing, the pending key (or a
   * new one) signs from now on. Audited.
   */
  async withdraw(
    kid: string,
    actor: Actor,
    now = new Date(),
  ): Promise<{ withdrawn: string; signer: string | null }> {
    const signer = await this.repository.withScheduleLock(async (writer) => {
      const key = (await writer.findAll()).find((k) => k.kid === kid);
      if (!key || !isPublished(key, now)) {
        throw new NotFoundException('No published signing key with this kid');
      }
      await writer.update(kid, { unpublishAt: now });
      if (this.enabled) await this.applyPlan(writer, now);
      return currentSigner(await writer.findAll(), now)?.kid ?? null;
    });
    this.opened.delete(kid);

    this.logger.warn(`Signing key ${kid} withdrawn by ${actor.memberId}`);
    this.audit.logAction({
      actorId: actor.memberId,
      actionType: 'access',
      action: 'signing_key_withdrawn',
      entityType: 'signing_key',
      entityId: kid,
      details: { signer },
      ipAddress: actor.ipAddress,
      userAgent: actor.userAgent,
      severity: 'warning',
    });
    return { withdrawn: kid, signer };
  }

  /** The public keys projects verify with: every key published now. */
  async jwks(now = new Date()): Promise<{ keys: PublicJwk[] }> {
    const rows = await this.repository.findAll();
    return {
      keys: rows
        .filter((k) => isPublished(k, now))
        .map((k) => k.publicJwk as unknown as PublicJwk),
    };
  }

  async list(now = new Date()): Promise<SigningKeySummary[]> {
    const rows = await this.repository.findAll();
    return rows.map((k) => ({
      kid: k.kid,
      alg: k.alg,
      status: keyStatus(k, rows, now),
      signFrom: k.signFrom.toISOString(),
      unpublishAt: k.unpublishAt?.toISOString() ?? null,
      createdAt: k.createdAt.toISOString(),
    }));
  }

  /** The signer for tokens issued now, or null when no key signs. */
  async getSigner(now = new Date()): Promise<Signer | null> {
    if (!this.enabled) return null;
    const row = currentSigner(await this.repository.findAll(), now);
    if (!row) return null;
    const key = this.open(row as SigningKeyRow);
    return {
      kid: row.kid,
      alg: SIGNING_ALG,
      sign: (data) => signEs256(key, data),
    };
  }

  startSchedule(): void {
    if (this.timer || this.firstRun) return;
    const run = () => {
      this.runSchedule().catch((err: Error) => {
        this.logger.error(`Signing key schedule failed: ${err.message}`);
      });
    };
    this.firstRun = setTimeout(run, FIRST_RUN_DELAY_MS);
    this.firstRun.unref();
    this.timer = setInterval(run, RUN_EVERY_MS);
    this.timer.unref();
  }

  stopSchedule(): void {
    if (this.firstRun) clearTimeout(this.firstRun);
    if (this.timer) clearInterval(this.timer);
    this.firstRun = null;
    this.timer = null;
  }

  /** Applies the schedule's plan; returns the kid it created, if any. */
  private async applyPlan(
    writer: SigningKeyWriter,
    now: Date,
  ): Promise<string | null> {
    const plan = planSchedule(await writer.findAll(), now, this.policy);
    for (const { kid, ...patch } of plan.updates) {
      await writer.update(kid, patch);
    }
    if (!plan.create) return null;

    const { kid, publicJwk, privateKey } = generateSigningKey();
    await writer.insert({
      kid,
      alg: SIGNING_ALG,
      publicJwk: { ...publicJwk },
      sealedPrivate: sealPrivateKey(privateKey, kid, this.master!),
      masterKeyId: this.masterId!,
      signFrom: plan.create.signFrom,
      unpublishAt: null,
    });
    return kid;
  }

  private open(row: SigningKeyRow): KeyObject {
    const cached = this.opened.get(row.kid);
    if (cached) return cached;
    if (row.masterKeyId !== this.masterId) {
      throw new Error(
        `Signing key ${row.kid} was sealed under another master key (${row.masterKeyId})`,
      );
    }
    const key = openPrivateKey(row.sealedPrivate, row.kid, this.master!);
    this.opened.set(row.kid, key);
    return key;
  }
}
