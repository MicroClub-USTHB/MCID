import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  KeyObject,
  randomBytes,
  sign,
} from 'crypto';

/**
 * The key material behind MCID's signed tokens: ES256 (P-256) key pairs, their
 * JWK thumbprints, and sealing the private half under SIGNING_MASTER_KEY.
 *
 * Pure functions with no Nest or database dependency. Only KeysService calls
 * them, so private keys are opened in one place.
 */

export const SIGNING_ALG = 'ES256';

export interface PublicJwk {
  kty: 'EC';
  crv: 'P-256';
  x: string;
  y: string;
  kid: string;
  alg: typeof SIGNING_ALG;
  use: 'sig';
}

const SEAL_VERSION = 'v1';
const SEAL_CIPHER = 'aes-256-gcm';
const IV_BYTES = 12;
/** The full GCM tag. A shorter one would make a forged seal easier to find. */
const TAG_BYTES = 16;
/**
 * SIGNING_MASTER_KEY as `openssl rand -base64 32` prints it: 44 characters
 * ending in one `=`. The boot-time config check uses it too.
 */
export const MASTER_KEY_PATTERN = /^[A-Za-z0-9+/]{43}=$/;

/** Decodes SIGNING_MASTER_KEY, which must be 32 random bytes in base64. */
export function parseMasterKey(value: string): Buffer {
  if (!MASTER_KEY_PATTERN.test(value)) {
    throw new Error(
      'SIGNING_MASTER_KEY must be 32 random bytes in base64 (openssl rand -base64 32)',
    );
  }
  return Buffer.from(value, 'base64');
}

/**
 * Names a master key without revealing it, so each sealed key records which
 * master key sealed it and the master key can be rotated later.
 */
export function masterKeyId(master: Buffer): string {
  return createHash('sha256').update(master).digest('hex').slice(0, 16);
}

/** RFC 7638 thumbprint of an EC public key: SHA-256 over the canonical members. */
export function jwkThumbprint(jwk: {
  crv: string;
  kty: string;
  x: string;
  y: string;
}): string {
  const canonical = JSON.stringify({
    crv: jwk.crv,
    kty: jwk.kty,
    x: jwk.x,
    y: jwk.y,
  });
  return createHash('sha256').update(canonical).digest('base64url');
}

function publicJwkOf(key: KeyObject): Omit<PublicJwk, 'kid' | 'alg' | 'use'> {
  const jwk = createPublicKey(key).export({ format: 'jwk' });
  return {
    kty: 'EC',
    crv: 'P-256',
    x: jwk.x as string,
    y: jwk.y as string,
  };
}

/** A new ES256 key pair. Its kid is the thumbprint of its public half. */
export function generateSigningKey(): {
  kid: string;
  publicJwk: PublicJwk;
  privateKey: KeyObject;
} {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const bare = publicJwkOf(privateKey);
  const kid = jwkThumbprint(bare);
  return {
    kid,
    publicJwk: { ...bare, kid, alg: SIGNING_ALG, use: 'sig' },
    privateKey,
  };
}

/**
 * The additional data binds a sealed key to its row: a sealed value copied to
 * another kid fails to open.
 */
const additionalData = (kid: string) =>
  Buffer.from(`sealed:${SEAL_VERSION}:${kid}`, 'utf8');

/**
 * Encrypts the PKCS#8 private key with AES-256-GCM.
 * Format: `v1.<iv>.<auth tag>.<ciphertext>`, each part base64url.
 */
export function sealPrivateKey(
  privateKey: KeyObject,
  kid: string,
  master: Buffer,
): string {
  const der = privateKey.export({ format: 'der', type: 'pkcs8' });
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(SEAL_CIPHER, master, iv);
  cipher.setAAD(additionalData(kid));
  const ciphertext = Buffer.concat([cipher.update(der), cipher.final()]);
  der.fill(0);
  return [
    SEAL_VERSION,
    iv.toString('base64url'),
    cipher.getAuthTag().toString('base64url'),
    ciphertext.toString('base64url'),
  ].join('.');
}

/**
 * Decrypts a sealed private key and checks it is the key named by `kid`.
 * Any failure throws: a key that does not open cleanly is never used.
 */
export function openPrivateKey(
  sealed: string,
  kid: string,
  master: Buffer,
): KeyObject {
  const parts = sealed.split('.');
  if (parts.length !== 4 || parts[0] !== SEAL_VERSION) {
    throw new Error('Sealed signing key has an unknown format');
  }
  const [, iv, tag, ciphertext] = parts.map((part) =>
    Buffer.from(part, 'base64url'),
  );
  if (iv.length !== IV_BYTES) {
    throw new Error('Sealed signing key has an IV of the wrong length');
  }
  if (tag.length !== TAG_BYTES) {
    throw new Error(
      'Sealed signing key has an authentication tag of the wrong length',
    );
  }
  const decipher = createDecipheriv(SEAL_CIPHER, master, iv, {
    authTagLength: TAG_BYTES,
  });
  decipher.setAAD(additionalData(kid));
  decipher.setAuthTag(tag);
  const der = Buffer.concat([decipher.update(ciphertext), decipher.final()]);

  const privateKey = createPrivateKey({
    key: der,
    format: 'der',
    type: 'pkcs8',
  });
  der.fill(0);
  if (jwkThumbprint(publicJwkOf(privateKey)) !== kid) {
    throw new Error(`Sealed signing key does not match its kid ${kid}`);
  }
  return privateKey;
}

/** ES256 signature in the JOSE format (r || s, 64 bytes), as JWS requires. */
export function signEs256(privateKey: KeyObject, data: Buffer): Buffer {
  return sign('sha256', data, { key: privateKey, dsaEncoding: 'ieee-p1363' });
}
