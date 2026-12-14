import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanupCliTest, json, runCli } from '../test-support/cli-harness.js';

const originalTty = process.stdin.isTTY;

afterEach(() => {
  Object.defineProperty(process.stdin, 'isTTY', { value: originalTty, configurable: true });
  cleanupCliTest();
});

describe('missing required arguments in a non-interactive terminal', () => {
  it('dev sso fails with a usage error naming --project before any request', async () => {
    const result = await runCli(['dev', 'sso']);
    expect(result.exitCode).toBe(64);
    expect(result.stderr).toContain('--project <project>');
    expect(result.requests).toEqual([]);
  });

  it('discord-webhook list fails with a usage error naming --project before any request', async () => {
    const result = await runCli(['discord-webhook', 'list']);
    expect(result.exitCode).toBe(64);
    expect(result.stderr).toContain('--project <project>');
    expect(result.requests).toEqual([]);
  });

  it('project get fails with a usage error naming the missing <project> argument', async () => {
    const result = await runCli(['project', 'get']);
    expect(result.exitCode).toBe(64);
    expect(result.stderr).toContain('<project>');
    expect(result.requests).toEqual([]);
  });

  it('profile add fails with a usage error naming --base-url', async () => {
    const result = await runCli(['profile', 'add', 'staging']);
    expect(result.exitCode).toBe(64);
    expect(result.stderr).toContain('--base-url');
  });

  it('an omitted required variadic argument is not treated as an empty list', async () => {
    const result = await runCli(['dev', 'check', '@alice']);
    expect(result.exitCode).toBe(64);
    expect(result.stderr).toMatch(/permissions/);
    expect(result.requests).toEqual([]);
  });

  it('role permissions add with no permissions fails before any request', async () => {
    const result = await runCli(['role', 'permissions', 'add', 'Lead']);
    expect(result.exitCode).toBe(64);
    expect(result.stderr).toMatch(/permissions/);
    expect(result.requests).toEqual([]);
  });

  it('webhook create fails with a usage error naming --name before any request', async () => {
    const result = await runCli([
      'webhook',
      'create',
      'schema.json',
      '--profile',
      'prod',
      '--roles',
      '123',
    ]);
    expect(result.exitCode).toBe(64);
    expect(result.stderr).toContain('--name <name>');
    expect(result.requests).toEqual([]);
  });

  it('webhook create --roles stays required before any request', async () => {
    const result = await runCli([
      'webhook',
      'create',
      'schema.json',
      '--name',
      'w',
      '--project',
      'p',
    ]);
    expect(result.exitCode).toBe(64);
    expect(result.stderr).toContain('--roles');
    expect(result.requests).toEqual([]);
  });

  it('webhook settings set --reader-role stays required before any request', async () => {
    const result = await runCli(['webhook', 'settings', 'set']);
    expect(result.exitCode).toBe(64);
    expect(result.stderr).toContain('--reader-role');
    expect(result.requests).toEqual([]);
  });

  it('project access grant --scope stays required before any request', async () => {
    const result = await runCli(['project', 'access', 'grant', 'p', 's']);
    expect(result.exitCode).toBe(64);
    expect(result.stderr).toContain('--scope');
    expect(result.requests).toEqual([]);
  });

  it('project delete --yes on a TTY with a single project fails with a usage error before any request', async () => {
    Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
    vi.stubEnv('CI', '');

    const result = await runCli(['project', 'delete', '--yes'], {
      routes: {
        'GET /admin/projects': () => json([{ id: 'p1', name: 'Portal' }]),
        'DELETE /admin/projects/p1': () => json({ deleted: true }),
      },
    });

    expect(result.exitCode).toBe(64);
    expect(result.stderr).toContain('project');
    expect(result.requests).toEqual([]);
  });
});
