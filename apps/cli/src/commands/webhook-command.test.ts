import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cleanupCliTest, json, runCli } from '../test-support/cli-harness.js';
import { baseRoutes, WEBHOOK_ID } from '../test-support/fixtures.js';
import { expectOwnerOnlyMode } from '../test-support/fs.js';

afterEach(() => {
  vi.useRealTimers();
  cleanupCliTest();
});

describe('webhook settings set', () => {
  it('sends defaultReaderRoleIds (the DTO field) and succeeds', async () => {
    const result = await runCli(
      ['webhook', 'settings', 'set', '--reader-role', '123456789012345678'],
      {
        routes: baseRoutes({
          'PUT /admin/inbound-webhooks/settings': () =>
            json({ defaultReaderRoleIds: ['123456789012345678'] }),
        }),
      },
    );

    expect(result.exitCode).toBe(0);
    const put = result.requests.find((r) => r.path === '/admin/inbound-webhooks/settings');
    expect(put?.body).toEqual({ defaultReaderRoleIds: ['123456789012345678'] });
  });
});

describe('webhook submissions', () => {
  it('converts --since durations to an ISO dateFrom', async () => {
    const result = await runCli(['webhook', 'submissions', 'contact-form', '--since', '24h'], {
      routes: baseRoutes({
        [`GET /inbound-webhooks/${WEBHOOK_ID}/submissions`]: () =>
          json({ submissions: [], total: 0, limit: 30, offset: 0 }),
      }),
    });

    expect(result.exitCode).toBe(0);
    const get = result.requests.find(
      (r) => r.path === `/inbound-webhooks/${WEBHOOK_ID}/submissions`,
    );
    const dateFrom = String(get?.query['dateFrom']);
    expect(dateFrom).not.toBe('24h');
    expect(Number.isNaN(Date.parse(dateFrom))).toBe(false);
  });
});

describe('webhook submissions export (nested grammar)', () => {
  const emptyPage = () =>
    baseRoutes({
      [`GET /inbound-webhooks/${WEBHOOK_ID}/submissions`]: () =>
        json({ submissions: [], total: 0, limit: 200, offset: 0 }),
    });

  it('runs the export when invoked as two tokens: submissions export <webhook>', async () => {
    const target = join(await mkdtemp(join(tmpdir(), 'mcid-export-')), 'subs.csv');
    const result = await runCli(
      ['webhook', 'submissions', 'export', 'contact-form', '--file', target],
      {
        routes: emptyPage(),
      },
    );

    // The export action ran (submissions endpoint hit, file written), and
    // "export" was not treated as a webhook name.
    expect(result.exitCode).toBe(0);
    expect(
      result.requests.some((r) => r.path === `/inbound-webhooks/${WEBHOOK_ID}/submissions`),
    ).toBe(true);
    expect(result.stdout).toContain('Exported');
    await expectOwnerOnlyMode(target);
  });

  it.skipIf(process.platform === 'win32')(
    'refuses to overwrite an existing export without --force and overwrites it with --force',
    async () => {
      const dir = await mkdtemp(join(tmpdir(), 'mcid-export-guard-'));
      try {
        const target = join(dir, 'subs.csv');
        await writeFile(target, 'old export', { mode: 0o600 });

        const refused = await runCli(
          ['webhook', 'submissions', 'export', 'contact-form', '--file', target],
          { routes: emptyPage() },
        );
        expect(refused.exitCode).not.toBe(0);
        expect(refused.stderr).toContain('--force');
        expect(await readFile(target, 'utf8')).toBe('old export');

        const forced = await runCli(
          ['webhook', 'submissions', 'export', 'contact-form', '--file', target, '--force'],
          { routes: emptyPage() },
        );
        expect(forced.exitCode).toBe(0);
        expect(await readFile(target, 'utf8')).toBe('');
        await expectOwnerOnlyMode(target);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );
});

describe('webhook watch', () => {
  const row = (id: string, name: string) => ({
    id,
    receivedAt: '2026-10-27T10:00:00.000Z',
    data: { name },
  });

  /** Polls return the given pages in order; the last page repeats. */
  function pollingRoutes(pages: unknown[][]) {
    let call = 0;
    return baseRoutes({
      [`GET /inbound-webhooks/${WEBHOOK_ID}/submissions`]: () =>
        json({ submissions: pages[Math.min(call++, pages.length - 1)] }),
    });
  }

  /** Everything written to stdout after the command returned (the poll output). */
  const written = () =>
    vi
      .mocked(process.stdout.write)
      .mock.calls.map(([chunk]) => String(chunk))
      .join('');

  it('prints only new submissions as NDJSON, never repeating one it has seen', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const a = row('sub-a', 'Ada');
    const b = row('sub-b', 'Bob');
    await runCli(['webhook', 'watch', 'contact-form', '--json'], {
      routes: pollingRoutes([[a], [a, b], [a, b]]),
    });

    await vi.advanceTimersByTimeAsync(2000);
    await vi.advanceTimersByTimeAsync(2000);

    const lines = written()
      .split('\n')
      .filter((line) => line.startsWith('{'))
      .map((line) => JSON.parse(line) as { id: string });
    expect(lines.map((l) => l.id)).toEqual(['sub-b']);
  });

  it('prints a compact row with the first fields when not streaming JSON', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    await runCli(['webhook', 'watch', 'contact-form'], {
      routes: pollingRoutes([[], [row('sub-c', 'Cy')]]),
    });

    await vi.advanceTimersByTimeAsync(2000);

    expect(written()).toContain('sub-c');
    expect(written()).toContain('Cy');
  });
});

describe('webhook list output formats', () => {
  it('outputs CSV with quoted values and only selected rows', async () => {
    const result = await runCli(['webhook', 'list', '-o', 'csv', '--limit', '1'], {
      routes: baseRoutes({
        'GET /admin/inbound-webhooks': () =>
          json([
            {
              id: '1',
              name: 'one, two',
              slug: 'one',
              projectId: 'p',
              isActive: true,
              submissionCount: 0,
            },
            {
              id: '2',
              name: 'other',
              slug: 'other',
              projectId: 'p',
              isActive: true,
              submissionCount: 0,
            },
          ]),
      }),
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('"one, two"');
    expect(result.stdout).not.toContain('other');
  });
});

describe('webhook submissions paging', () => {
  const path = `/inbound-webhooks/${WEBHOOK_ID}/submissions`;
  const submission = (id: number) => ({ id: String(id), receivedAt: '2026-11-01T00:00:00Z' });

  it('asks the API for the requested page instead of slicing the first one', async () => {
    const result = await runCli(
      ['webhook', 'submissions', 'contact-form', '--limit', '2', '--page', '3', '-q'],
      {
        routes: baseRoutes({
          [`GET ${path}`]: () => json({ submissions: [submission(5), submission(6)], total: 6 }),
        }),
      },
    );

    expect(result.exitCode).toBe(0);
    const get = result.requests.find((r) => r.path === path);
    expect(get?.query).toMatchObject({ limit: '2', offset: '4' });
    expect(result.stdout.trim().split('\n')).toEqual(['5', '6']);
  });

  it('follows the API pages to the end with --all', async () => {
    const result = await runCli(['webhook', 'submissions', 'contact-form', '--all', '-q'], {
      routes: baseRoutes({
        [`GET ${path}`]: (url) => {
          const offset = Number(url.searchParams.get('offset'));
          const count = offset === 0 ? 200 : 1;
          return json({
            submissions: Array.from({ length: count }, (_, i) => submission(offset + i)),
            total: 201,
          });
        },
      }),
    });

    expect(result.exitCode).toBe(0);
    expect(result.requests.filter((r) => r.path === path).map((r) => r.query['offset'])).toEqual([
      '0',
      '200',
    ]);
    expect(result.stdout.trim().split('\n')).toHaveLength(201);
  });

  it('rejects a --limit above the API maximum before any request', async () => {
    const result = await runCli(['webhook', 'submissions', 'contact-form', '--limit', '500']);
    expect(result.exitCode).toBe(64);
    expect(result.stderr).toContain('--limit must be at most 200');
    expect(result.requests).toHaveLength(0);
  });

  it('exports up to 20,000 submissions and aborts without writing when more exist', async () => {
    const pagedSubmissions = (total: number) => (url: URL) => {
      const offset = Number(url.searchParams.get('offset') ?? 0);
      const limit = Number(url.searchParams.get('limit') ?? 200);
      const count = Math.max(0, Math.min(limit, total - offset));
      return json({
        submissions: Array.from({ length: count }, (_, i) => submission(offset + i)),
        total,
      });
    };

    const dir = await mkdtemp(join(tmpdir(), 'mcid-export-limit-'));
    try {
      const okTarget = join(dir, 'ok.json');
      const ok = await runCli(
        ['webhook', 'submissions', 'export', 'contact-form', '-o', 'json', '--file', okTarget],
        { routes: baseRoutes({ [`GET ${path}`]: pagedSubmissions(20_000) }) },
      );
      expect(ok.exitCode).toBe(0);
      expect(existsSync(okTarget)).toBe(true);
      expect(ok.requests.filter((r) => r.path === path)).toHaveLength(100);

      const failTarget = join(dir, 'fail.json');
      const fail = await runCli(
        ['webhook', 'submissions', 'export', 'contact-form', '-o', 'json', '--file', failTarget],
        { routes: baseRoutes({ [`GET ${path}`]: pagedSubmissions(20_001) }) },
      );
      expect(fail.exitCode).toBe(2);
      expect(fail.stderr).toContain('20,000 submission safety limit');
      expect(existsSync(failTarget)).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
