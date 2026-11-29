import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../lib/prompts.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/prompts.js')>();
  return { ...actual, promptIfMissing: vi.fn(async () => 'prompted') };
});

import { emptyConfig, saveConfig } from '../config.js';
import { CliError, ExitCode } from '../errors.js';
import { enablePromptableArgs } from '../lib/promptable.js';
import { promptIfMissing, type SelectChoice } from '../lib/prompts.js';
import { cleanupCliTest, json, runCli } from '../test-support/cli-harness.js';

const originalTty = process.stdin.isTTY;

function setTty(value: boolean | undefined): void {
  Object.defineProperty(process.stdin, 'isTTY', { value, configurable: true });
}

afterEach(() => {
  setTty(originalTty);
  vi.mocked(promptIfMissing).mockReset();
  vi.mocked(promptIfMissing).mockImplementation(async () => 'prompted');
  cleanupCliTest();
});

describe('promptable required arguments on a TTY', () => {
  it('fills a missing positional argument from the prompt before running the action', async () => {
    Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
    vi.mocked(promptIfMissing).mockResolvedValueOnce('Portal');

    const result = await runCli(['project', 'get'], {
      routes: { 'GET /admin/projects': () => new Response(JSON.stringify([])) },
    });

    expect(promptIfMissing).toHaveBeenCalledWith(expect.objectContaining({ flag: '<project>' }));
    expect(result.exitCode).not.toBe(0); // the fake route has no project; the prompt ran first
  });

  it('fills a missing required option from the prompt', async () => {
    Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
    vi.mocked(promptIfMissing).mockResolvedValueOnce('https://example.test');
    const path = join(await mkdtemp(join(tmpdir(), 'mcid-cli-promptable-')), 'config.json');
    await saveConfig(emptyConfig(), path);

    const result = await runCli(['profile', 'add', 'staging'], {
      env: { MCID_CLI_CONFIG_PATH: path },
    });

    expect(promptIfMissing).toHaveBeenCalledWith(
      expect.objectContaining({ flag: '--base-url <url>' }),
    );
    expect(result.exitCode).toBe(0);
  });

  it('feeds a prompted positional argument into the API request', async () => {
    setTty(true);
    vi.mocked(promptIfMissing).mockResolvedValueOnce('Portal');

    const result = await runCli(['project', 'get'], {
      routes: {
        'GET /admin/projects': () => json([{ id: 'p1', name: 'Portal' }]),
        'GET /admin/projects/p1': () =>
          json({
            id: 'p1',
            name: 'Portal',
            description: '',
            apiKeyPrefix: null,
            redirectUri: null,
          }),
      },
    });

    expect(promptIfMissing).toHaveBeenCalledWith(expect.objectContaining({ flag: '<project>' }));
    expect(result.requests.some((r) => r.path === '/admin/projects/p1')).toBe(true);
    expect(result.exitCode).toBe(0);
  });

  it('feeds a prompted required option into the API request', async () => {
    setTty(true);
    vi.mocked(promptIfMissing).mockResolvedValueOnce('Portal');

    const result = await runCli(['discord-webhook', 'list'], {
      routes: {
        'GET /admin/projects': () => json([{ id: 'p1', name: 'Portal' }]),
        'GET /admin/projects/p1/webhooks': () => json({ webhooks: [], total: 0 }),
      },
    });

    expect(promptIfMissing).toHaveBeenCalledWith(
      expect.objectContaining({ flag: '--project <project>' }),
    );
    expect(result.requests.some((r) => r.path === '/admin/projects/p1/webhooks')).toBe(true);
    expect(result.exitCode).toBe(0);
  });

  it('normalizes wrapped role stats into {name, value} picker choices', async () => {
    setTty(true);
    let choices: SelectChoice[] | undefined;
    vi.mocked(promptIfMissing).mockImplementationOnce(async (options) => {
      if (typeof options.choices === 'function') {
        choices = (await options.choices()) as SelectChoice[];
      }
      return '123';
    });

    const result = await runCli(['role', 'get'], {
      routes: {
        'GET /servers': () => json([{ id: 's1', name: 'Main', isMain: true }]),
        'GET /admin/stats/roles': () =>
          json({ roles: [{ roleId: '123', roleName: 'Lead', memberCount: 4 }] }),
        'GET /permissions/admin/servers/s1/roles/123/permissions': () => json({ permissions: [] }),
      },
    });

    expect(promptIfMissing).toHaveBeenCalledWith(expect.objectContaining({ flag: '<role>' }));
    expect(choices).toEqual([{ name: 'Lead', value: '123' }]);
    expect(result.exitCode).toBe(0);
  });

  it('reports the full command path in hook errors', async () => {
    setTty(false);
    vi.mocked(promptIfMissing).mockRejectedValueOnce(
      new CliError('Missing required argument <role>', ExitCode.Usage),
    );
    const result = await runCli(['role', 'get']);
    expect(result.exitCode).toBe(64);
    expect(result.stderr).toContain('mcid-cli role get:');
    expect(result.requests).toEqual([]);
  });

  it('keeps raw role ID lists required (--roleids is never prompted)', () => {
    const parent = new Command();
    const child = parent.command('demo').requiredOption('--roleids <ids>', 'role ids');
    enablePromptableArgs(parent);
    expect(child.options.find((option) => option.long === '--roleids')?.mandatory).toBe(true);
  });
});
