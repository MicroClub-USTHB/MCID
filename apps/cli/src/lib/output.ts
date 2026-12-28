/* eslint-disable no-control-regex */
import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, open, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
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

/**
 * Writes `content` to a private (0600) temp file in the destination's own
 * directory, syncs it, then installs it: `rename` over an existing file, or
 * a no-clobber `link` when the destination must not exist yet. A failure
 * before installation leaves the previous destination untouched; the temp
 * file is removed on every failure path.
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
  let installed = false;
  try {
    const handle = await open(
      tmp,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
      0o600,
    );
    try {
      if (process.platform !== 'win32') await handle.chmod(0o600);
      const bytes = Buffer.from(content, 'utf8');
      for (let offset = 0; offset < bytes.length;) {
        const result = await handle.write(bytes, offset, bytes.length - offset, offset);
        if (result.bytesWritten === 0) throw new Error(`Could not write "${path}"`);
        offset += result.bytesWritten;
      }
      await handle.sync();
    } finally {
      await handle.close();
    }
    await options.verify?.();
    if (options.exists) {
      await rename(tmp, path);
    } else {
      try {
        // link() is atomic and fails rather than clobbering a destination
        // that appeared while the temp file was being written.
        await link(tmp, path);
        installed = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
          throw new CliError(
            `"${path}" appeared while saving; refusing to overwrite it`,
            ExitCode.Rejected,
          );
        }
        throw error;
      }
      await rm(tmp, { force: true }).catch(() => undefined);
    }
    installed = true;
  } finally {
    if (!installed) await rm(tmp, { force: true }).catch(() => undefined);
  }
}

/**
 * Writes an exported report owner-only (0600) and refuses to clobber an
 * existing file unless --force was passed.
 */
export async function writeExportFile(path: string, content: string, force = false): Promise<void> {
  try {
    // Exclusive creation prevents clobbering a path that appears concurrently.
    await writeFile(path, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    if (!force) {
      throw new CliError(
        `"${path}" already exists; pass --force to overwrite it`,
        ExitCode.Rejected,
      );
    }
  }

  let before;
  try {
    before = await lstat(path);
  } catch (error) {
    // The file was deleted between the EEXIST and now; retry the exclusive write.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return writeExportFile(path, content, force);
    }
    throw error;
  }
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1) {
    throw new CliError(
      'Export destination must be a regular file without hard links',
      ExitCode.Rejected,
    );
  }
  if (process.platform !== 'win32' && (before.mode & 0o777) !== 0o600) {
    throw new CliError(
      `Export destination is not private (mode 0600)\n  ${chmodHint(path)}`,
      ExitCode.Rejected,
    );
  }
  await writeFileAtomically(path, content, {
    exists: true,
    verify: async () => {
      const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        const current = await handle.stat();
        if (
          !current.isFile() ||
          current.nlink !== 1 ||
          current.ino !== before.ino ||
          current.dev !== before.dev
        ) {
          throw new CliError('Export destination changed during writing', ExitCode.Rejected);
        }
        if (process.platform !== 'win32' && (current.mode & 0o777) !== 0o600) {
          throw new CliError(
            `Export destination is not private (mode 0600)\n  ${chmodHint(path)}`,
            ExitCode.Rejected,
          );
        }
      } finally {
        await handle.close();
      }
    },
  });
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
