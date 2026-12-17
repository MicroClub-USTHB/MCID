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
});
