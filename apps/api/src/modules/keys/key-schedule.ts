/**
 * When signing keys are created, start signing and leave the JWKS.
 *
 * Pure functions over the keys' timelines, so the whole calendar is tested
 * with a fake clock. KeysService applies a plan inside a database lock.
 *
 * A key signs from its `signFrom` until the next key's `signFrom`. It is
 * published (in the JWKS) until `unpublishAt`, or for good while that is null.
 */

export interface KeyTimeline {
  kid: string;
  signFrom: Date;
  unpublishAt: Date | null;
}

export interface SchedulePolicy {
  /** How long each key signs. */
  rotateEveryMs: number;
  /** How long a new key is published before it signs, so every cached JWKS has it. */
  publishAheadMs: number;
  /** How long a retired key stays published, longer than any token it signed lives. */
  keepAfterMs: number;
}

export interface SchedulePlan {
  /** A key to create, signing from this time. */
  create: { signFrom: Date } | null;
  /** Changes to existing keys. */
  updates: { kid: string; signFrom?: Date; unpublishAt?: Date }[];
}

export type KeyStatus = 'pending' | 'signing' | 'retiring' | 'unpublished';

const NOTHING: SchedulePlan = { create: null, updates: [] };

export function isPublished(key: KeyTimeline, now: Date): boolean {
  return key.unpublishAt === null || key.unpublishAt > now;
}

/**
 * The key that signs now: the one whose signing period started last, as long
 * as it is still published. When that key was withdrawn there is no signer,
 * even if an older key is still published: a retired key never signs again.
 */
export function currentSigner(
  keys: KeyTimeline[],
  now: Date,
): KeyTimeline | null {
  let latest: KeyTimeline | null = null;
  for (const key of keys) {
    if (key.signFrom <= now && (!latest || key.signFrom > latest.signFrom)) {
      latest = key;
    }
  }
  return latest && isPublished(latest, now) ? latest : null;
}

export function keyStatus(
  key: KeyTimeline,
  keys: KeyTimeline[],
  now: Date,
): KeyStatus {
  if (!isPublished(key, now)) return 'unpublished';
  if (key.signFrom > now) return 'pending';
  return currentSigner(keys, now)?.kid === key.kid ? 'signing' : 'retiring';
}

/** What to change now so a key always signs and the next one is published in time. */
export function planSchedule(
  keys: KeyTimeline[],
  now: Date,
  policy: SchedulePolicy,
): SchedulePlan {
  const signer = currentSigner(keys, now);
  const pending =
    keys
      .filter((k) => k.signFrom > now && isPublished(k, now))
      .sort((a, b) => a.signFrom.getTime() - b.signFrom.getTime())[0] ?? null;

  if (!signer) {
    // First start, or the signer was withdrawn: something must sign at once.
    // A pending key is already in every cached JWKS, so it goes first.
    return pending
      ? { create: null, updates: [{ kid: pending.kid, signFrom: now }] }
      : { create: { signFrom: now }, updates: [] };
  }

  if (pending) return NOTHING;

  const dueAt = signer.signFrom.getTime() + policy.rotateEveryMs;
  if (now.getTime() < dueAt - policy.publishAheadMs) return NOTHING;

  // After downtime the planned switch may be close or past: never switch to
  // a key that was published less than publishAheadMs ago.
  const signFrom = new Date(
    Math.max(dueAt, now.getTime() + policy.publishAheadMs),
  );
  return {
    create: { signFrom },
    updates: [
      {
        kid: signer.kid,
        unpublishAt: new Date(signFrom.getTime() + policy.keepAfterMs),
      },
    ],
  };
}
