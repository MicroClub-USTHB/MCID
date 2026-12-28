import type { CookieOptions } from 'express';

export interface SsoCookieConfig {
  ttlSec: number;
  isProduction: boolean;
}

export const LEGACY_SSO_COOKIE_NAME = 'mcid_sso';
// Keep the production cookie name fixed so the __Host- guarantee cannot be configured away.
export const PRODUCTION_SSO_COOKIE_NAME = '__Host-mcid_sso';

export function getSsoCookieName(isProduction: boolean): string {
  return isProduction ? PRODUCTION_SSO_COOKIE_NAME : LEGACY_SSO_COOKIE_NAME;
}

/**
 * Options for the host-only SSO httpOnly cookie.
 *
 * - `httpOnly` keeps the token unreadable to JavaScript.
 * - `sameSite=lax` permits top-level navigation (the SSO authorize flow)
 *   while blocking cross-site form posts.
 * - `secure` is forced in production; in dev we leave it off so the
 *   cookie is sent over `http://localhost`.
 * - No Domain attribute keeps the cookie on the MCID host that set it.
 */
export function buildSsoCookieOptions(config: SsoCookieConfig): CookieOptions {
  return {
    httpOnly: true,
    sameSite: 'lax',
    secure: config.isProduction,
    path: '/',
    maxAge: config.ttlSec * 1000,
  };
}

/** Matching options for clearing the current host-only cookie. */
export function buildSsoClearCookieOptions(
  config: Pick<SsoCookieConfig, 'isProduction'>,
): CookieOptions {
  return {
    secure: config.isProduction,
    path: '/',
  };
}

/** Matching options for deleting a legacy host-only or domain cookie. */
export function buildLegacySsoClearCookieOptions(
  domain?: string,
): CookieOptions {
  return {
    ...(domain ? { domain } : {}),
    // Legacy SSO cookies existed only in production over HTTPS; cleanup also runs only there.
    secure: true,
    path: '/',
  };
}
