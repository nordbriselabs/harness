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

### Grenze: Herkunft des Schlüssels wird nicht kryptografisch belegt

„Nur gerätegebunden“ prüft der Server über die Flags, die der Authenticator selbst meldet
(Backup-fähig / gesichert). Eine Attestierung wird angefragt, aber **nicht gegen
Hersteller-Zertifikate geprüft**:

- kein FIDO-Metadata-Service;
- keine Liste erlaubter Modelle (AAGUID);
- `none` und Selbst-Attestierung werden angenommen.

Ein Software-Authenticator, der sich als Einzelgerät ausgibt, kann sich deshalb registrieren.
Das gilt für den Owner und für eingeladene Personen. Der Schutz vor Phishing (Bindung an Origin
und RP-ID) bleibt davon unberührt.

Mitigation:

- Einladungslinks nur über einen sicheren Kanal weitergeben. Sie gelten einmal und nur
  30 Minuten.
- Die Schlüsselliste im Reiter „Sicherheit“ regelmäßig prüfen. Unbekannte Schlüssel sofort
  widerrufen.

Geplant als Ausbau: Attestierung gegen die Wurzelzertifikate von Yubico erzwingen. Das braucht
`SettingsService` aus der Bibliothek, der im aktuellen Bundle nicht exportiert ist.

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
- Ablauf der Sitzung, fehlender oder falscher CSRF-Token;
- Recovery mit und ohne Code;
- Zugriff ohne Anmeldung, Rollenrechte, Step-up für jede kritische Aktion.

Im Browser (Chromium mit virtuellem Authenticator über CDP) geprüft: Einrichtung mit zwei
Schlüsseln, Anmeldung, Step-up, Schlüsseltest.

**Nicht geprüft:** ein physischer YubiKey. Das ist in dieser Umgebung nicht möglich. Vor dem
ersten Server-Betrieb einmal mit beiden echten Schlüsseln durchspielen.
