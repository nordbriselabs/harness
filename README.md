# harness

Ein gemeinsamer Agent-Ablauf für alle App-Projekte von nordbriselabs. Die Agents planen, bauen,
prüfen und mergen selbst. Du steuerst über die Leitlinie und die Milestone-Vorschläge.

## Was das Harness macht

- Alle 4 Stunden startet in jedem Projekt ein Lauf (`/orchestrate`). Er bringt offene PRs durch
  CI und Review in die Merge Queue, pflegt die Milestones, nimmt bis zu 3 Issues gleichzeitig in
  Arbeit und kümmert sich um Dependabot-PRs.
- Ein PR soll im selben Lauf CI und Review durchlaufen: Der Lauf wartet die paar Minuten CI ab,
  statt den PR bis zum nächsten Lauf liegen zu lassen. Kennzahlen dazu:
  `node .claude/harness/bin/metrics.mjs` (siehe `docs/performance.md`).
- Jeder Lauf schreibt einen kurzen Bericht ins Issue „Autopilot“, ohne Push.
- Pushes aufs Handy gibt es nur bei vier Momenten: neuer Milestone-Vorschlag, „Startet in 2 Tagen“, „Gestartet“ und „Milestone abgeschlossen“.
- Modelle pro Agent: `.claude/harness.config.json` (Standard: Claude-Abo wie bisher), siehe `docs/ai-layer.md`.
- **Zentrale** (nur für dich, Anmeldung per YubiKey, lokal oder auf einem VPS): `node bin/manager.mjs
  serve`. Läuft nie im Autopilot, siehe `docs/central-manager.md` und `docs/ARCHITECTURE.md`.
- Ein Guard blockiert Gefährliches: Force-Push, Tags, Releases, Repo-Einstellungen, Websuche und
  Änderungen an Regel-Dateien. Die Agents lesen Issues und Kommentare nur von dir (`Waschndolos`)
  und vom Bot (`nordbrise-agent`). Text von anderen sehen sie nicht.
- Dieses Repo ist die einzige Quelle. `bin/install.mjs` kopiert Agents, Skills, Hooks und
  Werkzeuge nach `.claude/` ins Projekt. Ändert sich das Harness, öffnet der nächste Lauf im
  Projekt einen PR „Harness-Update <sha7>“.

**Regel-Dateien** ändern Agents nie: `CLAUDE.md`, `LEITLINIE.md`, `.claude/**`, `.github/**`,
`LICENSE*`, `NOTICE*`, `CODEOWNERS`, `app.json`, `app.config.*`, `eas.json`,
`src-tauri/tauri.conf.json`, `.mcp.json`.

## Dein Teil

| Wann | Was du tust |
|---|---|
| Neues Projekt | Einmal `LEITLINIE.md` schreiben, etwa eine halbe Seite. Nur du änderst sie. |
| Ideen | Wenn du magst: ein Issue mit dem Label `idea`. |
| Milestone-Vorschlag | Du bekommst ein Issue und einen Push. Zustimmen: 👍 oder ein Kommentar nur mit „ok“, „passt“ oder „ja“. Jeder andere Kommentar ist eine Korrektur, dann wird der Vorschlag überarbeitet. Anhalten: Label `on-hold`. **Sagst du 7 Tage nichts, startet der Milestone.** Nach einer Überarbeitung beginnen die 7 Tage neu. Nimmst du `on-hold` erst nach Tag 7 weg, startet er sofort. |
| Harness-Update | PRs „Harness-Update <sha7>“ prüfen und mergen, ebenso jeden anderen PR, der Regel-Dateien ändert. |
| Releases | Tags `v*` und Store-Einreichungen machst du. Der Abschlussbericht enthält einen Release-Vorschlag. |

Ein 👍 zählt nur, wenn du ihn nach der letzten Überarbeitung gibst, am Issue oder am Kommentar
mit der Überarbeitung. Willst du ein Harness-Update nicht, schließ den PR. Den Branch darfst du
löschen. Der PR bleibt zu, bis sich das Harness erneut ändert.

## Harte Grenzen

Das Harness überschreitet sie nie und fragt auch nicht danach.

1. **Kosten immer 0.** Nur das Claude-Abo, kostenlose GitHub-Funktionen und Dependabot.
2. **Die Daten gehören dem Nutzer.** Nutzerdaten verlassen das Gerät nur
   Ende-zu-Ende-verschlüsselt, nur zu Geräten oder Personen, die der Nutzer selbst gewählt hat,
   und nie über einen Server von nordbriselabs oder Dritten, der die Daten lesen kann. Kein
   Tracking, keine Telemetrie, keine Crash-Reports.
3. **Sicherheit geht vor** Tempo und Features.
4. **Keine Prompt-Injection von außen.** Fremder Text erreicht die Agents nicht, und der Guard
   begrenzt, was sie tun können.

Stößt eine Idee an eine Grenze, lehnt das Team sie ab und begründet das im nächsten Vorschlag.

## Neues Projekt einrichten

1. **Vorlagen kopieren** aus `templates/project/`: `CLAUDE.md` und `LEITLINIE.md` ins Projekt,
   `ci.yml` nach `.github/workflows/ci.yml`, `CODEOWNERS` nach `.github/CODEOWNERS`. Ersetze
   `<projekt>` und schreib `LEITLINIE.md`. Tausch in `ci.yml` den Job `checks` gegen die echten
   Checks des Projekts. Ihre Namen müssen zu den Required checks im Ruleset passen.
2. **Harness installieren** in einer Live-Session:
   `git clone https://github.com/nordbriselabs/harness`, dann
   `node bin/install.mjs <projekt-ordner>`. Das schreibt `.claude/settings.json`,
   `.claude/agents/`, `.claude/skills/` und `.claude/harness/`. Daraus einen PR machen und selbst
   mergen. Liegen dort schon Agents oder Skills, die nicht vom Harness stammen, bricht install ab,
   statt sie zu überschreiben. Dann zuerst die alten Dateien entfernen. Bei Heimro und
   Open ClubManager regeln das die Migrationspläne.
3. **Bot-Rechte:** `nordbrise-agent` bekommt Write auf dem Projekt. Auf `nordbriselabs/harness`
   bekommt er nur **Triage**. **Sonst niemand mit Schreibrecht auf dem Projekt.** Der Lesefilter
   vertraut den Logins von dir und dem Bot. Das ist nur sicher, solange niemand sonst schreiben
   darf. Das Token des Bots hat keinen `workflow`-Scope (Fine-grained: keine Permission
   „Workflows“), damit er keine Workflows ändern kann. Unter Settings → Actions → General →
   Workflow permissions wählst du „Read repository contents and packages permissions“.
4. **Ruleset für `main`** (Settings → Rules → Rulesets):
   - Pull Request erforderlich, 0 Freigaben
   - nur Squash-Merges. Unter Settings → General → Pull Requests stellst du die Squash-Nachricht
     auf „Pull request title“, damit der Conventional-Commit-Titel im Log landet.
   - Required checks: `guardrails` (in der Liste heißt er `guardrails / guardrails`) und die
     Projekt-Checks
   - Merge Queue an
   - „Require review from Code Owners“ an. Das schützt die Regel-Dateien, die in `CODEOWNERS`
     stehen. Normale Bot-PRs mergen ohne dich.
   - Bypass: Rolle „Repository admin“, Modus „For pull requests only“. Du bist der einzige Code
     Owner und kannst deine eigenen PRs nicht freigeben. So mergst du sie trotzdem.
   - Zweites Ruleset für Tags, Ziel `v*` oder alle Tags: Erstellen, Ändern und Löschen
     beschränken, Bypass nur „Repository admin“. So legst nur du Tags an.
5. **Ruleset im Harness-Repo:** Auch hier „Require review from Code Owners“ an, mit demselben
   Bypass. Jede Änderung am Harness landet über die Update-PRs in allen Projekten.
6. **Cloud-Umgebung „Autopilot“** in claude.ai mit der Umgebungsvariable
   `HARNESS_AUTONOMOUS=1`. Ohne sie stoppt sich der Lauf selbst und meldet „Guard nicht aktiv“.
   Setz dort nie `HARNESS_PROPOSAL_DAYS`: außerhalb des Sandbox-Repos bricht das
   Milestone-Werkzeug dann ab.
7. **Automatischer Harness-Sync:** Nach jedem Merge auf `main` im Harness-Repo öffnet der Workflow
   `sync-projects` in jedem Projekt den Update-PR, sobald der `self-test` grün ist. Dafür legst du
   im Harness-Repo das Secret `HARNESS_SYNC_TOKEN` an: ein Fine-grained-Token von
   `nordbrise-agent`, nur für die Projekt-Repos, mit Contents und Pull requests auf Read and write,
   ohne „Workflows“. Ein neues Projekt trägst du in die `matrix` des Workflows ein. Von Hand
   startest du den Sync unter Actions → sync-projects → Run workflow. **Derzeit pausiert** (PR #10):
   nur von Hand, fortsetzen per `workflow_run`-Block. Der Orchestrator ruft `sync.mjs` weiter auf.
8. **Routine** in dieser Umgebung: Prompt `/orchestrate`, alle 4 Stunden, Benachrichtigungen der
   Routine aus. Die Pushes zu den vier Milestone-Momenten schickt der Lauf selbst.

## Anhalten

Setz das Label `autopilot-stop` am Issue „Autopilot“. Zum Weitermachen entfernst du es wieder.
Nach der Meldung „Guard nicht aktiv“ ist das Label schon gesetzt. Prüf dann die Umgebung, bevor
du es entfernst.

## Wenn etwas hängt

- Die Kommentare im Issue „Autopilot“ sind das Protokoll aller Läufe.
- Eine Sperre (`autopilot-running`) ohne laufenden Lauf gilt nach 3 Stunden als veraltet, der
  nächste Lauf übernimmt.
- „Lauf mit Fehler abgebrochen“: Ein Werkzeug ist gescheitert. Der nächste Lauf versucht es erneut. Kommt die Meldung bei jedem Lauf, schau in den Lauf in claude.ai.
- Meldet der Bericht beim Harness-Update dauerhaft `pending`, gibt es den PR dazu schon. Schau ihn dir an. Ein geschlossener Update-PR bleibt zu, bis sich das Harness ändert.
- Blockiert der Guard einen Befehl, den das Team braucht, steht das im Bericht.
