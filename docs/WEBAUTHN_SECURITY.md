# Anmeldung mit Hardware-Schlüssel (YubiKey / FIDO2)

Das Control Center hat **nur** eine Anmeldung: WebAuthn mit einem Hardware-Schlüssel, mit PIN
(User Verification) und Berührung (User Presence). Es gibt kein Passwort, auch nicht als
Ausweichweg. Bei einem YubiKey verlässt der private Schlüssel das Gerät nie; der Server
speichert nur den öffentlichen Schlüssel. Ob ein registrierter Schlüssel wirklich Hardware
ist, prüft der Server nur über die Angaben des Authenticators (Grenze siehe Abschnitt 1).

## 1. Bibliothek und Prüfungen

- **Bibliothek:** `@simplewebauthn/server` 14.2.1, eingecheckt als reproduzierbares Bundle
  (ADR `docs/adr/0001-webauthn-library.md`). Keine selbst entwickelte Kryptografie.
- **Was die Bibliothek prüft:**
  - Challenge, Origin und RP-ID-Hash;
  - User-Presence- und User-Verification-Flag;
  - Signatur, Attestierung und Signaturzähler.
- **Unsere Richtlinien darüber** (`lib/manager/webauthn.mjs`):
  - Jede Zeremonie (Registrierung, Anmeldung, Bestätigung) hat eine eigene Challenge. Sie ist
    2 Minuten gültig und **genau einmal** benutzbar. Ein Replay derselben Antwort wird
    abgewiesen.
  - `userVerification: required`: ohne PIN keine Anmeldung.
  - Nur **gerätegebundene** Schlüssel. Synchronisierte Passkeys (`backedUp`) werden bei
    Registrierung und Anmeldung abgelehnt.
  - Algorithmen ES256 und EdDSA.
  - Der Signaturzähler wird gespeichert, bevor die Anmeldung gilt. Ein Rücksprung wird abgelehnt.
  - Widerrufene Schlüssel werden nicht akzeptiert.
- **RP-ID und Origin:**
  - Lokal: RP-ID `localhost`, Origin `http://localhost:<port>`.
  - Auf dem Server: RP-ID = Host aus `NORDBRISE_PUBLIC_ORIGIN`, Origin genau diese
    `https://`-Adresse.
  - Anfragen mit anderem Host bekommen 421, Antworten mit anderem Origin werden abgelehnt.
- **Kein Ausspähen von Namen:** Für unbekannte Namen liefert die Anmeldung stabile
  Schein-Schlüssel-IDs. Unbekannte und bekannte Namen sehen gleich aus.

### Herkunft des Schlüssels: Yubico-Attestierung (Standard)

Neue Schlüssel werden nur angenommen, wenn sie eine **Hardware-Attestierung von Yubico**
vorlegen (`manager.attestationPolicy: "yubico"`, Standard). Geprüft wird bei der Registrierung:

- Format `packed` mit Zertifikatskette (Basic Attestation). `none` und Selbst-Attestierung
  werden abgelehnt: sie belegen nichts über die Hardware.
- Die Kette endet bei einer fest eingebauten **FIDO-CA** von Yubico (U2F Root, FIDO Root, FIDO
  Attestation A 1/B 1/B2 1; `lib/manager/yubico-anchors.mjs`), jedes Zertifikat ist gerade gültig,
  das Blatt ist keine CA. Die allgemeine „Attestation Root 1“ und ihre Intermediates reichen
  nicht: Sie beglaubigen auch PIV- und OpenPGP-Attestierungs-CAs, deren Schlüssel auf einem echten
  YubiKey beliebige Daten signieren könnten.
  Das prüfen zwei Stellen unabhängig: die Bibliothek (`SettingsService.setRootCertificates`) und
  `lib/manager/attestation.mjs` mit `node:crypto`.
- Das Zertifikat **muss** die AAGUID-Erweiterung (`1.3.6.1.4.1.45724.1.1.4`) tragen, und sie
  muss gleich der AAGUID des Schlüssels sein; die AAGUID ist nicht null. Ohne die Erweiterung
  wäre das Modell nur behauptet (die Bibliothek allein lässt das zu).
- Optional: nur bestimmte Modelle (`manager.allowedAaguids`, Liste von AAGUIDs). Leer = jedes
  YubiKey-Modell mit gültiger Yubico-Kette.
- Weiterhin Pflicht: PIN (User Verification), Berührung (User Presence), gerätegebunden.

Ein Software-Authenticator kann das nicht erfüllen: ihm fehlt ein privater Schlüssel, den Yubico
zertifiziert hat. Kein Passwort-Weg, Phishing-Schutz (Origin, RP-ID) und Recovery bleiben wie
beschrieben.

**Eingebaute Zertifikate** (Quelle: developers.yubico.com/PKI, Stand Commit `b665fa4` im Repo
`Yubico/developers.yubico.com`). Der Owner prüft die SHA-256-Fingerprints einmal selbst gegen
https://developers.yubico.com/PKI/:

| Zertifikat | SHA-256 |
|---|---|
| Yubico U2F Root CA Serial 457200631 | `0F:A1:38:6F:80:EB:87:13:26:3A:E5:C1:D8:4D:EB:45:5B:DF:08:AE:A5:0A:B0:55:03:CE:FE:E8:2B:09:2D:42` |
| Yubico FIDO Root CA Serial 450203556 | `35:F1:A5:4B:35:3B:FB:71:1E:6D:42:AD:BE:B7:6C:0E:9D:EA:D0:95:01:8E:6A:94:78:3B:A2:19:2F:D6:FA:AD` |
| Yubico Attestation Root 1 | `62:76:0C:6A:6E:F9:16:79:F4:54:C8:90:2B:80:FD:00:98:25:B3:F2:5D:A9:0F:1F:BA:CE:2E:C6:58:6C:D5:A8` |
| + 5 Zwischenzertifikate (Intermediate A 1/B 1, FIDO Attestation A 1/B 1/B2 1) | siehe `yubico-anchors.mjs` |

Beim Start werden Fingerprints und Ketten geprüft; passt etwas nicht, startet die
WebAuthn-Prüfung nicht (fail closed).

**Grenzen, offen dokumentiert:**

- **Nicht mit echten YubiKeys getestet.** Die Tests nutzen eine Test-CA und einen
  Software-Authenticator. Ob beide vorhandenen YubiKeys die Prüfung bestehen, zeigt erst der
  Test in `docs/TEST_PLANS.md` (Abschnitt YubiKey). Bis dahin gilt die Aussage „nur YubiKeys“
  als **nicht nachgewiesen**.
- Der Browser muss die Attestierung durchreichen. Chrome/Edge/Firefox fragen dafür nach
  („Marke und Modell des Schlüssels anzeigen?“) — das muss erlaubt werden, sonst kommt `none`
  an und die Registrierung wird abgelehnt.
- Kein FIDO-Metadata-Service (keine Live-Abfrage, keine Sperrlisten für kompromittierte
  Modelle). Eine Batch-Attestierung belegt das Modell, nicht das einzelne Gerät.
- **Alte Schlüssel:** Schlüssel, die vor dieser Prüfung registriert wurden, gelten weiter, damit
  sich niemand aussperrt. Sie stehen im Reiter „Sicherheit“ als „Hardware NICHT geprüft –
  ersetzen“, und `self-check` meldet sie. Vorgehen: zwei YubiKeys neu registrieren, Anmeldung
  mit beiden testen, dann die alten widerrufen.
- `attestationPolicy: "any"` schaltet die Prüfung ab (nur für Tests/Notfall); `self-check`
  meldet das als Fehler.

## 2. Schlüsselverwaltung

- Bei der Einrichtung werden **zwei** Schlüssel verlangt: Haupt- und Backup-Schlüssel. Danach
  erscheinen 10 Recovery-Codes, genau einmal.
- Jeder Schlüssel hat einen Namen, Registrierungsdatum und „zuletzt benutzt“. Jeder ist einzeln
  umbenennbar und widerrufbar (Reiter „Sicherheit“).
- **Backup testen:** „Testen“ bei einem Schlüssel startet eine Bestätigung nur mit genau diesem
  Schlüssel. Das Ergebnis steht im Audit.
- **Neuer Schlüssel** und **Schlüssel widerrufen** sind kritische Aktionen. Sie brauchen eine
  frische Bestätigung mit einem bereits registrierten Schlüssel (Re-Authentifizierung).
- Der letzte aktive Schlüssel einer Person kann nicht widerrufen werden; vorher muss ein
  Ersatz registriert sein. Der einzige andere Weg ist Recovery (`docs/RECOVERY.md`).

## 3. Sitzungen

| Eigenschaft | Umsetzung |
|---|---|
| Cookie | Zufälliger 256-Bit-Token, `HttpOnly`, `SameSite=Strict`, `Path=/`. Auf dem Server zusätzlich `Secure` und Präfix `__Host-` (keine Domain, nicht von Subdomains setzbar). |
| Speicherung | Nur der SHA-256-Hash im Speicher. Ein Neustart beendet alle Sitzungen. |
| CSRF | Jeder POST braucht den Header `x-csrf-token` mit dem Token der Sitzung. Zusätzlich gelten `SameSite=Strict` sowie Origin- und `Sec-Fetch-Site`-Prüfung. |
| Rotation | Jede Anmeldung erzeugt eine neue Sitzung. Jede Bestätigung (Step-up) tauscht den Token. |
| Ablauf | Nach Leerlauf 30 min und absolut nach 12 h (`manager.sessionIdleMinutes`, `sessionMaxHours`). |
| Widerruf | Abmelden und „Andere eigene Sitzungen beenden“ gehen ohne Bestätigung (sie nehmen nur Zugang weg). Sitzungen anderer Personen widerrufen ist eine kritische Aktion (Owner, mit Schlüssel). Höchstens 10 Sitzungen je Person; die älteste fällt weg. |
| Drosselung | Fehlgeschlagene Anmeldungen je Adresse: 5 frei, dann 30 s, verdoppelt bis 15 min. Es gibt keine globale Sperre, damit niemand den Owner aussperren kann. |
| Sonstige Header | strenge CSP ohne Inline-Skript, `X-Frame-Options: DENY`, HSTS im Server-Modus, `Referrer-Policy: no-referrer`. |

## 4. Bestätigung kritischer Aktionen (Step-up)

Diese Aktionen brauchen die Owner-Rolle **und** eine frische WebAuthn-Bestätigung, die an genau
diese Aktion gebunden ist. Wo es ein Ziel gibt, gilt sie auch nur für genau dieses Ziel: diese
Freigabe, diese Person, diesen Schlüssel, diesen Runner, dieses Projekt, diese Sitzung. Die
Bestätigung gilt 2 Minuten und genau einmal:

| Aktion | Bedeutung |
|---|---|
| `key.register` / `key.revoke` | Hardware-Schlüssel registrieren / widerrufen |
| `user.create` / `user.change` | Benutzer anlegen, Rolle oder Status ändern |
| `secret.set` | Provider-Zugang oder API-Schlüssel setzen, ändern oder löschen |
| `security.change` | Sicherheitseinstellungen, Cloud-Einstellungen |
| `runner.register` / `runner.revoke` | Runner anlegen / widerrufen |
| `cost.change` | Kostenlimits ändern |
| `project.remove` | Projekt entfernen |
| `approval.critical` | Kritische Freigabe: destruktiv, kostenpflichtig, Git-Merge, Cloud-Lauf |
| `session.revoke` | Sitzungen widerrufen |
| `recovery.codes` | Neue Recovery-Codes erzeugen |

Der Ablauf in der Oberfläche: Die erste Anfrage bekommt 403 „Bestätigung nötig“, die Oberfläche
fragt den Schlüssel ab und wiederholt die Anfrage. Ein Agent-Job braucht **keinen** Schlüssel;
bestätigt wird die Freigabe durch den Menschen.

## 5. Rollen

Alle Prüfungen laufen auf dem Server (`can()` in `lib/manager/identity.mjs`). Die Oberfläche
blendet nur aus, was ohnehin abgelehnt würde.

| Recht | Owner | Projektmanager | Operator | Nur lesen |
|---|---|---|---|---|
| Ansehen | ✓ | ✓ (eigene Projekte) | ✓ (eigene Projekte) | ✓ (eigene Projekte) |
| Eigene Schlüssel verwalten | ✓ | ✓ | ✓ | ✓ |
| Chat, Aufgaben steuern, Gedächtnis schreiben | ✓ | ✓ | ✓ | – |
| Freigaben entscheiden | ✓ | ✓ | – | – |
| Projekte verwalten, Provider prüfen | ✓ | ✓ | – | – |
| Cloud-Aufgaben anfragen | ✓ | ✓ | – | – |
| Kritische Freigaben, Benutzer, Zugänge, Runner, Kosten, Sicherheit | ✓ (mit Schlüssel) | – | – | – |

Personen, die nicht Owner sind, können auf einzelne Projekte beschränkt werden. Dann sehen und
steuern sie nur diese Projekte: Übersicht, Aufgaben, Freigaben, Gedächtnis, Protokoll (nur mit
Projektfilter), Benachrichtigungen und Cloud-Aufgaben werden auf dem Server gefiltert. Alles, was
mehrere Projekte umfasst, bleibt Personen ohne Beschränkung vorbehalten: Chat, „Alles stoppen“,
neue Projekte, globales Gedächtnis, Gespräche, ungefiltertes Protokoll und Freigaben zwischen
Projekten. Neue Personen
werden vom Owner eingeladen (Einladungslink, einmalig). Sie registrieren dabei ihre eigenen
Schlüssel.

## 6. Audit

Sicherheitsereignisse stehen im Audit-Log (Reiter „Protokoll“, Filter `security.`), unter
anderem:

- `security.login`, `security.login.failed`, `security.logout`, `security.session.revoked`
- `security.key.registered`, `security.key.rejected`, `security.key.renamed`,
  `security.key.revoked`, `security.key.tested`, `security.key.test_failed`
- `security.stepup`, `security.stepup.failed`, `security.critical`, `security.denied`
- `security.user.created`, `security.user.changed`
- `security.enrollment.started`, `security.enrollment.failed`
- `security.recovery.used`, `security.recovery.failed`, `security.recovery.codes_created`
- `security.secret.set`, `security.secret.removed`
- `security.runner.issued`, `security.runner.registered`, `security.runner.auth_failed`,
  `security.runner.revoked`
- `security.cloud.settings`

Werte von Zugängen erscheinen nie im Audit.

## 7. Getestet

`lib/manager/webauthn.test.mjs` und `lib/manager/auth-http.test.mjs` laufen mit einem
Software-Authenticator (`lib/testing/soft-authenticator.mjs`). Er erzeugt echte
P-256-Signaturen und echte Attestierungen; die Prüfung macht die echte Bibliothek.

Abgedeckt:

- Anmeldung mit Haupt- und Backup-Schlüssel;
- falscher Origin, falsche RP-ID, fehlende User Verification, manipulierte Signatur;
- Wiederverwendung einer Challenge, Replay einer Antwort, Rücksprung des Zählers;
- widerrufener Schlüssel, synchronisierter Passkey;
- Attestierung: fremde CA, Selbst-Attestierung, `none`, falsches Modell im Zertifikat, AAGUID null,
  Modell nicht auf der Liste, abgelaufene Kette, manipulierte Fingerprint-Liste;
- Ablauf der Sitzung, fehlender oder falscher CSRF-Token;
- Recovery mit und ohne Code;
- Zugriff ohne Anmeldung, Rollenrechte, Step-up für jede kritische Aktion.

Im Browser (Chromium mit virtuellem Authenticator über CDP) geprüft: Einrichtung mit zwei
Schlüsseln, Anmeldung, Step-up, Schlüsseltest.

**Nicht geprüft:** ein physischer YubiKey. Das ist in dieser Umgebung nicht möglich. Vor dem
ersten Server-Betrieb einmal mit beiden echten Schlüsseln durchspielen.
