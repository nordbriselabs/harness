# Vendored: @simplewebauthn/server

Die Zentrale prüft WebAuthn/FIDO2 mit einer etablierten, gepflegten Bibliothek statt mit eigener
Kryptografie: [`@simplewebauthn/server`](https://github.com/MasterKale/SimpleWebAuthn) 14.2.1
(MIT). Weil das Harness keine `package.json` hat und CI nichts installiert, liegt die Bibliothek
hier als **eine gebündelte ESM-Datei** vor.

| Datei | Inhalt |
|---|---|
| `simplewebauthn-server.mjs` | Bundle (esbuild 0.25.0, nicht minifiziert, lesbar) |
| `manifest.json` | SHA-256 des Bundles, alle 25 enthaltenen Pakete mit Version, Lizenz, npm-Integrity |
| `THIRD_PARTY_LICENSES.txt` | Lizenztexte aller enthaltenen Pakete |
| `webauthn-entry.mjs` | Was exportiert wird (nur die vier Zeremonie-Funktionen und Hilfen) |
| `webauthn-package.json`, `webauthn-package-lock.json` | Exakte Versionen für den Neubau |

- **Integrität:** `lib/manager/webauthn.test.mjs` prüft bei jedem Testlauf den SHA-256 gegen
  `manifest.json`.
- **Reproduzierbar:** `node scripts/vendor-webauthn.mjs --check` baut aus dem Lockfile neu und
  vergleicht Byte für Byte. Update: Versionen in `webauthn-package.json` ändern, Lockfile neu
  erzeugen, `node scripts/vendor-webauthn.mjs` ausführen, Review des Diffs, ADR 0001 ergänzen.
- **Kein Netz zur Laufzeit:** Das Bundle lädt nichts nach und telefoniert nicht nach Hause.
- **Nicht in Projekten:** `lib/manager/` wird von `bin/install.mjs` nie in Projekte kopiert.

Lizenzen: MIT, außer `asn1js` (BSD-3-Clause), `tslib` (0BSD) und `reflect-metadata` (Apache-2.0).
