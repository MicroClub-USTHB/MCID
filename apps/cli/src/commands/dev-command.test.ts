import { spawn } from 'node:child_process';
import { chmod, lstat, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanupCliTest, json, runCli } from '../test-support/cli-harness.js';
import { baseRoutes } from '../test-support/fixtures.js';
import { expectOwnerOnlyMode } from '../test-support/fs.js';

afterEach(cleanupCliTest);

describe('dev token refresh', () => {
  const refreshResponse = {
    token: 'new-access-token-abcdefghijklmnop',
    expiresAt: '2026-11-24T00:00:00.000Z',
    refreshToken: 'new-refresh-token-qrstuvwxyz1234',
    member: { id: '333333333333333333', username: 'john_doe' },
    roles: [],
  };

  const routes = baseRoutes({
    'POST /auth/token/refresh': () => json(refreshResponse),
  });

  it.each([['token', 'refresh'], ['token-refresh']])(
    'requires --reveal before refreshing via %s',
    async (...command) => {
      const result = await runCli(
        ['dev', ...command, 'old-refresh-token', '--token', 'old-access', '--json'],
        { routes },
      );
      expect(result.exitCode).toBe(64);
      expect(result.stderr).toContain('--reveal');
      expect(result.requests.some((r) => r.path === '/auth/token/refresh')).toBe(false);
      expect(result.stdout).not.toContain('new-access-token');
    },
  );

  it('outputs the rotated token pair as JSON only after explicit consent', async () => {
    const result = await runCli(
      [
        'dev',
        'token',
        'refresh',
        'old-refresh-token',
        '--token',
        'old-access',
        '--json',
        '--reveal',
      ],
      { routes },
    );
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(refreshResponse);
  });

  it('prints the new token pair unmasked (the old pair is already dead)', async () => {
    const result = await runCli(
      ['dev', 'token', 'refresh', 'old-refresh-token', '--token', 'old-access', '--reveal'],
      { routes },
    );

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('new-access-token-abcdefghijklmnop');
    expect(result.stdout).toContain('new-refresh-token-qrstuvwxyz1234');
    expect(result.stdout).not.toContain('[REDACTED]');
  });

  it('runs as the nested two-token form: dev token refresh', async () => {
    const result = await runCli(
      ['dev', 'token', 'refresh', 'old-refresh-token', '--token', 'old-access', '--reveal'],
      { routes },
    );

    expect(result.requests.some((r) => r.path === '/auth/token/refresh')).toBe(true);
  });
});

describe('dev token validate (nested grammar)', () => {
  it('runs as the nested two-token form: dev token validate', async () => {
    const result = await runCli(
      ['dev', 'token', 'validate', 'some-session-token', '--api-key', 'mcid_live_key'],
      {
        routes: baseRoutes({
          'POST /auth/validate': () => json({ valid: true, member: { username: 'john_doe' } }),
        }),
      },
    );

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('valid');
    expect(result.requests.some((r) => r.path === '/auth/validate')).toBe(true);
  });
});

describe('dev env --file', () => {
  it('writes the .env file with mode 0600', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'mcid-env-'));
    const target = join(tmp, '.env');

    const result = await runCli(
      ['dev', 'env', '--file', target, '--api-key', 'mcid_live_supersecret'],
      { routes: baseRoutes() },
    );

    expect(result.exitCode).toBe(0);
    await expectOwnerOnlyMode(target);
    expect(result.requests).toHaveLength(0);
  });

  it('updates only the MCID variables of an existing .env', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'mcid-env-merge-'));
    const target = join(tmp, '.env');
    await writeFile(
      target,
      'DATABASE_URL=postgres://db\n\nexport MCID_API_KEY=old\nMCID_REDIRECT_URI=https://app.example/cb\n',
      { mode: 0o600 },
    );

    const result = await runCli(
      ['dev', 'env', '--file', target, '--api-key', 'mcid_live_supersecret'],
      { routes: baseRoutes() },
    );

    expect(result.exitCode).toBe(0);
    const content = await readFile(target, 'utf8');
    expect(content).toContain('DATABASE_URL=postgres://db\n\n');
    expect(content).toContain('export MCID_API_KEY=mcid_live_supersecret\n');
    expect(content).toContain('MCID_REDIRECT_URI=https://app.example/cb\n');
    expect(content).toMatch(/^MCID_API_URL=.+\/api$/m);
    expect(content).not.toContain('MCID_API_KEY=old');
    expect(content).not.toContain('localhost:3000/callback');
  });

  it.skipIf(process.platform === 'win32')(
    'refuses an existing non-private .env without wiping it',
    async () => {
      const tmp = await mkdtemp(join(tmpdir(), 'mcid-env-mode-'));
      const target = join(tmp, '.env');
      await writeFile(target, 'OLD=value\n', { mode: 0o600 });
      await chmod(target, 0o644);

      const result = await runCli(
        ['dev', 'env', '--file', target, '--api-key', 'mcid_live_supersecret'],
        { routes: baseRoutes() },
      );

      expect(result.exitCode).not.toBe(0);
      expect(result.stderr).toContain(`hint: run chmod 600 ${target}`);
      expect(await readFile(target, 'utf8')).toBe('OLD=value\n');
    },
  );

  it.skipIf(process.platform === 'win32')(
    'updates a non-private .env with --force and sets it to 0600',
    async () => {
      const tmp = await mkdtemp(join(tmpdir(), 'mcid-env-force-'));
      const target = join(tmp, '.env');
      await writeFile(target, 'OLD=value\n', { mode: 0o600 });
      await chmod(target, 0o644);

      const result = await runCli(
        ['dev', 'env', '--file', target, '--force', '--api-key', 'mcid_live_supersecret'],
        { routes: baseRoutes() },
      );

      expect(result.exitCode).toBe(0);
      const content = await readFile(target, 'utf8');
      expect(content).toContain('OLD=value\n');
      expect(content).toContain('MCID_API_KEY=mcid_live_supersecret\n');
      expect(result.stderr).toContain(`from 0644 to 0600`);
      await expectOwnerOnlyMode(target);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'saves an existing .env in a folder that cannot be written',
    async () => {
      const tmp = await mkdtemp(join(tmpdir(), 'mcid-env-fail-'));
      const target = join(tmp, '.env');
      await writeFile(target, 'OLD=value\n', { mode: 0o600 });
      await chmod(tmp, 0o555);
      try {
        const result = await runCli(
          ['dev', 'env', '--file', target, '--api-key', 'mcid_live_supersecret'],
          { routes: baseRoutes() },
        );
        expect(result.exitCode).toBe(0);
        const content = await readFile(target, 'utf8');
        expect(content).toContain('OLD=value\n');
        expect(content).toContain('MCID_API_KEY=mcid_live_supersecret\n');
      } finally {
        await chmod(tmp, 0o755);
        await rm(tmp, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'writes only the env block when --file is /dev/stdout',
    async () => {
      const tmp = await mkdtemp(join(tmpdir(), 'mcid-env-pipe-'));
      const child = spawn(
        process.execPath,
        [
          '--import',
          'tsx',
          join(import.meta.dirname, '../index.ts'),
          'dev',
          'env',
          '--file',
          '/dev/stdout',
          '--api-key',
          'mcid_live_pipekey',
        ],
        {
          env: {
            ...process.env,
            MCID_API_URL: 'http://localhost:3000',
            MCID_CLI_CONFIG_PATH: join(tmp, 'config.json'),
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
      child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
      const code = await new Promise<number | null>((resolve) => child.on('close', resolve));
      await rm(tmp, { recursive: true, force: true });

      expect(code).toBe(0);
      expect(stderr).toBe('');
      expect(stdout).toBe(
        'MCID_API_URL=http://localhost:3000/api\nMCID_API_KEY=mcid_live_pipekey\nMCID_REDIRECT_URI=http://localhost:3000/callback\n',
      );
    },
    20_000,
  );

  it.skipIf(process.platform === 'win32')(
    'writes through a symlinked .env and keeps the symlink',
    async () => {
      const tmp = await mkdtemp(join(tmpdir(), 'mcid-env-link-'));
      const target = join(tmp, 'real.env');
      const link = join(tmp, '.env');
      await writeFile(target, 'OLD=value\n', { mode: 0o600 });
      await symlink(target, link);

      const result = await runCli(
        ['dev', 'env', '--file', link, '--api-key', 'mcid_live_supersecret'],
        { routes: baseRoutes() },
      );

      expect(result.exitCode).toBe(0);
      expect((await lstat(link)).isSymbolicLink()).toBe(true);
      expect(await readFile(target, 'utf8')).toContain('MCID_API_KEY=mcid_live_supersecret');
    },
  );
});
