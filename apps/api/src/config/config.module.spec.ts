import { configValidationSchema } from './config.validation';

describe('configuration validation', () => {
  const requiredConfig = {
    DATABASE_URL: 'postgresql://user:pass@localhost:5432/test',
    DISCORD_TOKEN: 'test-token',
    DISCORD_CLIENT_ID: '123456789012345678',
    DISCORD_CLIENT_SECRET: 'test-secret',
    MC_GUILD_ID: '123456789012345678',
    MC_EXECUTIVE_ROLE_ID: '123456789012345678',
    DISCORD_CALLBACK_URL: 'https://localhost/callback',
    WEBHOOK_ENCRYPTION_KEY: 'a'.repeat(64),
    INBOUND_WEBHOOK_ENCRYPTION_KEY: 'b'.repeat(64),
    SIGNING_MASTER_KEY: Buffer.alloc(32, 1).toString('base64'),
    BASE_URL: 'https://mcid.microclub.dz',
  };

  it('rejects SSO_COOKIE_DOMAIN in production with a migration explanation', () => {
    const { error } = configValidationSchema.validate({
      ...requiredConfig,
      NODE_ENV: 'production',
      SSO_COOKIE_DOMAIN: '.microclub.dz',
    });

    expect(error?.message).toContain('host-only');
    expect(error?.message).toContain('leak the member');
    expect(error?.message).toContain('LEGACY_SSO_COOKIE_DOMAIN');
  });

  it('accepts an empty SSO_COOKIE_DOMAIN as unset in production', () => {
    const { error } = configValidationSchema.validate({
      ...requiredConfig,
      NODE_ENV: 'production',
      SSO_COOKIE_DOMAIN: '',
    });

    expect(error).toBeUndefined();
  });

  it.each(['development', 'test'])(
    '%s accepts the old domain variable',
    (env) => {
      const { error } = configValidationSchema.validate({
        ...requiredConfig,
        NODE_ENV: env,
        SSO_COOKIE_DOMAIN: '.microclub.dz',
      });

      expect(error).toBeUndefined();
    },
  );

  it.each(['microclub.dz', '.microclub.dz', 'localhost', ''])(
    'accepts LEGACY_SSO_COOKIE_DOMAIN value %s',
    (domain) => {
      const { error } = configValidationSchema.validate({
        ...requiredConfig,
        NODE_ENV: 'production',
        LEGACY_SSO_COOKIE_DOMAIN: domain,
      });

      expect(error).toBeUndefined();
    },
  );

  it.each(['https://microclub.dz', 'microclub.dz:443', 'microclub.dz/path'])(
    'rejects invalid LEGACY_SSO_COOKIE_DOMAIN value %s',
    (domain) => {
      const { error } = configValidationSchema.validate({
        ...requiredConfig,
        NODE_ENV: 'production',
        LEGACY_SSO_COOKIE_DOMAIN: domain,
      });

      expect(error?.message).toContain('hostname');
    },
  );

  it.each([
    ['missing', undefined, 'SIGNING_MASTER_KEY is required in production'],
    ['malformed', 'not-a-key', 'SIGNING_MASTER_KEY must be 32 random bytes'],
  ])('rejects a %s SIGNING_MASTER_KEY in production', (_, key, message) => {
    const { error } = configValidationSchema.validate({
      ...requiredConfig,
      NODE_ENV: 'production',
      SIGNING_MASTER_KEY: key,
    });

    expect(error?.message).toContain(message);
  });

  it.each([
    ['missing', undefined, 'BASE_URL is required in production'],
    ['not a URL', 'mcid.microclub.dz', 'BASE_URL must be an http or https URL'],
    [
      'not http',
      'ftp://mcid.microclub.dz',
      'BASE_URL must be an http or https URL',
    ],
  ])('rejects a %s BASE_URL in production', (_, baseUrl, message) => {
    // It is the token issuer: a missing one would make the discovery
    // document name http://localhost:3000.
    const { error } = configValidationSchema.validate({
      ...requiredConfig,
      NODE_ENV: 'production',
      BASE_URL: baseUrl,
    });

    expect(error?.message).toContain(message);
  });

  it('accepts an https BASE_URL in production', () => {
    const { error } = configValidationSchema.validate({
      ...requiredConfig,
      NODE_ENV: 'production',
    });

    expect(error).toBeUndefined();
  });

  // The discovery document appends `/api` to BASE_URL: after a query or a
  // fragment it would land outside the path, and credentials in it would be
  // published to everyone.
  const QUERY_OR_FRAGMENT =
    'BASE_URL must have no query or fragment: MCID adds /api to it to name the token issuer';
  const CREDENTIALS =
    'BASE_URL must have no user or password: the discovery document that shows it is public';

  it.each([
    ['a query string', 'https://mcid.microclub.dz?x=1', QUERY_OR_FRAGMENT],
    ['an empty query', 'https://mcid.microclub.dz?', QUERY_OR_FRAGMENT],
    ['a fragment', 'https://mcid.microclub.dz#top', QUERY_OR_FRAGMENT],
    ['an empty fragment', 'https://mcid.microclub.dz#', QUERY_OR_FRAGMENT],
    ['a user and password', 'https://u:s3cr3t@mcid.microclub.dz', CREDENTIALS],
    ['a user', 'https://u@mcid.microclub.dz', CREDENTIALS],
    ['an empty user', 'https://@mcid.microclub.dz', CREDENTIALS],
  ])('rejects a BASE_URL with %s', (_, baseUrl, message) => {
    const { error } = configValidationSchema.validate({
      ...requiredConfig,
      NODE_ENV: 'production',
      BASE_URL: baseUrl,
    });

    expect(error?.message).toBe(message);
    expect(error?.message).not.toContain('s3cr3t');
  });

  it.each([
    'https://mcid.microclub.dz/',
    'https://microclub.dz/mcid',
    'https://microclub.dz/mcid/',
    'https://microclub.dz/team@club',
  ])('accepts the BASE_URL %s', (baseUrl) => {
    const { error } = configValidationSchema.validate({
      ...requiredConfig,
      NODE_ENV: 'production',
      BASE_URL: baseUrl,
    });

    expect(error).toBeUndefined();
  });

  // OpenID Connect requires an https issuer, and a project cannot reach an
  // issuer on the API's own loopback address.
  const HTTPS_ONLY =
    'BASE_URL must use https in production: it is the token issuer, and OpenID Connect requires an https issuer';
  const NOT_LOOPBACK =
    'BASE_URL must not be localhost or a loopback address in production: projects could not reach the token issuer';

  it.each([
    ['plain http', 'http://mcid.example', HTTPS_ONLY],
    ['http on localhost', 'http://localhost:3000', HTTPS_ONLY],
    ['https on localhost', 'https://localhost:3000', NOT_LOOPBACK],
    ['a .localhost name', 'https://mcid.localhost', NOT_LOOPBACK],
    // URL.hostname keeps a trailing dot, and RFC 6761 section 6.3 treats
    // localhost. and names under .localhost. as loopback too.
    ['localhost with a trailing dot', 'https://localhost.', NOT_LOOPBACK],
    [
      'a .localhost name with a trailing dot',
      'https://api.localhost.',
      NOT_LOOPBACK,
    ],
    ['LOCALHOST with a trailing dot', 'https://LOCALHOST.:8443', NOT_LOOPBACK],
    ['127.0.0.1', 'https://127.0.0.1', NOT_LOOPBACK],
    ['another 127 address', 'https://127.1.2.3:8443', NOT_LOOPBACK],
    ['the IPv6 loopback', 'https://[::1]:3000', NOT_LOOPBACK],
    ['0.0.0.0', 'https://0.0.0.0', NOT_LOOPBACK],
    ['the IPv6 unspecified address', 'https://[::]', NOT_LOOPBACK],
    ['IPv4-mapped 127.0.0.1', 'https://[::ffff:127.0.0.1]', NOT_LOOPBACK],
    ['IPv4-mapped 0.0.0.0', 'https://[::ffff:0.0.0.0]', NOT_LOOPBACK],
  ])('rejects %s as BASE_URL in production', (_, baseUrl, message) => {
    const { error } = configValidationSchema.validate({
      ...requiredConfig,
      NODE_ENV: 'production',
      BASE_URL: baseUrl,
    });

    expect(error?.message).toBe(message);
  });

  // ConfigModule validates with abortEarly off, which would also run the URL
  // checks on a value that is not a URL at all.
  it.each(['development', 'production'])(
    'reports a BASE_URL without a scheme once in %s',
    (env) => {
      const { error } = configValidationSchema.validate(
        { ...requiredConfig, NODE_ENV: env, BASE_URL: 'mcid.example' },
        { abortEarly: false },
      );

      expect(
        error?.details
          .filter((detail) => detail.path[0] === 'BASE_URL')
          .map((detail) => detail.message),
      ).toEqual(['BASE_URL must be an http or https URL']);
    },
  );

  it.each([
    ['development', 'http://localhost:3000'],
    ['test', 'http://localhost:3000'],
    ['development', 'http://127.0.0.1:3000'],
    ['development', 'http://mcid.example'],
  ])('%s accepts the BASE_URL %s', (env, baseUrl) => {
    const { error } = configValidationSchema.validate({
      ...requiredConfig,
      NODE_ENV: env,
      BASE_URL: baseUrl,
    });

    expect(error).toBeUndefined();
  });

  it('rejects a BASE_URL with a query outside production too', () => {
    const { error } = configValidationSchema.validate({
      ...requiredConfig,
      NODE_ENV: 'development',
      BASE_URL: 'http://localhost:3000?x=1',
    });

    expect(error?.message).toBe(QUERY_OR_FRAGMENT);
  });

  it.each(['development', 'test'])('%s does not need BASE_URL', (env) => {
    const { error } = configValidationSchema.validate({
      ...requiredConfig,
      NODE_ENV: env,
      BASE_URL: undefined,
    });

    expect(error).toBeUndefined();
  });
});
