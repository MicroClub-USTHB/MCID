import {
  buildLegacySsoClearCookieOptions,
  buildSsoClearCookieOptions,
  buildSsoCookieOptions,
  getSsoCookieName,
} from './sso-cookie.util';

describe('sso-cookie.util', () => {
  describe('getSsoCookieName', () => {
    it('uses the __Host- cookie name in production', () => {
      expect(getSsoCookieName(true)).toBe('__Host-mcid_sso');
    });
  });

  describe('buildSsoCookieOptions', () => {
    it('locks down the production cookie and preserves its max age', () => {
      const options = buildSsoCookieOptions({
        ttlSec: 60,
        isProduction: true,
      });

      expect(options).toEqual({
        httpOnly: true,
        sameSite: 'lax',
        secure: true,
        path: '/',
        maxAge: 60_000,
      });
      expect(options).not.toHaveProperty('domain');
    });

    it('uses the non-production settings without a Domain attribute', () => {
      const options = buildSsoCookieOptions({
        ttlSec: 30,
        isProduction: false,
      });

      expect(options.secure).toBe(false);
      expect(options.path).toBe('/');
      expect(options).not.toHaveProperty('domain');
      expect(getSsoCookieName(false)).toBe('mcid_sso');
    });
  });

  describe('buildSsoClearCookieOptions', () => {
    it('keeps the __Host- cookie clearing attributes valid in production', () => {
      const options = buildSsoClearCookieOptions({ isProduction: true });

      expect(options).toEqual({ secure: true, path: '/' });
      expect(options).not.toHaveProperty('domain');
    });

    it('does not set Secure while clearing a development cookie', () => {
      expect(buildSsoClearCookieOptions({ isProduction: false })).toEqual({
        secure: false,
        path: '/',
      });
    });
  });

  describe('buildLegacySsoClearCookieOptions', () => {
    it('builds host-only clear options', () => {
      const options = buildLegacySsoClearCookieOptions();

      expect(options).toEqual({ secure: true, path: '/' });
      expect(options).not.toHaveProperty('domain');
    });

    it('builds clear options for the configured legacy domain', () => {
      expect(buildLegacySsoClearCookieOptions('.microclub.dz')).toEqual({
        domain: '.microclub.dz',
        secure: true,
        path: '/',
      });
    });
  });
});
