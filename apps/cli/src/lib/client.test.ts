import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiClient } from './client.js';
import { ExitCode } from '../errors.js';

const session = {
  profileName: 'test',
  baseUrl: 'http://localhost:3000',
  token: 'token',
};

function stubFetch(response: Response) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => response),
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.MCID_DEBUG;
});

describe('ApiClient', () => {
  it('reports the Retry-After window on 429 instead of a generic failure', async () => {
    stubFetch(
      new Response(JSON.stringify({ message: 'Too many requests' }), {
        status: 429,
        headers: { 'content-type': 'application/json', 'retry-after': '42' },
      }),
    );

    const client = new ApiClient(session);
    await expect(client.request('GET', '/admin/projects')).rejects.toMatchObject({
      exitCode: ExitCode.Rejected,
      message: expect.stringContaining('retry after 42s'),
    });
  });

  it('still explains a 429 that carries no Retry-After header', async () => {
    stubFetch(new Response('', { status: 429 }));

    const client = new ApiClient(session);
    await expect(client.request('GET', '/admin/projects')).rejects.toMatchObject({
      message: expect.stringContaining('rate-limiting'),
    });
  });

  it('does not log query values or network error text in debug mode', async () => {
    const secret = 'secret-query-token';
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error(`connection failed for ${secret}`);
      }),
    );
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const client = new ApiClient(session, { debug: true });
      const error = await client
        .request('GET', `/admin/projects?token=${secret}`)
        .catch((err) => err);
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).not.toContain(secret);
      expect(write.mock.calls.map((call) => String(call[0])).join('')).not.toContain(secret);
    } finally {
      write.mockRestore();
    }
  });

  it('names the base URL when MCID cannot be reached', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('connection refused');
      }),
    );
    await expect(new ApiClient(session).get('/admin/projects')).rejects.toMatchObject({
      message: expect.stringContaining('Could not reach MCID at http://localhost:3000'),
    });
  });

  it('omits query values from successful debug logs', async () => {
    stubFetch(new Response('{}', { headers: { 'content-type': 'application/json' } }));
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      await new ApiClient(session, { debug: true }).get('/admin/projects?token=private-value');
      const log = write.mock.calls.map((call) => String(call[0])).join('');
      expect(log).toContain('[debug] GET /admin/projects');
      expect(log).not.toContain('private-value');
    } finally {
      write.mockRestore();
    }
  });

  it('prints request timings on stderr when debug is on', async () => {
    stubFetch(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

    const client = new ApiClient({ ...session, profileName: 'test' }, { debug: true });
    await client.request('GET', '/admin/projects');

    expect(write.mock.calls.map((call) => String(call[0])).join('')).toContain(
      '[debug] GET /admin/projects -> 200',
    );
    write.mockRestore();
  });
});
