import Joi from 'joi';
import { MASTER_KEY_PATTERN } from '../modules/keys/key-material';

const ssoCookieDomainSchema = Joi.when('NODE_ENV', {
  is: 'production',
  then: Joi.string().valid('').optional().messages({
    'any.only':
      "SSO_COOKIE_DOMAIN is no longer supported: the SSO cookie is host-only now; this variable would leak the member's sign-in to every subdomain. Set LEGACY_SSO_COOKIE_DOMAIN to the old value for cookie cleanup.",
  }),
  otherwise: Joi.string().allow('').optional(),
});
const legacySsoCookieDomainSchema = Joi.string()
  .allow('')
  .pattern(
    /^\.?[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/,
  )
  .optional()
  .messages({
    'string.pattern.base':
      'LEGACY_SSO_COOKIE_DOMAIN must be a hostname with an optional leading dot',
  });

/**
 * BASE_URL is the token issuer: MCID appends `/api` to it as text, and the
 * discovery document that shows it is public. A query or a fragment would
 * swallow `/api`, and a user or password would be published. The raw text is
 * checked too, because a bare `?`, `#` or `@` leaves the parsed URL's fields
 * empty. A path prefix stays allowed. No message repeats the value.
 */
const baseUrlSchema = Joi.string()
  .uri({ scheme: ['http', 'https'] })
  .custom((value: string, helpers) => {
    if (value.includes('?') || value.includes('#')) {
      return helpers.error('baseUrl.queryOrFragment');
    }
    const authority = value.split('://')[1]?.split('/')[0] ?? '';
    const url = new URL(value);
    if (authority.includes('@') || url.username || url.password) {
      return helpers.error('baseUrl.credentials');
    }
    return value;
  })
  // Stop at the first failing rule, so the checks above never parse a value
  // that is not a URL. Other variables are still all reported.
  .prefs({ abortEarly: true })
  .messages({
    'any.required':
      'BASE_URL is required in production. Set the public address of the API, for example https://mcid.microclub.dz',
    'string.uri': 'BASE_URL must be an http or https URL',
    'string.uriCustomScheme': 'BASE_URL must be an http or https URL',
    'baseUrl.queryOrFragment':
      'BASE_URL must have no query or fragment: MCID adds /api to it to name the token issuer',
    'baseUrl.credentials':
      'BASE_URL must have no user or password: the discovery document that shows it is public',
  });

/**
 * Production adds two rules: OpenID Connect requires an https issuer, and a
 * project cannot reach an issuer on a loopback address. The parsed hostname
 * is checked, so other spellings of 127.0.0.1 (such as 2130706433) are
 * caught too. Development and tests keep http and localhost.
 */
const productionBaseUrlSchema = baseUrlSchema
  .custom((value: string, helpers) => {
    const url = new URL(value);
    if (url.protocol !== 'https:') {
      return helpers.error('baseUrl.httpsOnly');
    }
    // URL.hostname keeps a trailing dot (`localhost.`), which RFC 6761
    // section 6.3 also treats as loopback.
    const host = url.hostname.toLowerCase().replace(/\.+$/, '');
    // `[::]` reaches this machine like 0.0.0.0 does, and URL.hostname writes
    // an IPv4-mapped address in hex: `[::ffff:127.0.0.1]` is `[::ffff:7f00:1]`.
    if (
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      host === '0.0.0.0' ||
      host === '[::]' ||
      host === '[::1]' ||
      host === '[::ffff:0:0]' ||
      /^\[::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}\]$/.test(host) ||
      /^127\.\d+\.\d+\.\d+$/.test(host)
    ) {
      return helpers.error('baseUrl.loopback');
    }
    return value;
  })
  .messages({
    'baseUrl.httpsOnly':
      'BASE_URL must use https in production: it is the token issuer, and OpenID Connect requires an https issuer',
    'baseUrl.loopback':
      'BASE_URL must not be localhost or a loopback address in production: projects could not reach the token issuer',
  });

export const configValidationSchema = Joi.object({
  NODE_ENV: Joi.string()
    .valid('development', 'production', 'test')
    .default('development'),
  PORT: Joi.number().port().default(3000),
  // The public address of the API and the token issuer (`<BASE_URL>/api`).
  // Without it production would publish http://localhost:3000 as the issuer.
  BASE_URL: Joi.when('NODE_ENV', {
    is: 'production',
    then: productionBaseUrlSchema.required(),
    otherwise: baseUrlSchema.allow('').optional(),
  }),
  DATABASE_URL: Joi.string().required().messages({
    'any.required':
      'DATABASE_URL is required — set postgresql://user:pass@host:5432/db',
  }),
  SSO_COOKIE_DOMAIN: ssoCookieDomainSchema,
  LEGACY_SSO_COOKIE_DOMAIN: legacySsoCookieDomainSchema,
  DISCORD_TOKEN: Joi.when('NODE_ENV', {
    is: 'production',
    then: Joi.string().required().messages({
      'any.required':
        'DISCORD_TOKEN is required in production — set your Discord bot token',
    }),
    otherwise: Joi.string().allow('').default(''),
  }),
  DISCORD_CLIENT_ID: Joi.when('NODE_ENV', {
    is: 'production',
    then: Joi.string().required().messages({
      'any.required':
        'DISCORD_CLIENT_ID is required in production — set from Discord Developer Portal',
    }),
    otherwise: Joi.string().allow('').default(''),
  }),
  DISCORD_CLIENT_SECRET: Joi.when('NODE_ENV', {
    is: 'production',
    then: Joi.string().required().messages({
      'any.required': 'DISCORD_CLIENT_SECRET is required in production',
    }),
    otherwise: Joi.string().allow('').default(''),
  }),
  MC_GUILD_ID: Joi.when('NODE_ENV', {
    is: 'production',
    then: Joi.string().required().messages({
      'any.required':
        'MC_GUILD_ID is required in production — set your main Discord server ID',
    }),
    otherwise: Joi.string().allow('').default(''),
  }),
  MC_EXECUTIVE_ROLE_ID: Joi.when('NODE_ENV', {
    is: 'production',
    then: Joi.string().required().messages({
      'any.required':
        'MC_EXECUTIVE_ROLE_ID is required in production — set your admin Discord role ID',
    }),
    otherwise: Joi.string().allow('').default(''),
  }),
  DISCORD_CALLBACK_URL: Joi.when('NODE_ENV', {
    is: 'production',
    then: Joi.string().uri().required().messages({
      'any.required': 'DISCORD_CALLBACK_URL is required in production',
      'string.uri': 'DISCORD_CALLBACK_URL must be a valid URL',
    }),
    otherwise: Joi.string().allow('').default(''),
  }),
  WEBHOOK_ENCRYPTION_KEY: Joi.when('NODE_ENV', {
    is: 'production',
    then: Joi.string()
      .pattern(/^[0-9a-fA-F]{64}$/)
      .required()
      .messages({
        'any.required':
          'WEBHOOK_ENCRYPTION_KEY is required in production. Generate with openssl rand -hex 32',
        'string.pattern.base':
          'WEBHOOK_ENCRYPTION_KEY must be 64 hex characters',
      }),
    otherwise: Joi.string()
      .pattern(/^[0-9a-fA-F]{64}$/)
      .allow('')
      .default('')
      .messages({
        'string.pattern.base':
          'WEBHOOK_ENCRYPTION_KEY must be 64 hex characters',
      }),
  }),
  INBOUND_WEBHOOK_ENCRYPTION_KEY: Joi.when('NODE_ENV', {
    is: 'production',
    then: Joi.string()
      .pattern(/^[0-9a-fA-F]{64}$/)
      .required()
      .messages({
        'any.required':
          'INBOUND_WEBHOOK_ENCRYPTION_KEY is required in production. Generate with openssl rand -hex 32',
        'string.pattern.base':
          'INBOUND_WEBHOOK_ENCRYPTION_KEY must be 64 hex characters',
      }),
    otherwise: Joi.string()
      .pattern(/^[0-9a-fA-F]{64}$/)
      .allow('')
      .default('')
      .messages({
        'string.pattern.base':
          'INBOUND_WEBHOOK_ENCRYPTION_KEY must be 64 hex characters',
      }),
  }),
  MAX_WEBHOOKS_PER_PROJECT: Joi.number().integer().min(1).default(10),
  INBOUND_WEBHOOK_MAX_PER_PROJECT: Joi.number().integer().min(1).default(100),
  // Seals the private halves of the token signing keys. Without it the
  // keys module stays off, which only development and tests allow.
  SIGNING_MASTER_KEY: Joi.when('NODE_ENV', {
    is: 'production',
    then: Joi.string().pattern(MASTER_KEY_PATTERN).required().messages({
      'any.required':
        'SIGNING_MASTER_KEY is required in production. Generate with openssl rand -base64 32',
      'string.pattern.base':
        'SIGNING_MASTER_KEY must be 32 random bytes in base64 (openssl rand -base64 32)',
    }),
    otherwise: Joi.string()
      .pattern(MASTER_KEY_PATTERN)
      .allow('')
      .default('')
      .messages({
        'string.pattern.base':
          'SIGNING_MASTER_KEY must be 32 random bytes in base64 (openssl rand -base64 32)',
      }),
  }),
  SIGNING_KEY_ROTATE_DAYS: Joi.number().integer().min(2).max(90).default(7),
  SIGNING_KEY_PUBLISH_AHEAD_HOURS: Joi.number()
    .integer()
    .min(1)
    .max(24)
    .default(24),
  SIGNING_KEY_KEEP_AFTER_HOURS: Joi.number()
    .integer()
    .min(1)
    .max(168)
    .default(24),
  REDIS_HOST: Joi.string().default('localhost'),
  REDIS_PORT: Joi.number().port().default(6379),
  REDIS_PASSWORD: Joi.string().allow('').default(''),
});
