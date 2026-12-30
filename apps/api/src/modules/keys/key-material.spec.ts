import { createPublicKey, randomBytes, verify } from 'crypto';
import {
  generateSigningKey,
  jwkThumbprint,
  masterKeyId,
  openPrivateKey,
  parseMasterKey,
  sealPrivateKey,
  signEs256,
} from './key-material';

const master = () => randomBytes(32);

describe('parseMasterKey', () => {
  it('accepts 32 random bytes in base64', () => {
    const raw = randomBytes(32);
    expect(parseMasterKey(raw.toString('base64')).equals(raw)).toBe(true);
  });

  it.each([
    ['empty', ''],
    ['too short', randomBytes(16).toString('base64')],
    ['too long', randomBytes(48).toString('base64')],
    ['hex instead of base64', randomBytes(32).toString('hex')],
    ['not base64', '!'.repeat(44)],
  ])('refuses %s', (_label, value) => {
    expect(() => parseMasterKey(value)).toThrow(/SIGNING_MASTER_KEY/);
  });
});

describe('masterKeyId', () => {
  it('is stable for one key and differs between keys', () => {
    const a = master();
    expect(masterKeyId(a)).toBe(masterKeyId(Buffer.from(a)));
    expect(masterKeyId(a)).not.toBe(masterKeyId(master()));
    expect(masterKeyId(a)).toMatch(/^[0-9a-f]{16}$/);
  });
});

describe('jwkThumbprint', () => {
  it('gives the published thumbprint of the RFC 7517 example EC key', () => {
    // The P-256 key of RFC 7517 Appendix A.1, whose RFC 7638 thumbprint is
    // the value below in jose and other JOSE libraries' test suites.
    const jwk = {
      kty: 'EC',
      crv: 'P-256',
      x: 'f83OJ3D2xF1Bg8vub9tLe1gHMzV76e8Tus9uPHvRVEU',
      y: 'x_FEzRu9m36HLN_tue659LNpXW6pCyStikYjKIWI5a0',
    };
    expect(jwkThumbprint(jwk)).toBe(
      'oKIywvGUpTVTyxMQ3bwIIeQUudfr_CkLMjCE19ECD-U',
    );
  });

  it('ignores members other than crv, kty, x and y', () => {
    const { publicJwk } = generateSigningKey();
    const { kid: _kid, alg: _alg, use: _use, ...bare } = publicJwk;
    expect(jwkThumbprint(publicJwk)).toBe(jwkThumbprint(bare));
  });
});

describe('generateSigningKey', () => {
  it('makes an ES256 key whose kid is the thumbprint of its public half', () => {
    const { kid, publicJwk } = generateSigningKey();
    expect(publicJwk).toMatchObject({
      kty: 'EC',
      crv: 'P-256',
      alg: 'ES256',
      use: 'sig',
      kid,
    });
    expect(kid).toBe(jwkThumbprint(publicJwk));
    expect(publicJwk).not.toHaveProperty('d');
  });

  it('makes a different key each time', () => {
    expect(generateSigningKey().kid).not.toBe(generateSigningKey().kid);
  });
});

describe('sealPrivateKey and openPrivateKey', () => {
  it('opens what it sealed, giving back the same key', () => {
    const key = master();
    const { kid, privateKey } = generateSigningKey();
    const sealed = sealPrivateKey(privateKey, kid, key);

    expect(sealed.startsWith('v1.')).toBe(true);
    const opened = openPrivateKey(sealed, kid, key);
    const data = Buffer.from('hello');
    const signature = signEs256(opened, data);
    expect(
      verify(
        'sha256',
        data,
        { key: createPublicKey(privateKey), dsaEncoding: 'ieee-p1363' },
        signature,
      ),
    ).toBe(true);
  });

  it('never leaves the private key readable in the sealed text', () => {
    const { kid, privateKey } = generateSigningKey();
    const der = privateKey.export({ format: 'der', type: 'pkcs8' });
    const sealed = sealPrivateKey(privateKey, kid, master());
    expect(sealed).not.toContain(der.toString('base64'));
    expect(sealed).not.toContain(der.toString('base64url'));
  });

  it('refuses the wrong master key', () => {
    const { kid, privateKey } = generateSigningKey();
    const sealed = sealPrivateKey(privateKey, kid, master());
    expect(() => openPrivateKey(sealed, kid, master())).toThrow();
  });

  it('refuses a sealed key moved to another kid (wrong additional data)', () => {
    const key = master();
    const a = generateSigningKey();
    const b = generateSigningKey();
    const sealedA = sealPrivateKey(a.privateKey, a.kid, key);
    expect(() => openPrivateKey(sealedA, b.kid, key)).toThrow();
  });

  it('refuses a tampered ciphertext', () => {
    const key = master();
    const { kid, privateKey } = generateSigningKey();
    const [version, iv, tag, ct] = sealPrivateKey(privateKey, kid, key).split(
      '.',
    );
    const bytes = Buffer.from(ct, 'base64url');
    bytes[0] ^= 0x01;
    const tampered = [version, iv, tag, bytes.toString('base64url')].join('.');
    expect(() => openPrivateKey(tampered, kid, key)).toThrow();
  });

  it('refuses a truncated authentication tag', () => {
    // Before Node 26, GCM accepts a tag cut to 4 bytes unless the tag length
    // is pinned, and the untouched ciphertext then opens.
    const key = master();
    const { kid, privateKey } = generateSigningKey();
    const [version, iv, tag, ct] = sealPrivateKey(privateKey, kid, key).split(
      '.',
    );
    const short = Buffer.from(tag, 'base64url').subarray(0, 4);
    const truncated = [version, iv, short.toString('base64url'), ct].join('.');
    expect(() => openPrivateKey(truncated, kid, key)).toThrow(
      /authentication tag of the wrong length/,
    );
  });

  it('refuses an IV that is not 12 bytes', () => {
    const key = master();
    const { kid, privateKey } = generateSigningKey();
    const [version, , tag, ct] = sealPrivateKey(privateKey, kid, key).split(
      '.',
    );
    const longIv = randomBytes(16).toString('base64url');
    const sealed = [version, longIv, tag, ct].join('.');
    expect(() => openPrivateKey(sealed, kid, key)).toThrow(
      /IV of the wrong length/,
    );
  });

  it('refuses a private key that does not match its kid', () => {
    // Sealed under the right additional data, but holding another key: a
    // mismatch must be an error, never a silent use.
    const key = master();
    const real = generateSigningKey();
    const other = generateSigningKey();
    const sealed = sealPrivateKey(other.privateKey, real.kid, key);
    expect(() => openPrivateKey(sealed, real.kid, key)).toThrow(
      /does not match/,
    );
  });

  it('refuses an unknown format version', () => {
    const key = master();
    const { kid, privateKey } = generateSigningKey();
    const sealed = sealPrivateKey(privateKey, kid, key).replace(/^v1\./, 'v2.');
    expect(() => openPrivateKey(sealed, kid, key)).toThrow(/format/);
  });
});
