# Anbieter: was angebunden ist, wie, und was nicht geht

Stand: Dezember 2026. Grundregeln:

- Nur offizielle, dokumentierte Schnittstellen. Keine privaten APIs, keine
  Browser-Automatisierung, keine Session-Cookies.
- Abo-Zugangsdaten werden nie auf den Server kopiert.

Die gleiche Übersicht steht im Control Center, Reiter „Cloud-Agenten“, Datenquelle
`lib/cloud/agents.mjs`.

**Wichtig zur Prüfung:** Kein Anbieter wurde live gegen den echten Dienst getestet
(`testedLive: false`). Live-Aufrufe kosten Geld oder brauchen echte Zugänge, und beides war ohne
ausdrückliche Freigabe nicht erlaubt. Alle Adapter sind gegen lokale Mock-Server getestet, die
die dokumentierten Anfragen und Antworten nachbilden (`lib/cloud/cloud.test.mjs`). Vor dem ersten
echten Einsatz eines Anbieters ist ein Live-Test mit kleinem Budget nötig (siehe
„Nächste Schritte“ unten).

## 0. Kostenarten: was kostet was?

Jeder Anbieter hat genau **eine** Kostenart (`costClass` in `lib/cloud/agents.mjs`). Das Control
Center zeigt sie in der Spalte „Kostenart“ und in der Anbieterauswahl. Es gibt keinen stillen
Wechsel: Jede Vorlage und jeder Adapter nimmt nur den Zugang seiner eigenen Kostenart an.

| Kostenart | Wofür | Zugang | Kosten |
|---|---|---|---|
| **Claude-Abo (offizielle OAuth-Anmeldung)** | Claude Code in GitHub Actions | `CLAUDE_CODE_OAUTH_TOKEN` aus `claude setup-token` | keine Zusatzkosten; zählt gegen die Nutzungsgrenzen des Abos. Die Vorlage nimmt bewusst **keinen** `ANTHROPIC_API_KEY`. |
| **Anthropic-API** | Claude Managed Agents; API-Provider `anthropic` | API-Schlüssel aus der Anthropic Console | **separat abgerechnet** pro Token (+ Sitzungslaufzeit bei Managed Agents). Nicht im Claude-Abo enthalten. |
| **OpenAI-API** | Codex in GitHub Actions; API-Provider `openai-compatible` | `OPENAI_API_KEY` | **separat abgerechnet** pro Token. **Ein ChatGPT-Abo (Plus/Pro/Team) deckt das nicht ab.** Codex in Actions läuft nur mit API-Schlüssel. |
| **Gemini-API** | Gemini CLI in GitHub Actions; API-Provider `gemini` | `GEMINI_API_KEY` | **separat abgerechnet** (je nach Konto mit Freikontingent). |
| **Lokale CLI-Anmeldung (lokaler Runner)** | Claude Code CLI, Codex CLI auf dem eigenen Rechner | eigene Anmeldung auf dem Rechner | eigenes Abo; keine Zusatzkosten über die Zentrale. Die Anmeldung verlässt den Rechner nie. |

Dazu kommen bei GitHub Actions die **Actions-Minuten** (öffentliche Repositories frei, private
im Freikontingent des Kontos).

Schutz vor ungewollten Kosten:

- Abgerechnete Kostenarten sind standardmäßig aus (`allowBilledApi`, Projektrecht `billable`).
- Kein Rückfall vom Abo auf eine API: Ist das gewählte Modell ein Abo- oder lokales Modell, kommen
  abgerechnete APIs als Ersatz nicht in Frage, auch wenn `allowBilledApi` an ist (`lib/router.mjs`).
- Jede abgerechnete Aufgabe braucht ein Budget in USD und eine Freigabe mit Schlüssel.
- In GitHub Actions gibt es kein Token-Budget, nur eine Laufzeitgrenze (`timeout-minutes`).
  Für Codex und Gemini deshalb zusätzlich ein **Ausgabenlimit beim Anbieter** setzen
  (OpenAI: Project → Limits; Google AI Studio: Budget-Alarm).

## 1. Übersicht

| Anbieter | Art | Ohne PC | Angebunden | Abrechnung |
|---|---|---|---|---|
| Claude Managed Agents (Anthropic) | A | ja | ja | abgerechnet (Tokens + Sitzungslaufzeit) |
| Claude Code in GitHub Actions | A | ja | ja | Claude-Abo (offizieller OAuth-Token); Actions-Minuten |
| Codex in GitHub Actions | A | ja | ja | OpenAI-API abgerechnet (nicht im ChatGPT-Abo); Actions-Minuten |
| Gemini CLI in GitHub Actions | A | ja | ja | Gemini-API (Freikontingent, sonst abgerechnet); Actions-Minuten |
| API-Provider (anthropic, openai, google, xai, deepseek) | B | ja | ja (Phase 1/2) | abgerechnet, standardmäßig aus |
| Claude Code CLI über den lokalen Runner | C | **nein** | ja | eigenes Claude-Abo |
| Codex CLI über den lokalen Runner | C | **nein** | ja | eigenes ChatGPT-Abo bzw. OpenAI-Zugang |
| GitHub Copilot Coding Agent | – | – | **nein** | Begründung unten |
| OpenAI Codex Cloud | – | – | **nein** | Begründung unten |
| Claude Code im Web (claude.ai/code) | – | – | **nein** | Begründung unten |
| Google Jules | – | – | **nein** | eingestellt |

GitHub Actions: Für öffentliche Repositories sind Standard-Runner kostenlos. Für private gilt
das Freikontingent des Kontos.

## 2. Operationen je Anbieter

✓ = offiziell unterstützt, ✗ = nicht angeboten. Bei ✗ wirft der Adapter `UnsupportedOperation`;
es wird nichts nachgebaut.

| Operation | Managed Agents | GitHub Actions (alle drei) | lokaler Runner |
|---|---|---|---|
| createTask | ✓ `POST /v1/sessions` mit Repository-Ressource und `budget` | ✓ Aufgaben-Branch anlegen | ✓ prüft, dass ein lokaler Runner für das Projekt registriert ist |
| startTask | ✓ `user.message`-Event | ✓ `workflow_dispatch` | ✓ Runner-Auftrag `cli-agent` |
| getTaskStatus | ✓ `GET /v1/sessions/{id}` | ✓ Actions-Run (über `run-name` gefunden) | ✓ Auftragsstatus |
| getTaskResult | ✓ letzte `agent.message` | ✓ Ergebnis des Runs + Jobs | ✓ letzte CLI-Ausgabe |
| cancelTask | ✓ `user.interrupt` (Sitzung bleibt zur Einsicht) | ✓ Run abbrechen | ✓ Abbruchwunsch, Runner prüft alle 2 s |
| getTaskLogs | ✓ Sitzungs-Events (paginiert) | ✓ Job-Logs | ✓ Logzeilen des Runners |
| getArtifacts | ✓ Files API (`scope_id` = Sitzung) | ✓ Actions-Artefakte (u. a. der Patch) | ✗ Ergebnisse sind Commits auf dem Branch |
| getRepositoryChanges | ✓ GitHub-Compare Basis…Branch | ✓ GitHub-Compare | ✓ GitHub-Compare |

## 3. Die angebundenen Anbieter im Einzelnen

### Claude Managed Agents (Art A)

- **Schnittstelle:** REST `/v1/agents`, `/v1/sessions`, `/v1/sessions/{id}/events`, `/v1/files`.
  Header `anthropic-version: 2026-10-21` und `anthropic-beta: managed-agents-2026-04-01`.
  Doku: platform.claude.com/docs/en/managed-agents/overview.
- **Zugang:**
  - `anthropic_api_key`;
  - `managed_agents_github_token`: ein eigener fein-granularer Token nur für das Repository. Er
    wird bei Anthropic im Git-Proxy hinterlegt und nicht in den Container gegeben.
  - Agent und Environment legst du einmal in der Anthropic Console an und trägst `agentId` und
    `environmentId` im Control Center ein.
- **Kosten:** abgerechnet. Je Aufgabe setzt die Zentrale ein hartes `budget` (Obergrenze aus
  der Freigabe).
- **Pflicht: geschützter Basis-Branch.** Der Agent hat über den Git-Proxy Schreibrecht auf das
  Repository. Nur der Schutz des Basis-Branches hindert ihn daran, direkt auf `main` zu pushen
  und so die Merge-Freigabe zu umgehen. Die Zentrale prüft deshalb vor jedem Start, ob der
  Basis-Branch geschützt ist, und startet sonst nicht. Geprüft werden klassischer
  Branch-Schutz oder ein Ruleset mit „Require a pull request before merging“ bzw. „Restrict
  updates“. Bewegt sich der Basis-Branch während einer Aufgabe, steht das im Audit
  (`cloud.task.base_moved`).
- **Grenzen:** Beta-API. Den Pull Request legt die Zentrale selbst an.

### Claude Code / Codex / Gemini in GitHub Actions (Art A)

- **Schnittstelle:** GitHub REST.
  - Gestartet wird mit `workflow_dispatch` mit Eingaben `task_id`, `branch` und `prompt`.
  - Status, Logs, Artefakte und Abbruch laufen über die Actions-API.
  - Der Lauf ist über `run-name: nordbrise <taskId>` eindeutig zuzuordnen.
- **Vorlagen:** `deploy/workflow-templates/nordbrise-{claude,codex,gemini}.yml`. Sie werden in das
  Projekt-Repository kopiert. Das Harness verändert fremde `.github/`-Ordner nie selbst.
  Gepinnte Action-Versionen, Rechte je Job und Update-Weg (Dependabot): `docs/GITHUB_ACTIONS.md`.
- **Aufbau der Vorlagen:**
  - Der Agent-Job hat nur Leserechte. Checkout ohne gespeicherte Zugangsdaten.
  - Das Ergebnis wird als Patch-Artefakt hochgeladen.
  - Ein zweiter Job mit Schreibrecht wendet den Patch an, lehnt Änderungen unter `.github/` ab
    und pusht nur auf den Aufgaben-Branch.
  - Eingaben werden streng geprüft (`^ct_[0-9a-f]{12}$`, `^nordbrise/[a-z0-9-]{1,150}$`) und
    gelangen nur über Umgebungsvariablen in Skripte, nie direkt in Shell-Zeilen.
  - Claude bekommt nur Datei-Werkzeuge (`Read,Edit,Write,Glob,Grep`) und höchstens 60 Züge.
  - Codex läuft mit `sandbox: workspace-write` und `safety-strategy: drop-sudo`.
- **Zugang:** Die Zentrale braucht nur `github_token` für Dispatch und Status. Der
  Modell-Zugang liegt als GitHub-Secret im Repository und erreicht die Zentrale nie:
  - `CLAUDE_CODE_OAUTH_TOKEN` aus dem eigenen Claude-Abo (`claude setup-token`). Die Vorlage
    nimmt bewusst keinen `ANTHROPIC_API_KEY`: Dieser Weg gilt als nicht abgerechnet und darf nie
    still auf API-Kosten wechseln. Wer über die API abrechnen will, nimmt Managed Agents;
    dort sind Freigabe und Budget Pflicht.
  - `OPENAI_API_KEY` (OpenAI-API, separat abgerechnet; ein ChatGPT-Abo genügt **nicht**);
  - `GEMINI_API_KEY`.
- **Kosten:** Mit dem Claude-Abo entstehen keine Zusatzkosten. Codex und Gemini werden über die
  API abgerechnet. Die Obergrenze ist hier eine Laufzeitgrenze (`timeout-minutes`, Abbruch durch
  die Zentrale). Ein Token-Budget lässt sich in Actions nicht setzen.

### API-Provider (Art B)

Unverändert aus Phase 1/2 (`lib/providers/`). Auf dem VPS ruft die Zentrale die Modell-API auf.
Befehle der Spezialisten laufen dabei im Sandbox-Runner. Alle diese Provider sind abgerechnet
und nur mit `allowBilledApi` und einer Freigabe nutzbar. Die Provider `claude-cli` und `codex-cli`
(Abo) laufen nur dort, wo die eigene Anmeldung liegt: lokal bzw. über den lokalen Runner (Art C).

### Lokaler Runner (Art C)

- **Schnittstelle:** NORDbrise-Runner-Protokoll (`docs/ARCHITECTURE.md`, Abschnitt 7). Auf dem
  Rechner läuft `claude -p` bzw. `codex exec` in einem eigenen Git-Worktree.
- **Ablauf:**
  1. Fetch des Aufgaben-Branches.
  2. Die CLI arbeitet mit dem Prompt auf der Standardeingabe.
  3. Commit; Änderungen unter `.github/` werden abgelehnt.
  4. Push nur auf `nordbrise/…`.
  5. Worktree entfernen.
- **Rechte:**
  - Nur Repositories, die mit `node bin/runner.mjs allow-repo owner/name /pfad` freigegeben sind.
  - Claude nur mit Dateiwerkzeugen (`--permission-mode acceptEdits --allowedTools
    Read,Edit,Write,Glob,Grep`). Codex mit `--sandbox workspace-write`.
- **Zugang:** die eigene CLI-Anmeldung auf dem eigenen Rechner. Sie verlässt den Rechner nie.
  Der Runner meldet sich mit seinem Ed25519-Schlüssel an.
- **Grenze:** Der Rechner muss eingeschaltet sein. Für Aufgaben bei ausgeschaltetem PC: Art A.

## 4. Nicht anbindbar (und warum)

| Anbieter | Grund | Was stattdessen geht |
|---|---|---|
| GitHub Copilot Coding Agent | Die Agent-Tasks-REST-API ist Public Preview: nur mit Benutzer-Token und Copilot-Lizenz, ohne Abbruch-Endpunkt. Eine stabile Anbindung mit allen Pflicht-Operationen ist nicht möglich. | Issue im GitHub-UI an Copilot zuweisen; den entstehenden PR sieht die Zentrale über die GitHub-Übergabeschicht. Anbinden, sobald die API stabil ist. |
| OpenAI Codex Cloud | Keine öffentliche Server-API; nur ChatGPT-Oberfläche und `codex cloud` mit ChatGPT-Anmeldung. Diese Anmeldung auf den Server zu kopieren ist verboten. | Codex CLI über den lokalen Runner, oder Codex in GitHub Actions (API). |
| Claude Code im Web | Keine dokumentierte Schnittstelle zum Anlegen, Verfolgen und Abbrechen von Sitzungen. Browser-Automatisierung und Cookies sind ausgeschlossen. | Claude Code in GitHub Actions mit `CLAUDE_CODE_OAUTH_TOKEN` (gleiches Abo, serverseitig, offiziell). |
| Google Jules | Dienst eingestellt. | Gemini CLI in GitHub Actions. |

## 5. Kosten je Anbieter (Überblick)

| Weg | Feste Kosten | Variable Kosten | Obergrenze |
|---|---|---|---|
| Claude in Actions mit Abo | keine (Abo besteht schon) | keine; Actions-Minuten bei privaten Repos über dem Freikontingent | Abo-Limits, `timeout-minutes` |
| Lokaler Runner (Claude/Codex CLI) | keine | keine über das Abo hinaus | Abo-Limits |
| Managed Agents | keine | Tokens + Sitzungslaufzeit | hartes `budget` je Sitzung |
| Codex/Gemini in Actions | keine | API-Tokens | `timeout-minutes`, Abbruch |
| API-Provider (Art B) | keine | API-Tokens | Budget der Freigabe, Limits der Zentrale |

Preise der Anbieter ändern sich. Maßgeblich sind die Preisseiten der Anbieter am Tag der Nutzung.
Die Zentrale zeigt vor jeder abgerechneten Aufgabe Anbieter, Budget und Obergrenze in der
Freigabe an.

## 6. Nächste Schritte für Live-Tests

Ausführliche Testpläne mit Kostenobergrenzen und Abbruchbedingungen: `docs/TEST_PLANS.md`.

Jeder Schritt braucht die ausdrückliche Freigabe des Owners, wenn Kosten entstehen.

1. Claude in GitHub Actions mit Abo-Token an einem Test-Repository: kostenfrei, zuerst.
2. Lokaler Runner mit Claude CLI auf dem eigenen Rechner: kostenfrei.
3. Managed Agents mit Budget 0,50 USD an einem Test-Repository.
4. Codex/Gemini in Actions nur, wenn sie wirklich gebraucht werden.

Nach jedem erfolgreichen Test `testedLive` in `lib/cloud/agents.mjs` auf `true` setzen und das
Datum hier eintragen.
