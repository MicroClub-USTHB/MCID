import { validateRedirectUri } from './redirect-uri.util';

describe('redirect URI validation', () => {
  it('accepts HTTPS URIs for every client kind', () => {
    for (const kind of ['web', 'spa', 'native', 'service'] as const) {
      expect(() =>
        validateRedirectUri('https://example.com/callback', kind),
      ).not.toThrow();
    }
  });

  it('accepts native loopback hosts with arbitrary ports', () => {
    for (const uri of [
      'http://localhost/callback',
      'http://localhost:49152/callback',
      'http://127.0.0.1:45000/callback',
      'http://[::1]:65535/callback',
    ]) {
      expect(() => validateRedirectUri(uri, 'native')).not.toThrow();
    }
  });

  it('accepts a native private-use reverse-domain scheme', () => {
    expect(() =>
      validateRedirectUri('com.example.app:/callback', 'native'),
    ).not.toThrow();
  });

  it.each(['web', 'spa', 'service'] as const)(
    'rejects loopback exceptions for %s clients',
    (kind) => {
      for (const uri of [
        'http://localhost/callback',
        'http://127.0.0.1:4000/callback',
        'http://[::1]:4000/callback',
      ]) {
        expect(() => validateRedirectUri(uri, kind)).toThrow();
      }
    },
  );

  it.each([
    'http://example.com/callback',
    'http://localhost.evil.example/callback',
    'https://user@example.com/callback',
    'https://example.com/callback#fragment',
    'https://*.example.com/callback',
    'not a uri',
  ])('rejects invalid redirect URI %s', (uri) => {
    expect(() => validateRedirectUri(uri, 'native')).toThrow();
  });
});
