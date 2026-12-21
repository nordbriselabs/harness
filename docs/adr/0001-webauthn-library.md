# ADR 0001: WebAuthn-Bibliothek für den Admin-Login (vendored)

- Status: angenommen (Phase 2.1)
- Datum: 2026-12-20

## Kontext

Phase 2.1 verlangt einen verpflichtenden, phishing-resistenten Administrator-Login mit FIDO2/
WebAuthn (YubiKey), ausdrücklich mit einer etablierten, gepflegten Server-Bibliothek und ohne
selbst entwickelte Kryptografie. Das Harness hat bisher keine Laufzeit-Abhängigkeiten, keine
`package.json`, und CI (`self-test.yml`) installiert nichts.

## Entscheidung

`@simplewebauthn/server` 14.2.1 (MIT, Node ≥ 22, aktiv gepflegt, von der FIDO-Community breit
genutzt) wird als **reproduzierbares Einzeldatei-Bundle** unter `lib/manager/vendor/` eingecheckt.

- Die Bibliothek prüft Challenge, Origin, RP-ID, User Presence, User Verification, Signatur,
  Attestierung (packed, fido-u2f, tpm, android, apple, none) und den Signaturzähler.
- Eigener Code (`webauthn.mjs`) setzt nur Richtlinien darauf: Einmal-Zeremonien mit 2 Minuten
  Laufzeit, UV Pflicht, nur gerätegebundene Schlüssel, ES256/EdDSA, Sperr- und Zählerprüfung.
- Hardware-Attestierung (2026-12-21): das Bundle exportiert zusätzlich `SettingsService`, um
  die Yubico-Zertifikate als Vertrauensanker zu setzen, und `getCertificateInfo`, um die
  AAGUID-Erweiterung des Attestierungszertifikats zu lesen (`lib/manager/attestation.mjs`). Nur die
  Exporte kamen dazu, der Code der Bibliothek ist unverändert; neue SHA-256 im Manifest.
- Integrität: SHA-256 im Manifest, bei jedem Testlauf geprüft; Neubau per
  `scripts/vendor-webauthn.mjs --check` byte-genau reproduzierbar.

## Alternativen

- **Eigene Implementierung (CBOR, COSE, Attestierung):** verworfen, verletzt „keine selbst
  entwickelte Kryptografie“ und ist fehleranfällig.
- **`npm install` zur Laufzeit / package.json im Harness:** verworfen, CI installiert nichts, und
  jedes Projekt bekäme eine Abhängigkeit, die es nicht braucht.
- **`fido2-lib`:** weniger aktiv gepflegt, mehr Abhängigkeiten.

## Folgen

- 25 Pakete im Bundle (alle MIT bis auf asn1js BSD-3-Clause, tslib 0BSD, reflect-metadata
  Apache-2.0). Keines telefoniert nach Hause, keines kostet etwas.
- Sicherheitsupdates müssen aktiv nachgezogen werden: Dependabot sieht das Bundle nicht. Prüfen
  bei jedem SimpleWebAuthn-Release (Notiz in `docs/OPERATIONS.md`).
- `lib/manager/` wird nie in Projekte vendored; Projekte bleiben ohne Abhängigkeit.
- Braucht den `security-reviewer` (Regel für neue Laufzeit-Abhängigkeiten).
