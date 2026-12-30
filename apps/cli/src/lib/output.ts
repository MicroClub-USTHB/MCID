/* eslint-disable no-control-regex */
import { randomBytes } from 'node:crypto';
import { constants, writeSync } from 'node:fs';
import {
  chmod,
  link,
  lstat,
  open,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { CliError, ExitCode } from '../errors.js';
import { colors } from './tui.js';

/** The remedy for a POSIX mode refusal, e.g. an existing `0644` `.env`. */
export function chmodHint(path: string): string {
  // Quote paths a shell would split or expand, so the hint stays copy-pasteable.
  const shown = /^[^\s'"$`\\&|;*?~<>()[\]{}!]+$/.test(path)
    ? path
    : `'${path.replace(/'/g, `'\\''`)}'`;
  return `hint: run chmod 600 ${shown}`;
}

/** True when a POSIX file's mode is not the owner-only 0600. Never true on Windows. */
export function isNotPrivate(mode: number): boolean {
  return process.platform !== 'win32' && (mode & 0o777) !== 0o600;
}

/** Only a file's owner or root can change its mode, so check before writing anything. */
export function assertCanSetMode(path: string, ownerUid: number): void {
  const uid = process.getuid?.();
  if (uid !== undefined && uid !== 0 && uid !== ownerUid) {
    throw new CliError(
      `"${path}" belongs to another user, so its mode cannot be set to 0600`,
      ExitCode.Rejected,
    );
  }
}

/** Says on stderr that a replaced file's mode is now 0600, when it was something else. */
export async function reportModeChange(path: string, previousMode: number): Promise<void> {
  if (!isNotPrivate(previousMode) || isNotPrivate((await stat(path)).mode)) return;
  const previous = (previousMode & 0o777).toString(8).padStart(4, '0');
  process.stderr.write(`Changed the mode of ${path} from ${previous} to 0600\n`);
}

async function writeAll(
  handle: Awaited<ReturnType<typeof open>>,
  bytes: Buffer,
  path: string,
): Promise<void> {
  for (let offset = 0; offset < bytes.length;) {
    const result = await handle.write(bytes, offset, bytes.length - offset, offset);
    if (result.bytesWritten === 0) throw new Error(`Could not write "${path}"`);
    offset += result.bytesWritten;
  }
  await handle.sync();
}

/**
 * Rewrites `path` in place. Used when the destination is a mount point (e.g.
 * a Docker bind-mounted `.env`) where atomic rename fails with EBUSY. The
 * previous content is restored if the write fails partway.
 */
async function replaceInPlace(path: string, bytes: Buffer): Promise<void> {
  let previous: Buffer | undefined;
  try {
    previous = await readFile(path);
  } catch {
    previous = undefined;
  }
  const flags = constants.O_WRONLY | constants.O_TRUNC | (constants.O_NOFOLLOW ?? 0);
  // The new content must never sit in a file others can read, so the mode is
  // set before the file is opened for truncation.
  if (isNotPrivate((await stat(path)).mode)) await chmod(path, 0o600);
  try {
    const handle = await open(path, flags);
    try {
      await writeAll(handle, bytes, path);
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (previous !== undefined) {
      try {
        const handle = await open(path, flags);
        try {
          await writeAll(handle, previous, path);
        } finally {
          await handle.close();
        }
      } catch {
        // Best effort: report the original write error.
      }
    }
    throw error;
  }
}

function appearedWhileSaving(path: string): CliError {
  return new CliError(
    `"${path}" appeared while saving; refusing to overwrite it`,
    ExitCode.Rejected,
  );
}

/** Creates a private file that must not exist yet, and removes it if the write fails. */
async function createExclusively(path: string, bytes: Buffer): Promise<void> {
  let handle;
  try {
    handle = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw appearedWhileSaving(path);
    throw error;
  }
  try {
    if (process.platform !== 'win32') await handle.chmod(0o600);
    await writeAll(handle, bytes, path);
  } catch (error) {
    await rm(path, { force: true }).catch(() => undefined);
    throw error;
  } finally {
    await handle.close();
  }
}

/**
 * Writes `content` to a private (0600) temp file in the destination's own
 * directory, syncs it, then installs it: `rename` over an existing file (or
 * an in-place rewrite when `rename` hits a mount point), or a no-clobber
 * `link` when the destination must not exist yet. A failure before
 * installation leaves the previous destination untouched; the temp file is
 * removed on every failure path.
 *
 * `verify`, when given, runs after the temp file is complete and just
 * before installation, so callers can recheck that the destination is
 * still the file they validated.
 */
export async function writeFileAtomically(
  path: string,
  content: string,
  options: { exists: boolean; verify?: () => Promise<void> },
): Promise<void> {
  const dir = dirname(path);
  const tmp = join(dir, `.${basename(path)}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`);
  const bytes = Buffer.from(content, 'utf8');
  try {
    let handle;
    try {
      handle = await open(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    } catch (error) {
      // A folder that cannot be written, or a `.env` mounted into a read-only
      // container, still allows rewriting the file itself.
      const code = (error as NodeJS.ErrnoException).code ?? '';
      if (!options.exists || !['EACCES', 'EPERM', 'EROFS'].includes(code)) throw error;
      await options.verify?.();
      await replaceInPlace(path, bytes);
      return;
    }
    try {
      if (process.platform !== 'win32') await handle.chmod(0o600);
      await writeAll(handle, bytes, path);
    } finally {
      await handle.close();
    }
    await options.verify?.();
    if (options.exists) {
      try {
        await rename(tmp, path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EBUSY') {
          await replaceInPlace(path, bytes);
        } else {
          throw error;
        }
      }
    } else {
      try {
        // link() is atomic and fails rather than clobbering a destination
        // that appeared while the temp file was being written.
        await link(tmp, path);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code ?? '';
        if (code === 'EEXIST') throw appearedWhileSaving(path);
        // FAT drives and some network shares have no hard links.
        if (!['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS'].includes(code)) throw error;
        await createExclusively(path, bytes);
      }
    }
  } finally {
    await rm(tmp, { force: true }).catch(() => undefined);
  }
}

function directFileDescriptorNumber(path: string): number | undefined {
  if (path === '/dev/stdout') return 1;
  if (path === '/dev/stderr') return 2;
  const match = /^\/(?:dev\/fd|proc\/self\/fd)\/(\d+)$/.exec(path);
  return match?.[1] !== undefined ? Number(match[1]) : undefined;
}

async function fileDescriptorNumber(path: string): Promise<number | undefined> {
  let current = path;
  // Follow chained symlinks (e.g. a -> b -> /dev/stdout) without looping.
  for (let hops = 0; hops < 40; hops++) {
    const direct = directFileDescriptorNumber(current);
    if (direct !== undefined) return direct;
    let target: string;
    try {
      target = await readlink(current);
    } catch {
      return undefined;
    }
    current = resolve(dirname(current), target);
  }
  return undefined;
}

/** True for `/dev/stdout`, `/dev/stderr`, `/dev/fd/*` and their `/proc` targets. */
export async function isFileDescriptorPath(path: string): Promise<boolean> {
  return (await fileDescriptorNumber(path)) !== undefined;
}

async function writeToFileDescriptor(fd: number, content: string): Promise<void> {
  if (fd === 1) {
    process.stdout.write(content);
    return;
  }
  if (fd === 2) {
    process.stderr.write(content);
    return;
  }
  const bytes = Buffer.from(content, 'utf8');
  for (let offset = 0; offset < bytes.length;) {
    const written = writeSync(fd, bytes, offset, bytes.length - offset);
    if (written === 0) throw new Error('Could not write to file descriptor');
    offset += written;
  }
}

/**
 * Writes an exported report owner-only (0600) and refuses to clobber an
 * existing regular file unless --force was passed, which also sets its mode
 * to 0600. Non-regular destinations
 * such as `/dev/stdout` or a pipe are written directly so exports can be
 * piped; symlinks to regular files are followed and the target is replaced.
 */
export async function writeExportFile(path: string, content: string, force = false): Promise<void> {
  const fd = await fileDescriptorNumber(path);
  if (fd !== undefined) {
    if (!force) {
      throw new CliError(
        `"${path}" already exists; pass --force to overwrite it`,
        ExitCode.Rejected,
      );
    }
    await writeToFileDescriptor(fd, content);
    return;
  }

  let existing;
  try {
    existing = await stat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    let linkStat;
    try {
      linkStat = await lstat(path);
    } catch (lstatError) {
      if ((lstatError as NodeJS.ErrnoException).code !== 'ENOENT') throw lstatError;
      try {
        // Exclusive creation prevents clobbering a path that appears concurrently.
        await writeFile(path, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
        return;
      } catch (writeError) {
        if ((writeError as NodeJS.ErrnoException).code !== 'EEXIST') throw writeError;
        return writeExportFile(path, content, force);
      }
    }
    if (linkStat.isSymbolicLink()) {
      if (!force) {
        throw new CliError(
          `"${path}" already exists; pass --force to overwrite it`,
          ExitCode.Rejected,
        );
      }
      throw new CliError(
        `"${path}" is a symlink to a missing file; refusing to write through it`,
        ExitCode.Rejected,
      );
    }
    throw error;
  }

  if (!existing.isFile()) {
    if (!force) {
      throw new CliError(
        `"${path}" already exists; pass --force to overwrite it`,
        ExitCode.Rejected,
      );
    }
    if (existing.isDirectory()) {
      throw new CliError(`"${path}" is a directory`, ExitCode.Rejected);
    }
    // Character devices and pipes have no file to replace.
    await writeFile(path, content, 'utf8');
    return;
  }

  if (!force) {
    const modeNote = isNotPrivate(existing.mode) ? ' and set its mode to 0600' : '';
    throw new CliError(
      `"${path}" already exists; pass --force to overwrite it${modeNote}`,
      ExitCode.Rejected,
    );
  }

  const target = await realpath(path);
  const before = await stat(target);
  if (!before.isFile()) {
    throw new CliError(`"${path}" is not a regular file`, ExitCode.Rejected);
  }
  if (isNotPrivate(before.mode)) assertCanSetMode(path, before.uid);
  await writeFileAtomically(target, content, {
    exists: true,
    verify: async () => {
      const handle = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        const current = await handle.stat();
        if (!current.isFile() || current.ino !== before.ino || current.dev !== before.dev) {
          throw new CliError('Destination file changed during writing', ExitCode.Rejected);
        }
      } finally {
        await handle.close();
      }
    },
  });
  await reportModeChange(target, before.mode);
}

export type OutputFormat = 'table' | 'json' | 'csv' | 'quiet';

/** Validate a list format before performing network requests. */
export function listOutputFormat(options: {
  output?: string | undefined;
  json?: boolean | undefined;
  quiet?: boolean | undefined;
}): OutputFormat {
  if (options.output && !['table', 'json', 'csv'].includes(options.output)) {
    throw new CliError('--output must be table, json, or csv', ExitCode.Usage);
  }
  if (options.quiet && (options.json || (options.output && options.output !== 'table'))) {
    throw new CliError('--quiet cannot be combined with JSON or CSV output', ExitCode.Usage);
  }
  if (options.json && options.output && options.output !== 'table' && options.output !== 'json') {
    throw new CliError('--json cannot be combined with CSV output', ExitCode.Usage);
  }
  return options.quiet
    ? 'quiet'
    : options.json
      ? 'json'
      : ((options.output as OutputFormat | undefined) ?? 'table');
}

export interface Column<T = Record<string, unknown>> {
  header: string;
  key?: keyof T | string | undefined;
  width?: number | undefined;
  align?: 'left' | 'right' | 'center' | undefined;
  format?: ((value: unknown, row: T) => string) | undefined;
}

export function formatAge(dateString: string | null | undefined): string {
  if (!dateString) return 'never';
  const date = new Date(dateString);
  if (isNaN(date.getTime())) return String(dateString);

  const now = Date.now();
  const diffSec = Math.floor((now - date.getTime()) / 1000);

  if (diffSec < 0) return 'in the future';
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour}h ago`;
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay < 30) return `${diffDay}d ago`;
  const diffMonth = Math.floor(diffDay / 30);
  if (diffMonth < 12) return `${diffMonth}mo ago`;
  const diffYear = Math.floor(diffDay / 365);
  return `${diffYear}y ago`;
}

export function formatDate(dateString: string | null | undefined): string {
  if (!dateString) return '-';
  const date = new Date(dateString);
  if (isNaN(date.getTime())) return String(dateString);
  return date.toISOString().slice(0, 10);
}

export function printSuccess(message: string, hint?: string): void {
  process.stdout.write(`${colors.green('✓')} ${message}\n`);
  if (hint) {
    process.stdout.write(`  ${colors.dim(`hint: ${hint}`)}\n`);
  }
}

export function printError(message: string, hint?: string): void {
  process.stderr.write(`${colors.red('✗')} ${message}\n`);
  if (hint) {
    process.stderr.write(`  ${colors.dim(`hint: ${hint}`)}\n`);
  }
}

export function printTable<T extends Record<string, unknown>>(options: {
  columns: Column<T>[];
  data: T[];
}): void {
  const { columns, data } = options;
  if (data.length === 0) {
    process.stdout.write(colors.dim('No records found.\n'));
    return;
  }

  // Calculate widths
  const widths = columns.map((col) => {
    let max = col.header.length;
    for (const row of data) {
      const rawVal = col.key ? row[col.key as keyof T] : undefined;
      const formatted = col.format ? col.format(rawVal, row) : String(rawVal ?? '');
      // Strip ANSI codes for length measurement
      const plain = formatted.replace(/\x1b\[[0-9;]*m/g, '');
      if (plain.length > max) max = plain.length;
    }
    return Math.max(col.width ?? 0, max);
  });

  // Header row
  const headerLine = columns
    .map((col, i) => col.header.padEnd(widths[i] ?? col.header.length))
    .join('  ');
  process.stdout.write(`${colors.bold(headerLine)}\n`);

  // Underline
  const dividerLine = widths.map((w) => '─'.repeat(w)).join('  ');
  process.stdout.write(`${colors.dim(dividerLine)}\n`);

  // Data rows
  for (const row of data) {
    const rowLine = columns
      .map((col, i) => {
        const rawVal = col.key ? row[col.key as keyof T] : undefined;
        const formatted = col.format ? col.format(rawVal, row) : String(rawVal ?? '');
        const plain = formatted.replace(/\x1b\[[0-9;]*m/g, '');
        const width = widths[i] ?? plain.length;
        const padSize = Math.max(0, width - plain.length);

        if (col.align === 'right') {
          return ' '.repeat(padSize) + formatted;
        } else if (col.align === 'center') {
          const leftPad = Math.floor(padSize / 2);
          const rightPad = padSize - leftPad;
          return ' '.repeat(leftPad) + formatted + ' '.repeat(rightPad);
        }
        return formatted + ' '.repeat(padSize);
      })
      .join('  ');
    process.stdout.write(`${rowLine}\n`);
  }
}

export function printKeyValue(data: Record<string, unknown>): void {
  const entries = Object.entries(data);
  const maxKeyLen = Math.max(...entries.map(([k]) => k.length));

  for (const [key, val] of entries) {
    let formatted: string;
    if (val === null || val === undefined) {
      formatted = colors.dim('-');
    } else if (typeof val === 'object') {
      formatted = JSON.stringify(val);
    } else {
      formatted = String(val);
    }
    process.stdout.write(`${colors.dim(key.padEnd(maxKeyLen))}  ${formatted}\n`);
  }
}

export function toCsv(rows: Record<string, unknown>[], columns?: string[]): string {
  if (rows.length === 0) return '';
  const firstRow = rows[0];
  const cols = columns ?? (firstRow ? Object.keys(firstRow) : []);

  const escapeCell = (val: unknown): string => {
    if (val === null || val === undefined) return '';
    const str = typeof val === 'object' ? JSON.stringify(val) : String(val);
    if (str.includes(',') || str.includes('"') || str.includes('\n')) {
      return `"${str.replace(/"/g, '""')}"`;
    }
    return str;
  };

  const header = cols.map(escapeCell).join(',');
  const lines = rows.map((row) => cols.map((col) => escapeCell(row[col])).join(','));
  return [header, ...lines].join('\n') + '\n';
}

export function printQuiet(ids: string[]): void {
  for (const id of ids) {
    process.stdout.write(`${id}\n`);
  }
}

export function printJson(data: unknown, reveal = false, keepKeys: readonly string[] = []): void {
  if (!reveal && data && typeof data === 'object') {
    const clone = JSON.parse(JSON.stringify(data));
    maskSecrets(clone, new Set(keepKeys.map((key) => key.toLowerCase())));
    process.stdout.write(JSON.stringify(clone, null, 2) + '\n');
  } else {
    process.stdout.write(JSON.stringify(data, null, 2) + '\n');
  }
}

function maskSecrets(obj: unknown, keep: ReadonlySet<string> = new Set()): void {
  if (!obj || typeof obj !== 'object') return;
  if (Array.isArray(obj)) {
    for (const item of obj) maskSecrets(item);
    return;
  }
  const rec = obj as Record<string, unknown>;
  for (const [k, v] of Object.entries(rec)) {
    if (keep.has(k.toLowerCase())) continue;
    // Only credential-shaped names are secret. A bare `key` is a public
    // identifier in the access catalog and permission DTOs, so it stays.
    const name = k.toLowerCase().replace(/[_-]/g, '');
    if (typeof v === 'object' && v !== null) {
      // The keep-list only applies to top-level fields; nested credentials stay masked.
      maskSecrets(v);
    } else if (
      (name === 'apikey' ||
        name === 'password' ||
        name.endsWith('secret') ||
        name.endsWith('token')) &&
      v !== null &&
      v !== undefined
    ) {
      rec[k] = '[REDACTED]';
    }
  }
}
