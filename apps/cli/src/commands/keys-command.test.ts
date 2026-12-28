import { afterEach, describe, expect, it } from 'vitest';
import { cleanupCliTest, json, runCli } from '../test-support/cli-harness.js';

afterEach(cleanupCliTest);

const KEYS = [
  {
    kid: 'kid-old',
    alg: 'ES256',
    status: 'retiring',
    signFrom: '2026-12-01T00:00:00.000Z',
    unpublishAt: '2026-12-02T00:00:00.000Z',
    createdAt: '2026-11-30T00:00:00.000Z',
  },
  {
    kid: 'kid-now',
    alg: 'ES256',
    status: 'signing',
    signFrom: '2026-12-01T12:00:00.000Z',
    unpublishAt: null,
    createdAt: '2026-11-30T12:00:00.000Z',
  },
];

describe('keys list', () => {
  it('renders kid, stage, sign date and unpublish date as a table', async () => {
    const result = await runCli(['keys', 'list'], {
      routes: {
        'GET /admin/signing-keys': () => json(KEYS),
      },
    });

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('KID');
    expect(result.stdout).toContain('STAGE');
    expect(result.stdout).toContain('SIGN FROM');
    expect(result.stdout).toContain('UNPUBLISH AT');
    expect(result.stdout).toContain('kid-old');
    expect(result.stdout).toContain('retiring');
    expect(result.stdout).toContain('2026-12-01');
    expect(result.stdout).toContain('2026-12-02');
    expect(result.stdout).toContain('kid-now');
    expect(result.stdout).toContain('signing');
    expect(result.stdout).toContain('-');
  });

  it('prints raw JSON with --json', async () => {
    const result = await runCli(['keys', 'list', '--json'], {
      routes: {
        'GET /admin/signing-keys': () => json(KEYS),
      },
    });

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(KEYS);
  });

  it('prints only kids with -q', async () => {
    const result = await runCli(['keys', 'list', '-q'], {
      routes: {
        'GET /admin/signing-keys': () => json(KEYS),
      },
    });

    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim().split('\n')).toEqual(['kid-old', 'kid-now']);
  });
});

describe('keys withdraw', () => {
  it('refuses non-interactive withdraw without --yes', async () => {
    const result = await runCli(['keys', 'withdraw', 'kid-now'], {
      routes: {
        'POST /admin/signing-keys/:kid/withdraw': () =>
          json({ withdrawn: 'kid-now', signer: 'kid-next' }),
      },
    });

    expect(result.exitCode).toBe(64);
    expect(result.stderr).toContain('--yes');
    expect(result.requests).toHaveLength(0);
  });

  it('withdraws with --yes and prints the key that signs from now on', async () => {
    const result = await runCli(['keys', 'withdraw', 'kid-now', '--yes'], {
      routes: {
        'POST /admin/signing-keys/:kid/withdraw': () =>
          json({ withdrawn: 'kid-now', signer: 'kid-next' }),
      },
    });

    expect(result.exitCode).toBe(0);
    expect(result.requests).toEqual([
      expect.objectContaining({
        method: 'POST',
        path: '/admin/signing-keys/kid-now/withdraw',
      }),
    ]);
    expect(result.stdout).toContain('kid-now');
    expect(result.stdout).toContain('kid-next');
  });

  it('warns when the API reports no replacement signer', async () => {
    const result = await runCli(['keys', 'withdraw', 'kid-now', '--yes'], {
      routes: {
        'POST /admin/signing-keys/:kid/withdraw': () =>
          json({ withdrawn: 'kid-now', signer: null }),
      },
    });

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('SIGNING_MASTER_KEY');
  });

  it('prints raw JSON with --json', async () => {
    const result = await runCli(['keys', 'withdraw', 'kid-now', '--yes', '--json'], {
      routes: {
        'POST /admin/signing-keys/:kid/withdraw': () =>
          json({ withdrawn: 'kid-now', signer: 'kid-next' }),
      },
    });

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ withdrawn: 'kid-now', signer: 'kid-next' });
  });

  it('points at keys list when the key does not exist', async () => {
    const result = await runCli(['keys', 'withdraw', 'kid-gone', '--yes'], {
      routes: {
        'POST /admin/signing-keys/:kid/withdraw': () => json({ message: 'Unknown key' }, 404),
      },
    });

    expect(result.exitCode).toBe(4);
    expect(result.stderr).toContain('Not found: signing key "kid-gone"');
    expect(result.stderr).toContain('mcid-cli keys list');
  });
});
