import { NotFoundException } from '@nestjs/common';
import { createPublicKey, randomBytes, verify } from 'crypto';
import type { SigningKeyRow } from '../../database/entities';
import type { KeysRepository, SigningKeyWriter } from './keys.repository';
import { KeysService } from './keys.service';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const T0 = new Date('2026-12-01T00:00:00Z');
const at = (ms: number) => new Date(T0.getTime() + ms);

/** The repository's interface, kept in memory. */
class MemoryKeys implements Pick<
  KeysRepository,
  'findAll' | 'withScheduleLock'
> {
  rows: SigningKeyRow[] = [];

  findAll() {
    return Promise.resolve(
      [...this.rows].sort(
        (a, b) => a.signFrom.getTime() - b.signFrom.getTime(),
      ),
    );
  }

  async withScheduleLock<T>(work: (w: SigningKeyWriter) => Promise<T>) {
    return work({
      findAll: () => this.findAll(),
      insert: (row) => {
        this.rows.push({ ...row, createdAt: new Date() });
        return Promise.resolve();
      },
      update: (kid, patch) => {
        Object.assign(
          this.rows.find((r) => r.kid === kid)!,
          patch,
        );
        return Promise.resolve();
      },
    });
  }
}

const masterKey = randomBytes(32).toString('base64');

function build(env: Record<string, unknown> = {}) {
  const repo = new MemoryKeys();
  const audit = { logAction: jest.fn() };
  const values: Record<string, unknown> = {
    'app.signingMasterKey': masterKey,
    'app.signingKeyRotateDays': 7,
    'app.signingKeyPublishAheadHours': 24,
    'app.signingKeyKeepAfterHours': 24,
    ...env,
  };
  const config = {
    get: (name: string, fallback?: unknown) => values[name] ?? fallback,
  };
  const service = new KeysService(
    repo as unknown as KeysRepository,
    config as never,
    audit as never,
  );
  return { service, repo, audit };
}

const actor = { memberId: 'root-1', ipAddress: '127.0.0.1', userAgent: 'jest' };

describe('KeysService', () => {
  describe('without SIGNING_MASTER_KEY', () => {
    it('creates no key and has no signer', async () => {
      const { service, repo } = build({ 'app.signingMasterKey': '' });
      expect(service.enabled).toBe(false);
      await expect(service.runSchedule(T0)).resolves.toEqual({ created: null });
      expect(repo.rows).toHaveLength(0);
      await expect(service.getSigner(T0)).resolves.toBeNull();
    });
  });

  describe('runSchedule', () => {
    it('creates a first key, sealed, that the JWKS publishes', async () => {
      const { service, repo } = build();
      const { created } = await service.runSchedule(T0);

      expect(repo.rows).toHaveLength(1);
      const [row] = repo.rows;
      expect(row.kid).toBe(created);
      expect(row.alg).toBe('ES256');
      expect(row.signFrom).toEqual(T0);
      expect(row.unpublishAt).toBeNull();
      expect(row.sealedPrivate.startsWith('v1.')).toBe(true);
      expect(row.masterKeyId).toMatch(/^[0-9a-f]{16}$/);

      const { keys } = await service.jwks(T0);
      expect(keys).toEqual([row.publicJwk]);
      expect(keys[0]).not.toHaveProperty('d');
    });

    it('reads the rotation policy from the configuration', async () => {
      const { service, repo } = build({
        'app.signingKeyRotateDays': 3,
        'app.signingKeyPublishAheadHours': 12,
        'app.signingKeyKeepAfterHours': 6,
      });
      await service.runSchedule(T0);
      await service.runSchedule(at(2 * DAY + 12 * HOUR));

      expect(repo.rows.map((r) => r.signFrom)).toEqual([T0, at(3 * DAY)]);
      expect(repo.rows[0].unpublishAt).toEqual(at(3 * DAY + 6 * HOUR));
    });

    it('publishes the next key a day ahead and switches signers on time', async () => {
      const { service } = build();
      const first = (await service.runSchedule(T0)).created!;
      const second = (await service.runSchedule(at(6 * DAY))).created!;

      const kids = async (now: Date) =>
        (await service.jwks(now)).keys.map((k) => k.kid);
      expect(await kids(at(6 * DAY))).toEqual([first, second]);
      expect((await service.getSigner(at(6 * DAY)))!.kid).toBe(first);
      expect((await service.getSigner(at(7 * DAY)))!.kid).toBe(second);
      expect(await kids(at(8 * DAY))).toEqual([second]);
    });
  });

  describe('getSigner', () => {
    it('signs with the current key, verifiable with the published key', async () => {
      const { service } = build();
      await service.runSchedule(T0);
      const signer = (await service.getSigner(T0))!;
      const data = Buffer.from('header.payload');
      const signature = signer.sign(data);

      const [jwk] = (await service.jwks(T0)).keys;
      expect(signer).toMatchObject({ kid: jwk.kid, alg: 'ES256' });
      const publicKey = createPublicKey({ key: { ...jwk }, format: 'jwk' });
      expect(
        verify(
          'sha256',
          data,
          { key: publicKey, dsaEncoding: 'ieee-p1363' },
          signature,
        ),
      ).toBe(true);
    });

    it('refuses a key sealed under another master key', async () => {
      const first = build();
      await first.service.runSchedule(T0);

      const other = build({
        'app.signingMasterKey': randomBytes(32).toString('base64'),
      });
      other.repo.rows = first.repo.rows;
      await expect(other.service.getSigner(T0)).rejects.toThrow(
        /another master key/,
      );
    });

    it('has no signer before the first run', async () => {
      const { service } = build();
      await expect(service.getSigner(T0)).resolves.toBeNull();
    });
  });

  describe('withdraw', () => {
    it('removes the signer from the JWKS at once and a new key signs', async () => {
      const { service, audit } = build();
      const leaked = (await service.runSchedule(T0)).created!;

      const result = await service.withdraw(leaked, actor, at(2 * DAY));

      const { keys } = await service.jwks(at(2 * DAY));
      expect(keys.map((k) => k.kid)).not.toContain(leaked);
      const signer = (await service.getSigner(at(2 * DAY)))!;
      expect(signer.kid).not.toBe(leaked);
      expect(keys.map((k) => k.kid)).toEqual([signer.kid]);
      expect(result).toEqual({ withdrawn: leaked, signer: signer.kid });

      expect(audit.logAction).toHaveBeenCalledWith(
        expect.objectContaining({
          actorId: 'root-1',
          actionType: 'access',
          action: 'signing_key_withdrawn',
          entityType: 'signing_key',
          entityId: leaked,
          details: { signer: signer.kid },
          ipAddress: '127.0.0.1',
          userAgent: 'jest',
          severity: 'warning',
        }),
      );
    });

    it('answers 404 for an unknown key', async () => {
      const { service } = build();
      await service.runSchedule(T0);
      await expect(service.withdraw('nope', actor, T0)).rejects.toThrow(
        NotFoundException,
      );
    });

    it('answers 404 for a key no longer published', async () => {
      const { service } = build();
      const kid = (await service.runSchedule(T0)).created!;
      await service.withdraw(kid, actor, at(DAY));
      await expect(service.withdraw(kid, actor, at(DAY))).rejects.toThrow(
        NotFoundException,
      );
    });

    it('still withdraws without a master key, leaving no signer', async () => {
      const enabled = build();
      const kid = (await enabled.service.runSchedule(T0)).created!;
      const disabled = build({ 'app.signingMasterKey': '' });
      disabled.repo.rows = enabled.repo.rows;

      await expect(
        disabled.service.withdraw(kid, actor, at(DAY)),
      ).resolves.toEqual({ withdrawn: kid, signer: null });
      expect((await disabled.service.jwks(at(DAY))).keys).toEqual([]);
    });
  });

  describe('list', () => {
    it('describes every key with its stage, never its private half', async () => {
      const { service } = build();
      const first = (await service.runSchedule(T0)).created!;
      const second = (await service.runSchedule(at(6 * DAY))).created!;

      const list = await service.list(at(6 * DAY));
      expect(list).toEqual([
        {
          kid: first,
          alg: 'ES256',
          status: 'signing',
          signFrom: T0.toISOString(),
          unpublishAt: at(8 * DAY).toISOString(),
          createdAt: expect.any(String),
        },
        {
          kid: second,
          alg: 'ES256',
          status: 'pending',
          signFrom: at(7 * DAY).toISOString(),
          unpublishAt: null,
          createdAt: expect.any(String),
        },
      ]);
      expect(JSON.stringify(list)).not.toContain('v1.');
    });
  });

  describe('the timer', () => {
    afterEach(() => jest.useRealTimers());

    it('runs soon after start, then every 15 minutes, until stopped', async () => {
      jest.useFakeTimers();
      const { service } = build();
      const run = jest
        .spyOn(service, 'runSchedule')
        .mockResolvedValue({ created: null });

      service.startSchedule();
      service.startSchedule(); // a second start does not add a second timer
      expect(run).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(1000);
      expect(run).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(15 * 60 * 1000);
      expect(run).toHaveBeenCalledTimes(2);

      service.stopSchedule();
      await jest.advanceTimersByTimeAsync(60 * 60 * 1000);
      expect(run).toHaveBeenCalledTimes(2);
    });

    it('logs a failed run instead of crashing', async () => {
      jest.useFakeTimers();
      const { service } = build();
      jest
        .spyOn(service, 'runSchedule')
        .mockRejectedValue(new Error('database down'));
      service.startSchedule();
      await expect(jest.advanceTimersByTimeAsync(1000)).resolves.not.toThrow();
      service.stopSchedule();
    });
  });
});
