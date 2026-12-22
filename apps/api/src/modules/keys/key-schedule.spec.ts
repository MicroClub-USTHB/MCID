import {
  KeyTimeline,
  currentSigner,
  isPublished,
  keyStatus,
  planSchedule,
  SchedulePolicy,
} from './key-schedule';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const POLICY: SchedulePolicy = {
  rotateEveryMs: 7 * DAY,
  publishAheadMs: DAY,
  keepAfterMs: DAY,
};
const T0 = new Date('2026-12-01T00:00:00Z');
const at = (ms: number) => new Date(T0.getTime() + ms);

/**
 * Plays the schedule the way the timer does: plan, apply, repeat, with a fake
 * clock and fresh kids, so the tests read like a calendar.
 */
class FakeStore {
  keys: KeyTimeline[] = [];
  private next = 1;

  run(now: Date): void {
    const step = planSchedule(this.keys, now, POLICY);
    for (const update of step.updates) {
      const key = this.keys.find((k) => k.kid === update.kid)!;
      Object.assign(key, update);
    }
    if (step.create) {
      this.keys.push({
        kid: `k${this.next++}`,
        signFrom: step.create.signFrom,
        unpublishAt: null,
      });
    }
  }

  withdraw(kid: string, now: Date): void {
    this.keys.find((k) => k.kid === kid)!.unpublishAt = now;
  }

  published(now: Date): string[] {
    return this.keys.filter((k) => isPublished(k, now)).map((k) => k.kid);
  }

  signer(now: Date): string | null {
    return currentSigner(this.keys, now)?.kid ?? null;
  }
}

describe('planSchedule', () => {
  it('creates a first key that signs at once when there is none', () => {
    const store = new FakeStore();
    store.run(T0);
    expect(store.keys).toEqual([
      { kid: 'k1', signFrom: T0, unpublishAt: null },
    ]);
    expect(store.signer(T0)).toBe('k1');
    expect(store.published(T0)).toEqual(['k1']);
  });

  it('does nothing while the signer is young', () => {
    const store = new FakeStore();
    store.run(T0);
    const before = structuredClone(store.keys);
    store.run(at(5 * DAY));
    expect(store.keys).toEqual(before);
  });

  it('publishes the next key 24 hours before it signs', () => {
    const store = new FakeStore();
    store.run(T0);
    store.run(at(6 * DAY)); // rotation due at day 7, publish-ahead window opens

    expect(store.keys[1]).toEqual({
      kid: 'k2',
      signFrom: at(7 * DAY),
      unpublishAt: null,
    });
    // published now, but k1 still signs
    expect(store.published(at(6 * DAY))).toEqual(['k1', 'k2']);
    expect(store.signer(at(6 * DAY))).toBe('k1');
    expect(store.signer(at(7 * DAY - 1))).toBe('k1');
  });

  it('switches signers at the planned time and retires the old key a day later', () => {
    const store = new FakeStore();
    store.run(T0);
    store.run(at(6 * DAY));

    expect(store.signer(at(7 * DAY))).toBe('k2');
    // the old key stays published for a day, so tokens it signed still verify
    expect(store.keys[0].unpublishAt).toEqual(at(8 * DAY));
    expect(store.published(at(8 * DAY - 1))).toEqual(['k1', 'k2']);
    expect(store.published(at(8 * DAY))).toEqual(['k2']);
  });

  it('does not create a second pending key while one is waiting', () => {
    const store = new FakeStore();
    store.run(T0);
    store.run(at(6 * DAY));
    store.run(at(6 * DAY + HOUR));
    expect(store.keys).toHaveLength(2);
  });

  it('keeps rotating week after week', () => {
    const store = new FakeStore();
    for (let hour = 0; hour <= 22 * 24; hour++) store.run(at(hour * HOUR));

    expect(store.keys.map((k) => k.signFrom)).toEqual([
      T0,
      at(7 * DAY),
      at(14 * DAY),
      at(21 * DAY),
    ]);
    expect(store.signer(at(22 * DAY))).toBe('k4');
    expect(store.published(at(22 * DAY))).toEqual(['k4']);
  });

  it('still publishes 24 hours ahead after the timer missed its window', () => {
    // MCID was down from day 5 to day 9: the switch cannot happen in the past.
    const store = new FakeStore();
    store.run(T0);
    store.run(at(9 * DAY));
    expect(store.keys[1].signFrom).toEqual(at(10 * DAY));
    expect(store.signer(at(9 * DAY))).toBe('k1');
    expect(store.keys[0].unpublishAt).toEqual(at(11 * DAY));
  });

  describe('after an emergency withdrawal', () => {
    it('creates a key that signs at once when the signer is withdrawn', () => {
      const store = new FakeStore();
      store.run(T0);
      store.withdraw('k1', at(2 * DAY));
      store.run(at(2 * DAY));

      expect(store.published(at(2 * DAY))).toEqual(['k2']);
      expect(store.signer(at(2 * DAY))).toBe('k2');
    });

    it('makes the pending key sign at once when there is one', () => {
      const store = new FakeStore();
      store.run(T0);
      store.run(at(6 * DAY));
      store.withdraw('k1', at(6 * DAY + HOUR));
      store.run(at(6 * DAY + HOUR));

      expect(store.keys).toHaveLength(2);
      expect(store.signer(at(6 * DAY + HOUR))).toBe('k2');
    });

    it('never lets a retired key sign again', () => {
      // k1 is retiring (still published), k2 signs; withdrawing k2 must not
      // hand signing back to k1.
      const store = new FakeStore();
      store.run(T0);
      store.run(at(6 * DAY));
      store.withdraw('k2', at(7 * DAY + HOUR));
      expect(store.signer(at(7 * DAY + HOUR))).toBeNull();

      store.run(at(7 * DAY + HOUR));
      expect(store.signer(at(7 * DAY + HOUR))).toBe('k3');
    });

    it('plans a fresh pending key when the pending one is withdrawn', () => {
      const store = new FakeStore();
      store.run(T0);
      store.run(at(6 * DAY));
      store.withdraw('k2', at(6 * DAY + HOUR));
      store.run(at(6 * DAY + HOUR));

      expect(store.signer(at(6 * DAY + HOUR))).toBe('k1');
      expect(store.keys[2]).toMatchObject({
        kid: 'k3',
        signFrom: at(7 * DAY + HOUR),
      });
    });
  });
});

describe('keyStatus', () => {
  it('names each stage of a key', () => {
    const store = new FakeStore();
    store.run(T0);
    store.run(at(6 * DAY));
    const [k1, k2] = store.keys;

    expect(keyStatus(k1, store.keys, at(6 * DAY))).toBe('signing');
    expect(keyStatus(k2, store.keys, at(6 * DAY))).toBe('pending');
    expect(keyStatus(k1, store.keys, at(7 * DAY))).toBe('retiring');
    expect(keyStatus(k1, store.keys, at(8 * DAY))).toBe('unpublished');
  });
});
