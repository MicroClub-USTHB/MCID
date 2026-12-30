import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cleanupCliTest, json, runCli } from '../test-support/cli-harness.js';
import { baseRoutes, projectRecord } from '../test-support/fixtures.js';
import { expectOwnerOnlyMode } from '../test-support/fs.js';

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    rename: vi.fn(async (from: string, to: string) => {
      if (String(to).endsWith('.env')) {
        const error = new Error('EBUSY: resource busy or locked') as NodeJS.ErrnoException;
        error.code = 'EBUSY';
        throw error;
      }
      return actual.rename(from, to);
    }),
  };
});

afterEach(cleanupCliTest);

describe('project create --env-out mounted file', () => {
  it.skipIf(process.platform === 'win32')(
    'saves the key into a bind-mounted .env when rename cannot replace the mount point',
    async () => {
      const tmp = await mkdtemp(join(tmpdir(), 'mcid-mount-project-'));
      try {
        const target = join(tmp, '.env');
        await writeFile(target, 'OTHER=value\nMCID_API_KEY=old\n', { mode: 0o600 });

        const result = await runCli(
          ['project', 'create', '--name', 'Portal', '--env-out', target, '--force'],
          {
            routes: baseRoutes({
              'POST /admin/projects': () =>
                json({ apiKey: 'mcid_live_onceonlykey123', project: projectRecord }, 201),
            }),
          },
        );

        expect(result.exitCode).toBe(0);
        expect(await readFile(target, 'utf8')).toBe(
          'OTHER=value\nMCID_API_KEY=mcid_live_onceonlykey123\n',
        );
        await expectOwnerOnlyMode(target);
      } finally {
        await rm(tmp, { recursive: true, force: true });
      }
    },
  );
});
