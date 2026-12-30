import { describe, expect, it, vi } from 'vitest';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeFileAtomically } from './output.js';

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

describe('writeFileAtomically on a mount point', () => {
  it.skipIf(process.platform === 'win32')(
    'falls back to an in-place write when rename reports EBUSY',
    async () => {
      const dir = await mkdtemp(join(tmpdir(), 'mcid-mount-'));
      try {
        const target = join(dir, '.env');
        await writeFile(target, 'OLD=value\n', { mode: 0o600 });

        await writeFileAtomically(target, 'NEW=value\n', { exists: true });

        expect(await readFile(target, 'utf8')).toBe('NEW=value\n');
        expect(await readdir(dir)).toEqual(['.env']);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );
});
