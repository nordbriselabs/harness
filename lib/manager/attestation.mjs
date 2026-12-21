// @ts-check
/**
 * Hardware attestation of security keys at registration: is this key a genuine YubiKey?
 *
 * The cryptography is the library's (@simplewebauthn/server verifies the attestation signature,
 * the AAGUID extension of the certificate and the certificate path against the trust anchors set
 * here) and node:crypto's X509Certificate (a second, independent path check). Nothing is parsed
 * by hand.
 *
 * Policy "yubico" accepts a registration only if
 *   - the format is "packed" with a certificate chain (basic attestation; no self attestation,
 *     no "none": those prove nothing about the hardware),
 *   - the chain ends at a pinned Yubico anchor (lib/manager/yubico-anchors.mjs), every
 *     certificate currently valid,
 *   - the AAGUID is not zero and, when an allowlist is set, on it.
 * A software authenticator cannot pass: it has no private key certified by Yubico.
 */
import { X509Certificate } from 'node:crypto';
import { decodeAttestationObject, getCertificateInfo, SettingsService } from './vendor/simplewebauthn-server.mjs';
import { YUBICO_ANCHORS } from './yubico-anchors.mjs';

/**
 * Parses and checks the pinned anchors: each matches its fingerprint, each root signs itself and
 * each intermediate chains to a pinned root. Throws on any mismatch (fail closed).
 * @param {readonly { name: string, role: string, sha256: string, pem: string, fido?: boolean }[]} [list]
 * @returns {{ name: string, cert: X509Certificate, pem: string, fido: boolean }[]}
 */
export function loadAnchors(list = YUBICO_ANCHORS) {
  const all = list.map((a) => {
    const cert = new X509Certificate(a.pem);
    if (cert.fingerprint256 !== a.sha256) throw new Error(`trust anchor ${a.name}: fingerprint mismatch`);
    if (!cert.ca) throw new Error(`trust anchor ${a.name}: not a CA certificate`);
    return { ...a, cert };
  });
  /** @param {X509Certificate} c @param {number} depth @returns {boolean} */
  const toRoot = (c, depth) => {
    if (depth > 4) return false;
    for (const i of all) {
      if (!c.checkIssued(i.cert) || !c.verify(i.cert.publicKey)) continue;
      if (i.role === 'root') return i.cert.checkIssued(i.cert) && i.cert.verify(i.cert.publicKey);
      if (i.cert !== c && toRoot(i.cert, depth + 1)) return true;
    }
    return false;
  };
  for (const a of all) if (!toRoot(a.cert, 0)) throw new Error(`trust anchor ${a.name}: does not chain to a pinned root`);
  if (!all.some((a) => a.fido)) throw new Error('trust anchors: none is marked as a FIDO attestation CA');
  return all.map(({ name, cert, pem, fido }) => ({ name, cert, pem, fido: fido === true }));
}

/**
 * Does the attestation chain `x5c` (leaf first) end at one of `anchors`? Every certificate in the
 * path must be valid at `now`; the leaf must not be a CA.
 * @param {X509Certificate[]} x5c @param {{ name: string, cert: X509Certificate }[]} anchors @param {number} now
 * @returns {string | null} the anchor's name, or null
 */
export function anchorOf(x5c, anchors, now) {
  if (!x5c.length || x5c[0].ca) return null;
  // Only FIDO-specific CAs end a path (see yubico-anchors.mjs: the generic Yubico CAs also issue
  // PIV/OpenPGP attestation CAs).
  anchors = anchors.filter((a) => /** @type {any} */ (a).fido === true);
  const valid = (/** @type {X509Certificate} */ c) => Date.parse(c.validFrom) <= now && now <= Date.parse(c.validTo);
  let cur = x5c[0];
  const pool = x5c.slice(1);
  for (let depth = 0; depth < 5; depth++) {
    if (!valid(cur)) return null;
    for (const a of anchors) if (cur.checkIssued(a.cert) && cur.verify(a.cert.publicKey) && valid(a.cert)) return a.name;
    const next = pool.find((c) => c.ca && cur.checkIssued(c) && cur.verify(c.publicKey));
    if (!next) return null;
    cur = next;
  }
  return null;
}

/**
 * The attestation of a registration response, decoded by the library.
 * @param {any} response @returns {{ fmt: string, x5c: X509Certificate[] }}
 */
export function attestationOf(response) {
  const obj = decodeAttestationObject(Buffer.from(String(response?.response?.attestationObject ?? ''), 'base64url'));
  const x5c = obj.get('attStmt')?.get('x5c');
  return { fmt: String(obj.get('fmt')), x5c: Array.isArray(x5c) ? x5c.map((d) => new X509Certificate(Buffer.from(d))) : [] };
}

/** Hands the anchors to the library for its own path check (packed and fido-u2f). @param {{ pem: string }[]} anchors */
export function installAnchors(anchors) {
  const pems = anchors.map((a) => a.pem);
  SettingsService.setRootCertificates({ identifier: 'packed', certificates: pems });
  SettingsService.setRootCertificates({ identifier: 'fido-u2f', certificates: pems });
}

/**
 * The hardware check after the library verified the registration.
 * @param {{ fmt: string, x5c: X509Certificate[] }} att @param {string} aaguid
 * @param {{ anchors: { name: string, cert: X509Certificate }[], allowedAaguids: string[], now: number }} o
 * @returns {{ anchor: string, certSha256: string }}
 */
export function requireHardware(att, aaguid, o) {
  if (att.fmt !== 'packed') throw new Error(`this key sent no hardware attestation (format "${att.fmt}"); register a YubiKey and allow the browser to show the key's make and model`);
  if (!att.x5c.length) throw new Error('this key attested itself only (no certificate); software authenticators are not accepted, register a YubiKey');
  const anchor = anchorOf(att.x5c, o.anchors, o.now);
  if (!anchor) throw new Error('this key\'s attestation certificate is not from Yubico; only YubiKeys are accepted');
  const id = String(aaguid).toLowerCase();
  if (!id || /^[0-]+$/.test(id)) throw new Error('this key reports no model (AAGUID); it is not accepted');
  // The model must be certified, not only claimed: the certificate's id-fido-gen-ce-aaguid
  // extension (OCTET STRING of 16 bytes) must equal the AAGUID of the authenticator data.
  const ext = getCertificateInfo(new Uint8Array(att.x5c[0].raw)).parsedCertificate.tbsCertificate.extensions?.find((/** @type {any} */ e) => e.extnID === '1.3.6.1.4.1.45724.1.1.4');
  const v = ext ? Buffer.from(ext.extnValue.buffer) : null;
  if (!v || v.length !== 18 || v[0] !== 0x04 || v[1] !== 0x10 || v.subarray(2).toString('hex') !== id.replace(/-/g, '')) throw new Error('this key\'s attestation certificate does not certify its model (AAGUID extension missing or different); it is not accepted');
  if (o.allowedAaguids.length && !o.allowedAaguids.map((x) => x.toLowerCase()).includes(id)) throw new Error(`this YubiKey model (AAGUID ${id}) is not on the allowlist (manager.allowedAaguids)`);
  return { anchor, certSha256: att.x5c[0].fingerprint256 };
}
