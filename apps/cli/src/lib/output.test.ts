import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  chmodHint,
  formatAge,
  formatDate,
  isFileDescriptorPath,
  printJson,
  toCsv,
  writeExportFile,
} from './output.js';
import { expectOwnerOnlyMode } from '../test-support/fs.js';

describe('output formatters', () => {
  it('formats relative ages cleanly', () => {
    expect(formatAge(null)).toBe('never');
    expect(formatAge(undefined)).toBe('never');

    const now = Date.now();
    expect(formatAge(new Date(now - 10_000).toISOString())).toBe('10s ago');
    expect(formatAge(new Date(now - 5 * 60_000).toISOString())).toBe('5m ago');
    expect(formatAge(new Date(now - 3 * 3600_000).toISOString())).toBe('3h ago');
    expect(formatAge(new Date(now - 2 * 86400_000).toISOString())).toBe('2d ago');
  });

  it('formats dates in ISO yyyy-mm-dd format', () => {
    expect(formatDate(null)).toBe('-');
    expect(formatDate('2026-10-23T12:00:00Z')).toBe('2026-10-23');
  });

  it('converts objects array to CSV format properly', () => {
    const data = [
      { id: '1', name: 'Alpha', note: 'simple' },
      { id: '2', name: 'Beta, with comma', note: 'quoted "quote"' },
    ];
    const csv = toCsv(data);
    expect(csv).toContain('id,name,note');
    expect(csv).toContain('1,Alpha,simple');
    expect(csv).toContain('2,"Beta, with comma","quoted ""quote"""');
  });
});

describe('chmodHint', () => {
  it('quotes paths a shell would split', () => {
    expect(chmodHint('/tmp/.env')).toBe('hint: run chmod 600 /tmp/.env');
    expect(chmodHint('/mnt/New Volume/.env')).toBe("hint: run chmod 600 '/mnt/New Volume/.env'");
  });
});

describe('writeExportFile', () => {
  it('refuses to overwrite an existing report without --force', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mcid-export-'));
    try {
      const target = join(dir, 'report.csv');
      await writeFile(target, 'old', 'utf8');

      await expect(writeExportFile(target, 'new')).rejects.toMatchObject({
        message: expect.stringContaining('--force'),
      });
      expect(await readFile(target, 'utf8')).toBe('old');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')(
    'does not follow a dangling symlink without --force',
    async () => {
      const dir = await mkdtemp(join(tmpdir(), 'mcid-export-link-'));
      try {
        const target = join(dir, 'report.csv');
        const missing = join(dir, 'missing');
        await symlink(missing, target);
        await expect(writeExportFile(target, 'private report')).rejects.toMatchObject({
          message: expect.stringContaining('--force'),
        });
        await expect(readFile(missing, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'follows a symlink to a private regular file and replaces its target',
    async () => {
      const dir = await mkdtemp(join(tmpdir(), 'mcid-export-link-'));
      try {
        const target = join(dir, 'report.csv');
        const alias = join(dir, 'alias');
        await writeFile(target, 'old', { mode: 0o600 });
        await symlink(target, alias);
        await writeExportFile(alias, 'secret', true);
        expect(await readFile(target, 'utf8')).toBe('secret');
        expect((await lstat(alias)).isSymbolicLink()).toBe(true);
        await expectOwnerOnlyMode(target);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );

  describe.skipIf(process.platform === 'win32')('a destination that is not mode 0600', () => {
    const readable = async () => {
      const dir = await mkdtemp(join(tmpdir(), 'mcid-export-mode-'));
      const target = join(dir, 'report.csv');
      await writeFile(target, 'old', { mode: 0o600 });
      await chmod(target, 0o644);
      return { dir, target };
    };

    it('is refused without --force, which says it will set the mode', async () => {
      const { dir, target } = await readable();
      try {
        await expect(writeExportFile(target, 'secret')).rejects.toThrow(
          'pass --force to overwrite it and set its mode to 0600',
        );
        expect(await readFile(target, 'utf8')).toBe('old');
        expect((await stat(target)).mode & 0o777).toBe(0o644);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it('is replaced with --force, set to 0600 and reported', async () => {
      const { dir, target } = await readable();
      const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      try {
        await writeExportFile(target, 'secret', true);
        expect(await readFile(target, 'utf8')).toBe('secret');
        await expectOwnerOnlyMode(target);
        expect(stderr).toHaveBeenCalledWith(`Changed the mode of ${target} from 0644 to 0600\n`);
      } finally {
        stderr.mockRestore();
        await rm(dir, { recursive: true, force: true });
      }
    });

    it('is set to 0600 too when it has to be rewritten in place', async () => {
      const { dir, target } = await readable();
      const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      await chmod(dir, 0o555);
      try {
        await writeExportFile(target, 'secret', true);
        expect(await readFile(target, 'utf8')).toBe('secret');
        await expectOwnerOnlyMode(target);
      } finally {
        stderr.mockRestore();
        await chmod(dir, 0o755);
        await rm(dir, { recursive: true, force: true });
      }
    });

    it('is left alone when it belongs to another user', async () => {
      const { dir, target } = await readable();
      const uid = vi.spyOn(process, 'getuid').mockReturnValue((await stat(target)).uid + 1);
      try {
        await expect(writeExportFile(target, 'secret', true)).rejects.toThrow(
          'belongs to another user',
        );
        expect(await readFile(target, 'utf8')).toBe('old');
      } finally {
        uid.mockRestore();
        await rm(dir, { recursive: true, force: true });
      }
    });
  });

  it.skipIf(process.platform === 'win32')(
    'writes directly to a non-regular destination with --force so exports can pipe',
    async () => {
      const dir = await mkdtemp(join(tmpdir(), 'mcid-export-pipe-'));
      try {
        await expect(writeExportFile('/dev/null', 'secret', true)).resolves.toBeUndefined();
        const alias = join(dir, 'stdout');
        await symlink('/dev/null', alias);
        await expect(writeExportFile(alias, 'secret', true)).resolves.toBeUndefined();
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'rewrites the report in place when its folder cannot be written',
    async () => {
      const dir = await mkdtemp(join(tmpdir(), 'mcid-export-writefail-'));
      try {
        const target = join(dir, 'report.csv');
        await writeFile(target, 'old', { mode: 0o600 });
        await chmod(dir, 0o555);
        try {
          await writeExportFile(target, 'new', true);
        } finally {
          await chmod(dir, 0o755);
        }
        expect(await readFile(target, 'utf8')).toBe('new');
      } finally {
        await chmod(dir, 0o755).catch(() => undefined);
        await rm(dir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'leaves the existing report intact when the replacement cannot be created',
    async () => {
      const dir = await mkdtemp(join(tmpdir(), 'mcid-export-longname-'));
      try {
        // The temporary file's name would pass the 255 byte limit.
        const target = join(dir, 'r'.repeat(240));
        await writeFile(target, 'old', { mode: 0o600 });
        await expect(writeExportFile(target, 'new', true)).rejects.toThrow('ENAMETOOLONG');
        expect(await readFile(target, 'utf8')).toBe('old');
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'detects chained symlinks to /dev/stdout as file descriptors',
    async () => {
      const dir = await mkdtemp(join(tmpdir(), 'mcid-export-chain-fd-'));
      try {
        const first = join(dir, 'first');
        const second = join(dir, 'second');
        await symlink('/dev/stdout', first);
        await symlink('first', second);
        await expect(isFileDescriptorPath(second)).resolves.toBe(true);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );

  it('refuses to overwrite a directory even when --force is passed', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mcid-export-dir-'));
    try {
      const target = join(dir, 'subdir');
      await mkdir(target);
      await expect(writeExportFile(target, 'new', true)).rejects.toMatchObject({
        message: expect.stringContaining('is a directory'),
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('overwrites an existing report when --force is passed', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mcid-export-'));
    try {
      const target = join(dir, 'report.csv');
      await writeFile(target, 'old', { mode: 0o600 });

      await writeExportFile(target, 'new', true);
      expect(await readFile(target, 'utf8')).toBe('new');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('JSON secret redaction', () => {
  it('keeps public key fields while redacting credential-shaped names', () => {
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      printJson({
        levels: [{ key: 'read', description: 'Read access' }],
        nested: {
          apiKey: 'tiny',
          refresh_token: 'other',
          password: 'pw',
          secretCount: 2,
        },
      });
      expect(JSON.parse(String(output.mock.calls[0]?.[0]))).toEqual({
        levels: [{ key: 'read', description: 'Read access' }],
        nested: {
          apiKey: '[REDACTED]',
          refresh_token: '[REDACTED]',
          password: '[REDACTED]',
          secretCount: 2,
        },
      });
    } finally {
      output.mockRestore();
    }
  });

  it('redacts scalar credential values without flattening metadata objects', () => {
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      printJson({
        apiKey: 'tiny',
        nested: { accessToken: 'long-sensitive-token', secret: 'abc' },
        discord: {
          token: { isSet: true, editable: false },
          clientSecret: { isSet: false, editable: false },
        },
        security: {
          webhookEncryptionKey: { isSet: true, editable: false },
        },
      });
      const parsed = JSON.parse(String(output.mock.calls[0]?.[0]));
      expect(parsed).toEqual({
        apiKey: '[REDACTED]',
        nested: { accessToken: '[REDACTED]', secret: '[REDACTED]' },
        discord: {
          token: { isSet: true, editable: false },
          clientSecret: { isSet: false, editable: false },
        },
        security: {
          webhookEncryptionKey: { isSet: true, editable: false },
        },
      });
    } finally {
      output.mockRestore();
    }
  });
});
