// @ts-check
/**
 * A software FIDO2 authenticator for tests only. It builds registration and authentication
 * responses the way a hardware security key does (CBOR attestation object, COSE ES256 public key,
 * authenticator data with flags and signature counter, ECDSA P-256 signatures), so the server's
 * real WebAuthn verification can be exercised without a YubiKey. It is never used by the product.
 *
 * Knobs for negative tests: origin, rpId, user verification, backup flags, counter behaviour.
 */
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';

// --- minimal CBOR encoder (enough for attestation objects and COSE keys) ----------------------

/** @param {number} major @param {number} n */
function head(major, n) {
  const m = major << 5;
  if (n < 24) return Buffer.from([m | n]);
  if (n < 0x100) return Buffer.from([m | 24, n]);
  if (n < 0x10000) { const b = Buffer.alloc(3); b[0] = m | 25; b.writeUInt16BE(n, 1); return b; }
  const b = Buffer.alloc(5); b[0] = m | 26; b.writeUInt32BE(n, 1); return b;
}

/** @param {any} v @returns {Buffer} */
export function cbor(v) {
  if (typeof v === 'number') return v >= 0 ? head(0, v) : head(1, -1 - v);
  if (typeof v === 'string') { const b = Buffer.from(v, 'utf8'); return Buffer.concat([head(3, b.length), b]); }
  if (v instanceof Uint8Array) return Buffer.concat([head(2, v.length), Buffer.from(v)]);
  if (Array.isArray(v)) return Buffer.concat([head(4, v.length), ...v.map(cbor)]);
  if (v instanceof Map) return Buffer.concat([head(5, v.size), ...[...v].flatMap(([k, x]) => [cbor(k), cbor(x)])]);
  if (v && typeof v === 'object') return cbor(new Map(Object.entries(v)));
  throw new Error(`cbor: unsupported value ${typeof v}`);
}

const sha256 = (/** @type {Buffer | string} */ b) => createHash('sha256').update(b).digest();
const b64u = (/** @type {Buffer} */ b) => b.toString('base64url');

/**
 * @param {{ aaguid?: string, uv?: boolean, backupEligible?: boolean, backedUp?: boolean, counterStep?: number, fmt?: 'packed' | 'none' }} [opts]
 */
export function createSoftAuthenticator(opts = {}) {
  const aaguid = Buffer.from((opts.aaguid ?? 'cb69481e-8ff7-4039-93ec-0a2729a154a8').replace(/-/g, ''), 'hex'); // a YubiKey 5 AAGUID
  /** @type {Map<string, { privateKey: import('node:crypto').KeyObject, rpId: string, userHandle: Buffer, counter: number }>} */
  const creds = new Map();
  const state = { uv: opts.uv !== false, be: opts.backupEligible === true, bs: opts.backedUp === true, counterStep: opts.counterStep ?? 1, fmt: opts.fmt ?? 'packed' };

  function flags(/** @type {boolean} */ attested) {
    return 0x01 | (state.uv ? 0x04 : 0) | (state.be ? 0x08 : 0) | (state.bs ? 0x10 : 0) | (attested ? 0x40 : 0);
  }

  function clientData(/** @type {string} */ type, /** @type {string} */ challenge, /** @type {string} */ origin) {
    return Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }));
  }

  return {
    state,
    /** Credential ids (base64url) this authenticator holds. */
    get ids() { return [...creds.keys()]; },
    /** Sets the stored counter of a credential (to simulate a cloned key or a replay). */
    setCounter(/** @type {string} */ id, /** @type {number} */ n) { const c = creds.get(id); if (c) c.counter = n; },

    /**
     * navigator.credentials.create() for `options` (PublicKeyCredentialCreationOptionsJSON).
     * @param {any} options @param {{ origin: string, rpId?: string }} ctx
     */
    create(options, ctx) {
      const rpId = ctx.rpId ?? options.rp.id;
      const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
      const jwk = /** @type {any} */ (publicKey.export({ format: 'jwk' }));
      const cose = cbor(new Map([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x, 'base64url')], [-3, Buffer.from(jwk.y, 'base64url')]]));
      const credId = randomBytes(32);
      const id = b64u(credId);
      const counter = state.counterStep > 0 ? 1 : 0;
      creds.set(id, { privateKey, rpId, userHandle: Buffer.from(options.user.id, 'base64url'), counter });
      const cnt = Buffer.alloc(4); cnt.writeUInt32BE(counter);
      const idLen = Buffer.alloc(2); idLen.writeUInt16BE(credId.length);
      const authData = Buffer.concat([sha256(rpId), Buffer.from([flags(true)]), cnt, aaguid, idLen, credId, cose]);
      const cdj = clientData('webauthn.create', options.challenge, ctx.origin);
      const attStmt = state.fmt === 'none' ? {} : new Map(/** @type {[string, any][]} */ ([['alg', -7], ['sig', sign('sha256', Buffer.concat([authData, sha256(cdj)]), privateKey)]]));
      const attestationObject = cbor(new Map(/** @type {[string, any][]} */ ([['fmt', state.fmt], ['attStmt', attStmt], ['authData', authData]])));
      return {
        id, rawId: id, type: 'public-key', authenticatorAttachment: 'cross-platform', clientExtensionResults: {},
        response: { clientDataJSON: b64u(cdj), attestationObject: b64u(attestationObject), transports: ['usb', 'nfc'] },
      };
    },

    /**
     * navigator.credentials.get() for `options` (PublicKeyCredentialRequestOptionsJSON).
     * @param {any} options @param {{ origin: string, rpId?: string, credentialId?: string, keepCounter?: boolean }} ctx
     */
    get(options, ctx) {
      const allowed = (options.allowCredentials ?? []).map((/** @type {any} */ c) => c.id);
      const id = ctx.credentialId ?? allowed.find((/** @type {string} */ x) => creds.has(x));
      const c = id ? creds.get(id) : undefined;
      if (!id || !c) throw new Error('soft authenticator: no matching credential');
      const rpId = ctx.rpId ?? options.rpId;
      if (!ctx.keepCounter && state.counterStep > 0) c.counter += state.counterStep;
      const cnt = Buffer.alloc(4); cnt.writeUInt32BE(c.counter);
      const authData = Buffer.concat([sha256(rpId), Buffer.from([flags(false)]), cnt]);
      const cdj = clientData('webauthn.get', options.challenge, ctx.origin);
      const signature = sign('sha256', Buffer.concat([authData, sha256(cdj)]), c.privateKey);
      return {
        id, rawId: id, type: 'public-key', authenticatorAttachment: 'cross-platform', clientExtensionResults: {},
        response: { clientDataJSON: b64u(cdj), authenticatorData: b64u(authData), signature: b64u(signature), userHandle: b64u(c.userHandle) },
      };
    },
  };
}
