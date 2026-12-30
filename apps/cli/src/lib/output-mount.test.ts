import { describe, expect, it, vi } from 'vitest';
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeFileAtomically } from './output.js';

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    link: vi.fn(async (from: string, to: string) => {
      if (String(to).endsWith('no-hard-links.env')) {
        const error = new Error('EPERM: operation not permitted') as NodeJS.ErrnoException;
        error.code = 'EPERM';
        throw error;
      }
      return actual.link(from, to);
    }),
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

describe('writeFileAtomically where hard links are not supported', () => {
  it('creates the new file anyway, owner-only', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mcid-nolink-'));
    try {
      const target = join(dir, 'no-hard-links.env');

      await writeFileAtomically(target, 'NEW=value\n', { exists: false });

      expect(await readFile(target, 'utf8')).toBe('NEW=value\n');
      expect(await readdir(dir)).toEqual(['no-hard-links.env']);
      if (process.platform !== 'win32') {
        expect((await stat(target)).mode & 0o777).toBe(0o600);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('never overwrites a file that appeared meanwhile', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mcid-nolink-'));
    try {
      const target = join(dir, 'no-hard-links.env');
      await writeFile(target, 'THEIRS=value\n');

      await expect(writeFileAtomically(target, 'NEW=value\n', { exists: false })).rejects.toThrow(
        'appeared while saving',
      );

      expect(await readFile(target, 'utf8')).toBe('THEIRS=value\n');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
