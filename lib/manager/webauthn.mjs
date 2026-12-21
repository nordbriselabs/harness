// @ts-check
/**
 * WebAuthn / FIDO2 ceremonies of the Control Center, on the vendored @simplewebauthn/server
 * (lib/manager/vendor, see its README). No cryptography is implemented here: challenge
 * generation, attestation and assertion verification, origin, RP ID, user-presence,
 * user-verification and signature-counter checks are all the library's.
 *
 * What this module adds:
 * - ceremonies are server-side objects: a random id, the challenge, purpose, person and expiry
 *   (2 minutes). Every ceremony is used once, whatever the outcome (no replay of a challenge);
 * - policy: user verification (PIN or biometrics) and user presence (touch) are required at
 *   registration and at every sign-in; only device-bound credentials (hardware keys, backup
 *   flag not set) are accepted unless configured otherwise; supported algorithms are ES256 and
 *   EdDSA, what FIDO2 security keys offer;
 * - capability check at registration: what the authenticator actually reported (UV, backup
 *   state, attestation format, AAGUID, transports, signature counter) is recorded and checked
 *   against the policy; nothing is assumed beyond what it reported;
 * - sign-in allows only the person's active, non-revoked keys.
 */
import { generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse } from './vendor/simplewebauthn-server.mjs';
import { randomBytes, X509Certificate } from 'node:crypto';
import { attestationOf, installAnchors, loadAnchors, requireHardware } from './attestation.mjs';
import { activeCredentials, credentials, findCredential, markCredentialUsed } from './identity.mjs';

/** @typedef {import('./repository.mjs').Repository} Repository */

const CEREMONY_MS = 120_000;
const ALGORITHMS = [-7, -8]; // ES256, EdDSA
const hex = (/** @type {Uint8Array} */ b) => Buffer.from(b).toString('hex');
const b64urlToHex = (/** @type {string} */ s) => Buffer.from(String(s), 'base64url').toString('hex');
const hexToB64url = (/** @type {string} */ h) => Buffer.from(h, 'hex').toString('base64url');

/**
 * `attestationPolicy` "yubico" (default): a new key is accepted only with a Yubico-certified
 * hardware attestation (lib/manager/attestation.mjs). "any": attestation is recorded, not required
 * (development; never claim "YubiKeys only" with it). `trustAnchors` replaces the pinned Yubico
 * anchors: for tests with a test CA only, there is no setting or environment variable for it.
 * @param {{ repo: Repository, rpId: string, rpName?: string, origins: string[], requireDeviceBound?: boolean,
 *           attestation?: 'none' | 'direct', attestationPolicy?: 'yubico' | 'any', allowedAaguids?: string[],
 *           trustAnchors?: string[], now?: () => number }} o
 */
export function createWebAuthn(o) {
  if (!o.rpId || !Array.isArray(o.origins) || !o.origins.length) throw new Error('WebAuthn needs an RP ID and the exact allowed origins');
  const now = o.now ?? Date.now;
  const requireDeviceBound = o.requireDeviceBound !== false;
  const policy = o.attestationPolicy ?? 'yubico';
  if (!['yubico', 'any'].includes(policy)) throw new Error('attestationPolicy must be "yubico" or "any"');
  const anchors = o.trustAnchors
    ? o.trustAnchors.map((pem, i) => ({ name: `test anchor ${i + 1}`, cert: new X509Certificate(pem), pem, fido: true }))
    : loadAnchors();
  const allowedAaguids = o.allowedAaguids ?? [];
  /** @type {Map<string, { challenge: string, purpose: string, userId: string | null, credentialId?: string | null, sessionId?: string | null, client?: string, owner?: string, data?: any, expires: number }>} */
  const ceremonies = new Map();

  function sweep() { const t = now(); for (const [k, c] of ceremonies) if (c.expires < t) ceremonies.delete(k); }

  /**
   * Opens a ceremony. Anonymous ones (sign-in, keyed by client address) and session-bound ones
   * (step-up, new key, key test) have separate budgets, so a flood of anonymous sign-in starts
   * never blocks step-ups. Per client/session only the newest few stay open; past the global
   * anonymous cap the oldest anonymous one goes (nobody can lock everyone out).
   * @param {Omit<NonNullable<ReturnType<typeof ceremonies.get>>, 'expires'> & { client?: string }} c
   */
  function open(c) {
    sweep();
    const key = c.sessionId ? `s:${c.sessionId}` : `c:${c.client ?? '?'}`;
    const mine = [...ceremonies].filter(([, x]) => x.owner === key);
    while (mine.length >= 5) ceremonies.delete(/** @type {any} */ (mine.shift())[0]);
    const anon = c.sessionId ? [] : [...ceremonies].filter(([, x]) => x.owner?.startsWith('c:'));
    while (anon.length >= 1000) ceremonies.delete(/** @type {any} */ (anon.shift())[0]);
    if (ceremonies.size > 5000) throw new Error('too many open confirmations; try again in a minute');
    const id = randomBytes(16).toString('hex');
    ceremonies.set(id, { ...c, owner: key, expires: now() + CEREMONY_MS });
    return id;
  }

  /** Takes a ceremony out (single use). @param {unknown} id @param {string} purpose */
  function take(id, purpose) {
    sweep();
    const c = typeof id === 'string' ? ceremonies.get(id) : undefined;
    if (typeof id === 'string') ceremonies.delete(id);
    if (!c || c.purpose !== purpose) throw new Error('this sign-in attempt is unknown, used or expired; start again');
    return c;
  }

  return {
    rpId: o.rpId,
    origins: o.origins,
    /**
     * Options for registering a new key of `user`.
     * @param {{ user: any, purpose: string, sessionId?: string | null, data?: any }} a
     */
    async registrationOptions(a) {
      const exclude = activeCredentials(o.repo, a.user.id).map((c) => ({ id: hexToB64url(c.credentialIdHex), transports: c.transports }));
      const options = await generateRegistrationOptions({
        rpName: o.rpName ?? 'NORDbrise Control Center', rpID: o.rpId,
        userName: a.user.name, userDisplayName: a.user.name, userID: Buffer.from(a.user.handle, 'hex'),
        attestationType: o.attestation ?? 'direct', excludeCredentials: exclude,
        authenticatorSelection: { residentKey: 'discouraged', userVerification: 'required' },
        preferredAuthenticatorType: 'securityKey', supportedAlgorithmIDs: ALGORITHMS, timeout: CEREMONY_MS,
      });
      const ceremonyId = open({ challenge: options.challenge, purpose: a.purpose, userId: a.user.id, sessionId: a.sessionId ?? null, data: a.data });
      return { ceremonyId, options };
    },

    /**
     * Verifies a registration and checks the authenticator's reported capabilities.
     * @param {{ ceremonyId: unknown, purpose: string, response: any, sessionId?: string | null }} a
     * @returns {Promise<{ userId: string, data: any, credential: { credentialIdHex: string, publicKeyHex: string, counter: number, transports: string[], capabilities: Record<string, any> } }>}
     */
    async verifyRegistration(a) {
      const c = take(a.ceremonyId, a.purpose);
      if (c.sessionId && c.sessionId !== (a.sessionId ?? null)) throw new Error('this registration belongs to another session');
      installAnchors(policy === 'yubico' ? anchors : []); // global in the library: set for every registration
      const v = await verifyRegistrationResponse({ response: a.response, expectedChallenge: c.challenge, expectedOrigin: o.origins, expectedRPID: o.rpId, requireUserPresence: true, requireUserVerification: true, supportedAlgorithmIDs: ALGORITHMS })
        .catch((/** @type {any} */ e) => {
          // The library's own path check against the anchors failed first: say so plainly.
          if (policy === 'yubico' && /trust anchor|certificate path|not yet valid|has expired/i.test(String(e?.message))) throw new Error('this key\'s attestation certificate is not from Yubico; only YubiKeys are accepted');
          throw e;
        });
      if (!v.verified || !v.registrationInfo) throw new Error('the key could not be verified');
      const r = v.registrationInfo;
      const capabilities = {
        userVerified: r.userVerified === true,
        deviceType: r.credentialDeviceType, backedUp: r.credentialBackedUp === true,
        fmt: r.fmt, aaguid: r.aaguid, attestation: r.fmt === 'none' ? 'none' : 'unverified',
        counterSupported: r.credential.counter > 0,
        transports: Array.isArray(r.credential.transports) ? r.credential.transports : [],
        provider: r.passkeyProviderMetadata?.name ?? null,
      };
      if (policy === 'yubico') {
        const hw = requireHardware(attestationOf(a.response), r.aaguid, { anchors, allowedAaguids, now: now() });
        Object.assign(capabilities, { attestation: 'yubico-verified', attestationAnchor: hw.anchor, attestationCertSha256: hw.certSha256 });
      }
      // The library already required UP and UV; check what the policy needs on top.
      if (!capabilities.userVerified) throw new Error('the key did not verify the user (PIN); a key with user verification is required');
      if (requireDeviceBound && (capabilities.deviceType !== 'singleDevice' || capabilities.backedUp)) {
        throw new Error('synced passkeys are not accepted here: register a hardware security key (e.g. a YubiKey) whose private key never leaves the device');
      }
      return {
        userId: /** @type {string} */ (c.userId), data: c.data,
        credential: { credentialIdHex: b64urlToHex(r.credential.id), publicKeyHex: hex(r.credential.publicKey), counter: r.credential.counter, transports: capabilities.transports, capabilities },
      };
    },

    /**
     * Options for a sign-in or a confirmation. Only the person's active keys are allowed; with
     * `credentialId` only that one key (to test a backup key).
     * With `userId: null` the options name `decoyIds` instead: a sign-in for an unknown name looks
     * like one for a known name (no account enumeration) and can never succeed.
     * @param {{ userId: string | null, purpose: string, credentialId?: string | null, sessionId?: string | null, data?: any, decoyIds?: string[], client?: string }} a
     */
    async authenticationOptions(a) {
      if (a.userId === null) {
        const options = await generateAuthenticationOptions({ rpID: o.rpId, userVerification: 'required', timeout: CEREMONY_MS, allowCredentials: (a.decoyIds ?? []).map((id) => ({ id, transports: ['usb', 'nfc'] })) });
        return { ceremonyId: open({ challenge: options.challenge, purpose: a.purpose, userId: null, sessionId: a.sessionId ?? null, data: a.data, client: a.client }), options };
      }
      let keys = activeCredentials(o.repo, a.userId);
      if (a.credentialId) keys = keys.filter((k) => k.id === a.credentialId);
      if (!keys.length) throw new Error(a.credentialId ? 'that key is not an active key of this person' : 'no active hardware key is registered');
      keys = keys.slice(0, 20);
      const options = await generateAuthenticationOptions({ rpID: o.rpId, userVerification: 'required', timeout: CEREMONY_MS, allowCredentials: keys.map((k) => ({ id: hexToB64url(k.credentialIdHex), transports: k.transports })) });
      const ceremonyId = open({ challenge: options.challenge, purpose: a.purpose, userId: a.userId, credentialId: a.credentialId ?? null, sessionId: a.sessionId ?? null, data: a.data, client: a.client });
      return { ceremonyId, options };
    },

    /**
     * Verifies a sign-in or confirmation and advances the key's signature counter.
     * @param {{ ceremonyId: unknown, purpose: string, response: any, sessionId?: string | null, test?: boolean }} a
     * @returns {Promise<{ userId: string, keyId: string, data: any }>}
     */
    async verifyAuthentication(a) {
      const c = take(a.ceremonyId, a.purpose);
      if (c.sessionId && c.sessionId !== (a.sessionId ?? null)) throw new Error('this confirmation belongs to another session');
      const idHex = b64urlToHex(a.response?.id ?? '');
      const key = findCredential(o.repo, idHex);
      if (!key || key.revokedAt || !c.userId || key.userId !== c.userId || (c.credentialId && key.id !== c.credentialId)) throw new Error('this key is not registered, was revoked or belongs to someone else');
      const v = await verifyAuthenticationResponse({
        response: a.response, expectedChallenge: c.challenge, expectedOrigin: o.origins, expectedRPID: o.rpId, requireUserVerification: true,
        credential: { id: hexToB64url(key.credentialIdHex), publicKey: Buffer.from(key.publicKeyHex, 'hex'), counter: key.counter, transports: key.transports },
      });
      if (!v.verified) throw new Error('the signature of the key is not valid');
      if (!v.authenticationInfo.userVerified) throw new Error('the key did not verify the user (PIN)');
      if (requireDeviceBound && v.authenticationInfo.credentialBackedUp) throw new Error('this key now reports a synced credential; it is not accepted');
      // Store the counter before anyone can use the same assertion again.
      const fresh = credentials(o.repo).get(key.id);
      if (!fresh || fresh.revokedAt) throw new Error('this key was revoked meanwhile');
      if ((v.authenticationInfo.newCounter > 0 || fresh.counter > 0) && v.authenticationInfo.newCounter <= fresh.counter) throw new Error('signature counter did not increase (cloned key or replay)');
      markCredentialUsed(o.repo, key.id, { counter: v.authenticationInfo.newCounter, test: a.test });
      return { userId: key.userId, keyId: key.id, data: c.data };
    },

    /** For tests and diagnostics. */
    get openCeremonies() { sweep(); return ceremonies.size; },
  };
}

/** @typedef {ReturnType<typeof createWebAuthn>} WebAuthn */
