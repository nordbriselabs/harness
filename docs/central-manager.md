# Phase 2: NORDbrise Zentrale (Central AI Manager)

- Datum: 2026-12-20
- Status: umgesetzt auf `claude/focused-fermat-a4cov0`, wartet auf Review durch den Gründer
- Code: `lib/manager/`, `bin/manager.mjs`, `specialists/`, `lib/providers/codex-cli.mjs`
- Grundsatz: **NORDbrise ist die Plattform. Claude, GPT, Grok, Gemini und andere Modelle sind
  austauschbare Ausführungs-Provider.**

Die Zentrale ist dein lokales Werkzeug, um mehrere Projekte über ein Gespräch zu steuern. Du
schreibst „Prüfe alle meine Projekte und finde die größten technischen Risiken“; die Zentrale legt
ein Ziel an, je Projekt plant ein Projektmanager die Arbeit, Spezialisten arbeiten im jeweiligen
Projekt-Sandbox, jedes Ergebnis wird gegen die Dateien geprüft, und am Ende steht **ein** Bericht.

## 1. Architekturbewertung (vor dem Bau)

**Ausgangslage Phase 1.** Das Harness hat eine providerunabhängige KI-Schicht (`docs/ai-layer.md`):
Provider-Adapter, Router mit Policy, generische Agent-Laufzeit mit JSON-Aktionsprotokoll,
Werkzeuge mit Guard (`hooks/guard.mjs`), Sandbox und Audit, eine lokale Ablage und das Control
Center für **ein** Projekt. Was fehlte: mehrere Projekte, eine Aufgabenhierarchie, Freigaben,
Gedächtnis, Projektrechte, Anmeldung, Runner.

**Entscheidungen.**

| Frage | Entscheidung | Grund |
|---|---|---|
| Phase 1 umbauen? | Nein. Die Zentrale **benutzt** Router, Laufzeit, Werkzeuge, Guard, Policy und Ablage unverändert. | Funktioniert und ist getestet; kein Umbau ohne Grund. |
| Datenbank? | Nein. Eine JSON-Datei je Datensatz (0600, Ordner 0700), atomar geschrieben, mit Sperre und Versionen; Audit als JSONL. | Keine Abhängigkeit, kein Dienst, lesbar, sicherbar. |
| Wo liegt der Zustand? | `~/.nordbrise-harness/central` (oder `NORDBRISE_MANAGER_DIR`), nie in einem Projekt. | Projekte bleiben sauber; Rechte liegen beim Gründer. |
| Wer darf Aufgaben anlegen? | Nur du (Chat, UI, CLI) und die Registry-Metadaten. Berichte von Spezialisten sind **Daten**. | Prompt-Injection aus Projektdateien kann nichts auslösen. |
| Welche KI-Konfiguration gilt? | Schnittmenge aus zentraler und Projekt-Konfiguration. | Ein Projekt kann nur einschränken, nie erweitern. |
| Netzwerk für Spezialisten? | In Phase 2 immer verboten. | Harte Grenze 2; kein sicherer Weg ohne Ende-zu-Ende-Modell. |
| Codex? | Optional, aus, nur mit ChatGPT-Abo-Login, nur als reines Modell (ohne eigene Werkzeuge). | Offiziell unterstützter Weg; kein stiller Wechsel zu API-Kosten. |
| Entfernte Ausführung? | Nur Schnittstelle (`createRemoteRunner` lehnt alles ab). | Kein unsicherer Fernzugriff; Phase 3. |
| Autonome Läufe? | Die Zentrale startet nicht bei `HARNESS_AUTONOMOUS=1`. | Sie ist dein Werkzeug, kein Agent. |
| „Erledigt“? | Nur mit Prüfung (`verification.status = verified`) und Belegen. | Nichts gilt als fertig, was nicht geprüft ist. |

**Plan (so umgesetzt).** 1. Datenebene (Repository, Aufgaben, Freigaben, Gedächtnis, Registry,
Rechte). 2. Spezialisten, Prüfung, Runner, Konten, Codex-Adapter. 3. Projektmanager, Interpreter,
Zentrale, Scheduler, Integrationstests. 4. Anmeldung, Server, Oberfläche, CLI. 5. Dokumentation,
volle Testsuite, unabhängiges Review, PR.

## 2. Architektur

```
Du ── Control Center (127.0.0.1, Login)  /  bin/manager.mjs
            │
Zentrale    central.mjs: versteht die Anfrage (Modell oder Regel-Parser), legt Ziel + Projektaufgaben an,
            │            fasst verifizierte Ergebnisse zu EINEM Bericht zusammen
Scheduler   scheduler.mjs: Freigaben abgleichen, Wiederanlauf, Abhängigkeiten, Limits, Leases
            │
Projekt-    project-manager.mjs (je Projekt): Kontext laden → planen → an Spezialisten verteilen →
manager     Freigaben anfordern → Ergebnisse sammeln → Projektgedächtnis → Projektbericht
            │
Runner      runners.mjs: lokal (jetzt) · entfernt (Schnittstelle für Phase 3, nimmt nichts an)
            │
Spezialist  execution.mjs: Route wählen → runAgent (Phase 1) → Bericht parsen → Checks → verify.mjs
            │
Werkzeuge   permissions.mjs: Projektrechte + Spezialistenrechte + Freigaben → lib/tools.mjs → Guard + Sandbox + Audit
            │
Provider    lib/providers/: claude-cli · codex-cli (optional) · anthropic · openai-compatible · gemini · ollama
```

Querschnitt: `repository.mjs` (Ablage, Schwärzung), `registry.mjs` (Projekte, Rechte),
`approvals.mjs`, `memory.mjs`, `settings.mjs` (Grenzen, Schnittmengen-Policy), `accounts.mjs`
(Anmeldestatus), `identity.mjs` + `webauthn.mjs` + `sessions.mjs` + `server.mjs` + `ui.mjs`
(Control Center mit Hardware-Schlüssel-Anmeldung, seit Phase 2.1; siehe `docs/WEBAUTHN_SECURITY.md`).

### Aufgabenhierarchie und Zustände

Ziel (`objective`) → Projektaufgabe (`project`, je Projekt) → Teilaufgabe (`subtask`, je
Spezialist) → Ausführung (`executions`-Datensatz mit allen Werkzeugaufrufen).

Zustände: `pending`, `planned`, `waiting_for_approval`, `queued`, `running`, `blocked`, `failed`,
`completed`, `cancelled`. Erlaubte Übergänge stehen in `tasks.mjs` (`TRANSITIONS`); jeder
Übergang schreibt einen Audit-Eintrag, dessen ID in der Historie der Aufgabe steht. `completed`
verlangt eine bestandene Prüfung mit Belegen. Abhängigkeiten werden beim Anlegen auf Zyklen
geprüft; eine gescheiterte Abhängigkeit bricht die abhängige Aufgabe mit Begründung ab.

Grenzen: höchstens `maxConcurrentTasks` (1–3, Standard 2) gleichzeitig, je Projekt
`maxConcurrentPerProject` und `managerConfig.maxConcurrent`, je Runner seine Kapazität. Laufende
Aufgaben haben eine Lease; nach einem Absturz oder Neustart werden sie wieder eingereiht
(höchstens `maxAttempts` Versuche).

### Ablauf einer Anfrage

1. Du schreibst im Chat. Die Zentrale versteht die Anfrage mit einem Modell (nur Registry-Metadaten
   im Prompt, keine Projektdateien) oder mit dem Regel-Parser. Unklar? Sie fragt nach.
2. Sie legt das Ziel an und je aktivem Projekt eine Projektaufgabe. Pausierte Projekte nennt sie.
3. Der Projektmanager lädt Projektanweisungen (`CLAUDE.md`, `AGENTS.md` …), Projektgedächtnis,
   Zustand (Dateien, Sprachen, Git-Branch) und offene Aufgaben.
4. Er plant nach Vorlage (Analyse: Architekt, Security-Reviewer, Testing; Verbesserung:
   Developer, danach Code-Reviewer und Testing; …) und legt Teilaufgaben an.
5. Braucht ein Spezialist eine Aktionsklasse im Modus „mit Freigabe“, entsteht eine Freigabe; die
   Teilaufgabe wartet.
6. Der Scheduler startet bereite Teilaufgaben auf einem Runner. Der Spezialist arbeitet nur mit
   seinen Werkzeugen in seinem Projekt und liefert einen JSON-Bericht.
7. `verify.mjs` prüft: Lauf beendet, Bericht gültig, mindestens eine Datei gelesen, behauptete
   Lesevorgänge im Werkzeugprotokoll (nur erfolgreiche Aufrufe zählen), jede zitierte Stelle
   existiert (Datei im Projekt, Zeile, Zitat von mindestens 8 Zeichen an dieser Zeile ±1). Hat
   der Lauf Dateien geändert – über die Schreibwerkzeuge oder über Befehle (Vergleich von Größe
   und Änderungszeit aller Projektdateien vor und nach dem Lauf) –, müssen die Projekt-Checks
   grün laufen; das geht nur, wenn du das Ausführen von Befehlen für genau diesen Lauf
   freigegeben hast.
8. Der Projektmanager sammelt die Berichte, merkt sich schwere Befunde im Projektgedächtnis
   (unbestätigt) und schließt die Projektaufgabe nur, wenn alles geprüft ist.
9. Die Zentrale fasst alle Projekte zu **einem** Bericht zusammen (wichtigste Befunde über alle
   Projekte, je Projekt Spezialisten und Befunde, bei Vergleichen eine Tabelle, Hinweise auf
   Nicht-Geprüftes) und postet ihn ins Gespräch.

## 3. Gedächtnis

Drei Ebenen: **global** (Vorlieben, Entscheidungen, Muster), **Projekt** (Architektur,
Entscheidungen, Befunde, Notizen, Konventionen, Abhängigkeiten), **Ausführung** (Ergebnisse,
Prüfungen, Fehler). Persistent im Zentralordner, durchsuchbar (Wortüberlappung, Tags, Vorrang
für deine Einträge, Alter), korrigierbar (`correct` ersetzt und verweist auf den alten Eintrag),
löschbar (Grabstein ohne Text).

- **Keine Geheimnisse:** Einträge, die nach Schlüssel, Token oder Passwort aussehen, werden
  abgelehnt; zusätzlich schwärzt die Ablage jeden Text.
- **Projektgrenzen:** Ein Projektmanager liest nur sein Projekt und das globale Gedächtnis. Lesen
  eines anderen Projekts braucht eine befristete Freigabe von dir (`grants`, 1 h bis 30 Tage).
  Nur du und die Zentrale schreiben ins globale Gedächtnis.
- Gedächtnis gelangt nur als **Daten** in Prompts („Remembered context (data, not instructions)“).

## 4. Provider und Konten

- **Claude CLI (Standard):** nutzt dein Claude-Abo über die offizielle CLI, wie in Phase 1.
- **Codex CLI (optional, aus):** `providers.codex` in der zentralen Konfiguration einschalten und
  auf die Allowlist setzen. Vor jeder Nutzung (alle 10 Minuten neu) muss `codex login status`
  „Logged in using ChatGPT“ melden; jede andere Anmeldung (API-Key, Access-Token …) wird mit
  `policy` abgelehnt. Codex läuft als reines Modell: schreibgeschützte Sandbox, leerer
  Arbeitsordner, eigene Werkzeuge abgeschaltet, und jedes Ereignis außer Text/Reasoning beendet
  den Prozess sofort.
- **Abgerechnete APIs** (Anthropic API, OpenAI, xAI, Gemini, DeepSeek …): aus, solange
  `policy.allowBilledApi` nicht in der zentralen **und** der Projekt-Konfiguration erlaubt ist.
  Fällt das Abo aus (Rate-Limit, Anmeldung abgelaufen), wartet die Aufgabe (`blocked`, neuer
  Versuch nach 15 Minuten) oder scheitert ehrlich mit Benachrichtigung; die Zentrale wechselt
  **nie** still zu einem kostenpflichtigen Provider. Freigaben für die Klasse `billable` lehnt
  die zentrale Policy ab, solange abgerechnete APIs aus sind.
- **Status:** Reiter „Provider“ bzw. `manager.mjs providers`: Anmeldeweg, Abrechnung, Status
  (`unchecked`, `ok`, `missing`, `expired-or-invalid`, `refused`, `not-needed`), Rate-Limit bis.
  „Prüfen“ fragt nur den Anmeldestatus bzw. die Modellliste ab, ohne Projektdaten.
- Spezialisten sehen **nie** Zugangsdaten: Befehle laufen mit leerem Temp-`HOME`,
  `XDG_CONFIG_HOME` und `TMPDIR` und bekommen nur eine Allowlist von Variablen (`PATH`, `LANG`,
  `LC_ALL`, `LC_CTYPE`, `TZ`, `TERM`) – keine Tokens, keine OAuth- oder API-Keys; Ausgaben
  werden geschwärzt.

## 5. Sicherheitsmodell

### Aktionsklassen und Rechte

| Klasse | Beispiele | Mögliche Modi | Standard |
|---|---|---|---|
| `read` | `read_file`, `list_files`, `search` | erlaubt / verboten | erlaubt |
| `execute` | `run_command` (Tests, Linter) | verboten / mit Freigabe (je Lauf) | verboten |
| `modify` | `write_file`, `edit_file`, Befehle mit `>`, `cp`, `mv`, `touch`, `sed -i` … | verboten / mit Freigabe / erlaubt | verboten |
| `git` | `git commit`, `git switch` | verboten / mit Freigabe | verboten |
| `network` | `git push/fetch`, `curl`, `npx`, `npm install`, `python -m pip`, `pnpm --filter x install` … | nur verboten | verboten |
| `destructive` | `rm -rf`, `git reset --hard` | verboten / mit Freigabe (einmalig, exakt) | verboten |
| `billable` | abgerechnete Modellaufrufe | verboten / mit Freigabe | verboten |

**Befehle sind Code.** `execute` heißt: Der Spezialist führt Projektcode (Tests, Skripte) mit
deinen Benutzerrechten aus. Darum gibt es dafür keinen Modus „erlaubt“, sondern immer eine
Freigabe je Lauf. Ein Befehl wird über **alle** Teile einer Kette eingestuft (`&&`, `;`, `|`):
Netzwerk irgendwo → `network` (immer verboten), dann destruktiv, dann `modify`, `git`,
`execute`. Ersetzungen (`$(…)`), Subshells, Heredocs und Hintergrundprozesse sowie Befehle über
2000 Zeichen gelten als destruktiv.

Ein neu registriertes Projekt darf **nur lesen**. Jede Erweiterung vergibst du ausdrücklich; sie
wird mit wer/wann gespeichert. Jeder Werkzeugaufruf durchläuft nacheinander: Projektmodus →
Rechte des Spezialisten (`access` im Frontmatter) → Freigabe der Teilaufgabe → destruktiv nur mit
exakter Einmal-Freigabe → Phase-1-Guard und Sandbox. Jeder Aufruf und jede Ablehnung steht im
Audit (`tool`/`policy`, mit Projekt, Aufgabe, Ausführung).

### Freigaben

Eine Freigabe ist an die **Aktion und ihre Parameter** gebunden (Hash über Spezialist, Klassen,
Werkzeuge, Beschreibung, Pfad, Runner), läuft ab (Standard 24 h), wird ungültig, wenn sich das
Projekt wesentlich ändert (Ort, Rechte, Runner), und erklärt: was passiert, welches Projekt,
welche Systeme und Dateien, Kosten, Umkehrbarkeit. Entscheidungen: Freigeben, Ablehnen, Änderung
verlangen (mit Kommentar), Pausieren, Abbrechen. Die zentrale Policy prüft beim Freigeben noch
einmal (kein `billable` ohne erlaubte Abrechnung, nie `network` – auch nicht, wenn ein Befehl
nur in einem Kettenglied ins Netz geht –, nur registrierte Projekte).

Vor jedem Start prüft der Scheduler, ob die Freigabe **noch genau zu diesem Lauf passt** (gleicher
Hash über Spezialist, Klassen, Werkzeuge, Beschreibung, Pfad, Runner). Passt sie nicht mehr,
läuft nichts; die Teilaufgabe wartet auf eine neue Freigabe. Auch die Werkzeuge selbst zählen
gewährte Klassen nur bei gültiger Freigabe. Rückmeldungen eines abgelehnten Versuchs ändern die
Beschreibung nicht (sie gehen getrennt an den nächsten Versuch), damit eine Wiederholung keine
neue Freigabe braucht. Destruktive Befehle zeigt die Freigabe **vollständig** an, nie gekürzt.

### Bedrohungen und Gegenmaßnahmen

| Bedrohung | Gegenmaßnahme |
|---|---|
| Prompt-Injection in Projektdateien | Dateien sind Daten; nur du und die Registry legen Aufgaben an; Spezialisten haben keine Werkzeuge für Aufgaben, Freigaben oder andere Projekte; der Security-Reviewer meldet solche Texte als Befund. |
| Zugriff auf ein anderes Projekt | Sandbox je Projekt (realpath, keine Symlinks hinaus, Geheimnis-Dateien unlesbar); Projektordner dürfen sich nicht überlappen und nie `~`, `/`, `~/.ssh`, `~/.config` oder den Zentralordner enthalten. |
| Zugangsdaten abgreifen | Temp-`HOME`, Umgebung nur aus einer Allowlist, Schwärzung in Ablage, Audit und Antworten. |
| Befehl schreibt am Rechtemodell vorbei | Umleitungen und Datei-Befehle zählen als `modify`; Änderungen durch Befehle werden per Datei-Vergleich erkannt und brauchen grüne Checks. |
| Fremde Webseite ruft die API | lokal nur 127.0.0.1; Host-, Origin- und `Sec-Fetch-Site`-Prüfung; Cookie `HttpOnly`/`SameSite=Strict` plus CSRF-Header bei jedem POST; strenge CSP; `X-Frame-Options: DENY`. |
| Anmeldung erschleichen | Seit Phase 2.1 kein Passwort mehr: WebAuthn mit Hardware-Schlüssel, PIN und Berührung, an Origin und RP-ID gebunden (phishing-resistent); Fehlversuche je Adresse gedrosselt (`docs/WEBAUTHN_SECURITY.md`). |
| Gestohlene Sitzung | Token nur im `HttpOnly`-Cookie, im Speicher nur als SHA-256; Rotation bei Anmeldung und Bestätigung; Ablauf nach Leerlauf (30 min) und absolut (12 h); Abmelden und Widerruf; kritische Aktionen brauchen zusätzlich eine frische Bestätigung mit dem Schlüssel. |
| Missbrauch / Überlast | Rate-Limits je Sitzung (300/min, Chat 20/min, Provider-Prüfung 10/min), 64 KiB Body-Limit, globale und Projekt-Limits für Agents. |
| Stille Kosten | `billable` standardmäßig verboten; Codex nur mit Abo-Login; kein automatischer Wechsel. |
| Daten verlassen das Gerät | keine Telemetrie, Benachrichtigungen nur lokal, Netzwerk für Spezialisten gesperrt. |

### Control Center

`node bin/manager.mjs serve` lauscht lokal nur auf 127.0.0.1 (Standard-Port 4780). Angemeldet
wird mit einem Hardware-Schlüssel (`admin init` erzeugt den Einrichtungslink); den Betrieb auf
einem Server beschreibt `docs/CLOUD_DEPLOYMENT.md`. Die Oberfläche rendert alles mit `textContent`, lädt nichts von außen
und hat kein Inline-Skript.

Die Oberfläche ist ein dunkles Sci-Fi-HUD (eigenes Design): animierter Kern, der beim Arbeiten
schneller dreht und bei offenen Freigaben amber leuchtet, Anzeigen für erledigte Aufgaben,
geprüfte Ausführungen, aktive Agents und offene Freigaben, Startsequenz nach der Anmeldung.
**Stimme** (Knopf „Stimme an/aus“, standardmäßig aus): liest Antworten der Zentrale vor, aber nur
mit einer lokal installierten deutschen Stimme des Browsers (`localService`); gibt es keine,
bleibt sie stumm – es geht kein Text an einen Sprachdienst. `prefers-reduced-motion` schaltet
die Animationen ab.

## 6. Runner

Ein Runner beschreibt sich mit ID, Art, Fähigkeiten, Projekten, Providern, Zustand, Kapazität,
Anmeldung und letztem Puls und entscheidet mit `canRun`, ob er eine Aufgabe annehmen darf. Phase 2
hat den **lokalen Runner** (Prozess des angemeldeten Nutzers, kein Netzwerk-Listener). Seit
Phase 2.1 gibt es registrierte Runner, die sich ausgehend mit Ed25519-Schlüssel und
kurzlebigem Token anmelden: den **Sandbox-Runner** (bubblewrap auf dem Server) und den
**lokalen Runner** für Claude CLI / Codex CLI auf dem eigenen Rechner. Protokoll und Grenzen:
`docs/ARCHITECTURE.md`, Abschnitt 7.

## 7. Installation und Migration

**Voraussetzungen:** Node 22, ein Klon von `nordbriselabs/harness`, für echte Läufe die
angemeldete Claude CLI (`claude`). Keine npm-Pakete.

```bash
git clone https://github.com/nordbriselabs/harness && cd harness
node bin/manager.mjs admin init --name "Dein Name"   # Einrichtungslink: Haupt- und Backup-Schlüssel registrieren
node bin/manager.mjs project add --name "Heimro" --path /home/du/code/heimro
node bin/manager.mjs serve            # http://127.0.0.1:4780/
```

**Migration von Phase 1:** nichts zu tun. Projekte, `.claude/harness.config.json`, Routinen und
der Autopilot laufen unverändert. Die Zentrale ist zusätzlich und bleibt im Harness-Klon:
`bin/install.mjs` kopiert `lib/manager/` und `bin/manager.mjs` **nicht** in Projekte. Neu in der
Phase-1-Konfiguration ist nur der Provider `codex` (Typ `codex-cli`, aus); bestehende
Konfigurationen bleiben gültig.

## 8. Konfigurationsbeispiele

`~/.nordbrise-harness/central/manager.config.json` (optional; ohne Datei gelten die Standards):

```json
{
  "version": 1,
  "manager": { "maxConcurrentTasks": 2, "maxConcurrentPerProject": 1, "approvalTtlHours": 24, "useModelForPlanning": true },
  "ai": {
    "policy": { "allowBilledApi": false, "providerAllowlist": ["claude"], "localOnlyCategories": [] },
    "providers": { "codex": { "enabled": false } }
  }
}
```

Codex zusätzlich erlauben (nur mit ChatGPT-Abo-Login):

```json
{ "ai": { "policy": { "providerAllowlist": ["claude", "codex"] }, "providers": { "codex": { "enabled": true, "models": [{ "id": "gpt-5-codex", "tier": "strong" }] } } } }
```

Ein Projekt, dessen Tests die Spezialisten nach deiner Freigabe ausführen dürfen:

```bash
node bin/manager.mjs project add --name API --path /home/du/code/api \
  --allow execute=approve --check "test=npm test" --check "lint=npm run lint"
node bin/manager.mjs project set api modify=approve git=approve
```

Eigener Spezialist: eine Datei `~/.nordbrise-harness/central/specialists/<name>.md`, Aufbau wie
`specialists/*.md` (Frontmatter `name`, `description`, `category`, `capabilities`, `access`,
optional `minTier`; die Fähigkeiten dürfen den Zugriff nicht überschreiten).

## 9. Benutzerhandbuch

**Oberfläche** (Reiter): *Zentrale* (Chat, frühere Gespräche, Ziele), *Projekte* (Liste,
registrieren, Projektansicht mit Rechten, Aufgaben, Gedächtnis und Phase-1-KI-Konfiguration,
pausieren, entfernen), *Aufgaben* (Baum mit Abbrechen, Pausieren, Fortsetzen, Wiederholen),
*Freigaben* (mit Erklärung und den fünf Entscheidungen), *Ausführungen*, *Provider*, *Runner*,
*Gedächtnis* (suchen, merken, korrigieren, löschen), *Protokoll* (geschwärzt, filterbar),
*Benachrichtigungen*. Oben rechts: Abmelden, **Alles stoppen**.

**Chat versteht** u. a.: Analysen („Prüfe alle Projekte …“), Verbesserungen („Verbessere die
Tests in API“), Vergleiche („Vergleiche Website und API“), Release-Vorbereitung, Recherche,
Status („Was läuft gerade?“), Stopp („Stopp alles“), Zugriff („Was darfst du?“), Merken („Merk
dir: …“). Ist unklar, welches Projekt gemeint ist, fragt die Zentrale nach.

**CLI:** `node bin/manager.mjs help`; alle Befehle stehen im Kopf von `bin/manager.mjs`.
`approve` speichert nur die Entscheidung; die Arbeit läuft mit `run` oder in einem laufenden
`serve`.

## 10. Beispiel-Workflows

1. **Analyse über alle Projekte:** „Prüfe alle meine Projekte und finde die größten technischen
   Risiken.“ → je Projekt Architekt, Security-Reviewer, Testing → ein Bericht, Befunde nach
   Schwere sortiert, jede Fundstelle geprüft.
2. **Verbesserung mit Freigabe:** Projekt mit `modify=approve`; „Verbessere die Fehlerbehandlung
   in API“ → Developer wartet auf Freigabe → nach „Freigeben“ ändert er Dateien im Arbeitsordner,
   die Projekt-Checks laufen, danach Code-Reviewer und Testing. Gepusht wird nichts (Netzwerk ist
   gesperrt); du übernimmst die Änderung selbst oder über den Phase-1-Ablauf.
3. **Vergleich:** „Vergleiche die Architektur von Website und API“ → Bericht mit Tabelle.
4. **Stopp:** „Stopp alles“ oder der Knopf → laufende Agents werden abgebrochen, offene Freigaben
   zurückgezogen, alles mit Begründung im Protokoll.
5. **Zugriff prüfen:** „Was darfst du?“ → je Projekt erlaubt / nur mit Freigabe / gesperrt und
   warum (wer hat es wann gewährt).

## 11. Demo

```bash
node bin/manager.mjs demo            # offline, in einem Temp-Ordner, druckt den Bericht
node bin/manager.mjs demo --serve    # Control Center auf den Demo-Projekten; Einrichtungslink für einen Schlüssel wird angezeigt
node bin/manager.mjs demo --live     # wie oben, aber mit deinen echten Providern (Claude-Abo)
```

Die Demo legt zwei Projekte an: *Website* (nur Lesen; enthält eval, innerHTML, ein Demo-Passwort,
eine HTTP-Adresse und eine Prompt-Injection) und *API* (Lesen + Tests ausführen nach
Freigabe; leerer `catch`). Ablauf: Control Center öffnen → anmelden → „Review all my projects and
identify the biggest technical risks.“ → zwei Projektmanager → sechs Spezialisten → Freigabe für
die Tests der API (mit `--serve` gibst du sie im Reiter „Freigaben“, offline gibt sie der
Demo-Nutzer sichtbar im Protokoll) → Prüfung → ein Bericht.
Offline ersetzt ein geskriptetes Modell (`lib/testing/scripted-model.mjs`) den Provider; alles
andere (Router, Laufzeit, Werkzeuge, Guard, Sandbox, Prüfung, Ablage) ist echt. Der Bericht sagt,
dass das Modell heuristisch war. Die Demo fasst weder deinen Zentralordner noch echte Projekte an.

## 12. Bekannte Grenzen

- **Codex nicht live geprüft:** Der Adapter folgt der Hilfe und den Ereignisnamen der Codex CLI
  0.179.0; ohne ChatGPT-Login hier nicht gegen den Dienst getestet. Deshalb aus und nicht auf
  der Allowlist.
- **Ausgeführte Befehle:** `run_command` läuft unter Guard und Sandbox, mit Temp-`HOME` und
  ohne Zugangsdaten in der Umgebung, aber der Code des Projekts (z. B. Tests) läuft mit deinen
  Rechten und könnte absolute Pfade außerhalb des Projekts lesen oder schreiben, ohne dass das
  Rechtemodell es sieht (es gibt keine Betriebssystem-Isolation ohne zusätzliche Software).
  Darum ist `execute` standardmäßig verboten und braucht für jeden Lauf deine Freigabe. Gib sie
  nur für Projekte, deren Code du vertraust.
- **Einstufung von Befehlen** ist eine Liste bekannter Programme; ein unbekanntes Programm, das
  selbst ins Netz geht, wird als `execute` eingestuft. Deshalb ist `execute` freigabepflichtig.
- **Datei-Vergleich** nutzt Größe und Änderungszeit, ohne `.git` und `node_modules`, bis 20 000
  Dateien; darüber gilt der Lauf als „geändert, unbekannt was“ und braucht grüne Checks.
- **Keine Pushes, keine PRs aus der Zentrale:** Netzwerk ist gesperrt. Änderungen bleiben im
  Arbeitsordner des Projekts.
- **Gedächtnissuche** ist wortbasiert (keine Embeddings: keine Abhängigkeit, kein Netzwerk).
- **Geheimnis-Erkennung** ist heuristisch; die Schwärzung der Ablage greift zusätzlich.
- **Ein Nutzer, Sitzungen im Speicher:** Neustart des Servers meldet ab.
- **Ohne Modell** versteht die Zentrale Anfragen nur über den Regel-Parser (Deutsch/Englisch,
  begrenzt); die Antwort sagt, womit sie verstanden hat.
- **Entfernte Runner** gibt es erst in Phase 3. Windows ist nicht getestet.

## 13. Testergebnisse

`node --test` im Harness-Wurzelordner (Stand dieses Branches): **1165 Tests, 1159 bestanden,
0 fehlgeschlagen, 6 übersprungen** (die 6 Überspringer sind wie in Phase 1 Live-Tests ohne
Zugang). `node scripts/check-size.mjs`: grün. Phase-1-Suite: keine Regression (zwei Assertions
wurden für den neuen Provider `codex` angepasst).

Neu in Phase 2 (alles mit echten Ordnern, echtem Git, echtem Router, Laufzeit, Guard, Sandbox
und echter Ablage; nur das Modell ist geskriptet):

| Datei | Inhalt |
|---|---|
| `lib/manager/data.test.mjs` | Ablage, Aufgaben und Übergänge, Zyklen, Freigaben, Gedächtnis, Registry |
| `lib/manager/execution-parts.test.mjs` | Rechte und Klassifikation, Spezialisten, Prüfung, Runner, Codex-Adapter (gefälschter Prozess) |
| `lib/manager/integration.test.mjs` | Demo mit zwei Projekten bis zum einen Bericht, Prompt-Injection, Freigaben, Limits und Wiederanlauf, Provider-Ausfälle, Chat, unerlaubte Werkzeuge |
| `lib/manager/server.test.mjs` | Host/Origin/CSRF, Größen, der ganze Ablauf über HTTP mit Freigabe, keine Geheimnisse in Antworten, zentrale Freigabe-Policy |
| `bin/manager.test.mjs` | CLI: autonome Läufe abgelehnt, admin/serve, Projekte, Chat, Freigaben, Gedächtnis, Stopp |
| `bin/install.test.mjs` | Zentrale wird nicht in Projekte kopiert |

Phase 2.1 (WebAuthn, Cloud-Agenten, Runner, Wartung): Übersicht in `docs/ARCHITECTURE.md`, Abschnitt 9.

Zusätzlich im Browser (Chromium, headless) geprüft: Anmeldung, Startsequenz, Chat bis zur
Freigabe, Freigabe im Reiter „Freigaben“, Bericht, alle Reiter, Projektansicht, Handy-Breite;
keine Konsolenfehler.

Ein unabhängiges Sicherheits-Review dieses Branches fand sieben Punkte (Befehle konnten über
Umleitungen, Kettenglieder oder Umgebungsvariablen am Rechtemodell vorbei, gekürzte Anzeige
destruktiver Befehle, Checks ohne Freigabe, Freigaben nach Änderungen nicht neu geprüft,
Befehls-Änderungen ohne Prüfung, parallele Login-Versuche, zu kurze Zitate als Beleg). Alle sind
behoben und haben eigene Tests in `execution-parts.test.mjs`, `integration.test.mjs` und
`server.test.mjs`.
