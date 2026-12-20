# Härtungsdurchlauf der KI-Schicht vor dem Merge (Dezember 2026)

Auftrag des Gründers zu PR #10: ein zusätzlicher unabhängiger Review- und Härtungsdurchlauf in
sieben Punkten. Bestehende Sicherheitsregeln wurden nicht geändert und keine kostenpflichtigen
Dienste eingeschaltet. Was eine Freigabe braucht, steht in Abschnitt 8 als Vorschlag.

**Wichtig vorab:** In diesem Durchlauf lief **kein** Test gegen ein echtes Nicht-Claude-Modell.
Das Modell im Durchlauf ohne Anthropic ist geskriptet (Abschnitt 5). Live-Ergebnisse gibt es nur
für das Claude-Abo, aus dem ersten Durchlauf (`docs/ai-validation-2026-12.md`).

## 1. Ergebnis je Punkt

| Punkt | Ergebnis |
|---|---|
| 1. Claude-Abhängigkeiten aus der generischen Runtime, neutrale Agent-Definitionen und Instruktionen | erledigt: `capabilities:` in allen Agents, `lib/instructions.mjs`, CLAUDE.md nur noch zur Kompatibilität |
| 2. Echte Provider-Integrationstests (OpenAI, xAI) | **ausstehend**: keine Schlüssel, abgerechnet (harte Grenze 1). Eine Opt-in-Suite liegt bereit (`lib/providers/live.test.mjs`) |
| 3. Approval bei destruktiven Aktionen, `approve: null` | geprüft, 5 Befunde behoben, Testmatrix |
| 4. Installation und Update | geprüft an einer echten Kopie der Sandbox. 1 Befund (aus diesem PR) behoben |
| 5. Betrieb ohne Claude | Laufzeitpfad belegt (ohne `claude`-Programm, ohne `ANTHROPIC_*`, Claude abgeschaltet). Mit einem echten Modell **ausstehend** |
| 6. Liste der Claude-Abhängigkeiten | `docs/ai-claude-dependencies.md` |
| 7. Offene Risiken und nicht durchgeführte Live-Tests | Abschnitte 6 und 7 |

## 2. Punkt 1: neutrale Definitionen

- **Agent-Rechte**: Jede Agent-Datei hat eine Zeile `capabilities:` mit Harness-Werkzeugnamen
  (`read_file, list_files, search, …`). Die generische Laufzeit liest diese Zeile. Nur wenn sie
  fehlt, gilt zur Kompatibilität `tools:`. Eine leere Zeile heißt: keine Werkzeuge. Ein
  unbekannter Name bricht den Start ab. Die Claude-Code-Zeile `tools:` bleibt für Claude Code
  stehen. Ein Test (`lib/tools.test.mjs`) prüft für alle vier Agents, dass beide Zeilen genau
  dieselben Rechte ergeben. Kein Agent hat neue Rechte bekommen.
- **Projektinstruktionen**: `lib/instructions.mjs` lädt in fester Reihenfolge, jede Datei
  höchstens einmal:
  1. die gemeinsamen Regeln, ausdrücklich;
  2. `AGENTS.md`, nur wenn der Guard sie schützt (heute nicht, also ignoriert mit Warnung);
  3. `CLAUDE.md` zur Kompatibilität. `@`-Importe nur von Regeldateien, ohne Symlinks.

  Jede Quelle ist im Prompt markiert und steht im Lauf-Protokoll.
- **Control Center**: Es zeigt je Agent, ob die Definition neutral ist oder nur über die
  Kompatibilität läuft.

## 3. Punkt 3: Freigaben

`agent-run.mjs` übergibt `approve: null`. Geprüft wurde, was dann und bei jedem anderen Wert
passiert.

| Befund | Vorher | Jetzt |
|---|---|---|
| A. Wahrheitswert-Prüfung | Jeder „wahre“ Rückgabewert (`"no"`, `1`, `{}`) gab frei | nur ein wörtliches `true` |
| B. Ausnahme im Freigabe-Callback | brach `execute()` ab (Vertrag „wirft nie“ verletzt) | gilt als Ablehnung (`approval: error`) |
| C. Urteil nach Freigabe | immer `allowed`, auch wenn der Guard danach blockierte. Das Audit war falsch | Urteil aus dem tatsächlichen Ergebnis (`denied` bei Guard-Block) |
| D. Freigabe nicht im Audit | – | Feld `approval`: `granted`, `refused`, `unavailable`, `error` |
| E. Lücken im Muster für zerstörerische Befehle | `rm -r -f`, `git push origin +main`, `find -delete`, `xargs rm`, `git clean --force`, `git checkout .`, `git update-ref -d`, `git push --mirror` u. a. nicht erkannt | erkannt. Alltagsbefehle (`rm datei`, `git push -u origin claude/…`, `git branch -d`) bleiben frei |

**Testmatrix** (`lib/tools.test.mjs`, `bin/agent-run.test.mjs`):

- Kein Callback, `null`, `false`, `"yes"`, `1`, `{}`, `undefined`, Ausnahme, kein Funktionswert:
  jeweils abgelehnt, nichts gelöscht, Audit korrekt.
- Nur `true`: ausgeführt.
- Freigabe `true` für zehn verbotene Aktionen (z. B. `rm -rf .claude`, Force-Push,
  `git reset --hard`, `find . -delete`, `dd if=/dev/zero`): alle zehn vom Guard blockiert.
  **Eine Freigabe hebt den Guard nie auf.**
- `agent-run.mjs` Ende-zu-Ende: `rm -rf src` wird abgelehnt (`approval: unavailable`), `src/`
  bleibt.

Hinweis: Der Guard verbietet die meisten zerstörerischen Befehle ohnehin. Den Freigabe-Pfad
erreichen praktisch nur `rm -rf <Projektordner>` und `chmod -R`.

## 4. Punkt 4: Installation und Update

Geprüft an einer Kopie von `harness-sandbox` (Harness-Stand `4235f6d`). Das Update lief mit
`install.mjs` vom Branch-Stand:

- 39 Dateien geschrieben, 0 entfernt. Neu dabei: `lib/**` (ohne Tests, ohne `lib/testing/`),
  `bin/agent-run.mjs`, `bin/ai.mjs` und die übrigen neuen Werkzeuge.
- Alle relativen Importe der installierten Dateien lösen auf. Alle `lib`-Module laden.
- In der Kopie liefen `npm test` (grün), `ai.mjs status`, `agent-run.mjs` (Start mit sauberer
  Ablehnung eines nicht erlaubten Providers) und der Guard über `guard-entry.mjs`.
- Veraltete Dateien entfernt `install.mjs` über das MANIFEST. Das ist durch
  `bin/install.test.mjs` abgedeckt.
- **Tests werden absichtlich nicht vendort.** Das Projekt-`npm test` testet das Projekt. Die
  Harness-Tests laufen im Harness-CI (`self-test.yml`).
- **Konfiguration wird nicht installiert.** Ohne `.claude/harness.config.json` gelten die
  Standardwerte, also Verhalten wie vor dem PR. Die Datei ist eine Regeldatei und kommt nur
  vom Gründer.

**Befund F (Fehler aus diesem PR):** Der erste Teil des PR hatte dem Guard eine Prüfung für die
Lese-Werkzeuge gegeben (`checkRead`: `/proc`, `/dev`, Credential-Store). `install.mjs`
registrierte dafür aber keinen Hook-Matcher. In Claude-Code-Sitzungen lief die Prüfung also nie.
Jetzt gibt es den Matcher `^(Read|Grep|Glob|LS|NotebookRead)$`. Er ist Ende-zu-Ende über
`guard-entry.mjs` geprüft: Normale Projektdateien bleiben lesbar, `/dev/zero` und `/proc/1`
werden blockiert. Das ändert keine bestehende Regel. Es macht eine Regel wirksam, die dieser PR
eingeführt und dokumentiert hat. Wer sie nicht will, entfernt die Zeile in `MATCHERS`.

## 5. Punkte 2 und 5: Integrationstests und Betrieb ohne Claude

### 5.1 Was lief (simuliert, kein Live-Ergebnis)

`bin/no-anthropic.test.mjs` ist Teil der normalen Testsuite.

| Echt | Nicht echt |
|---|---|
| Installation in ein frisches Projekt, das installierte `agent-run.mjs` als Kindprozess, Laden und Prüfen der Konfiguration, Router, Fallback, HTTP-Adapter `openai-compatible`, Werkzeuge mit Guard, Dateiänderung, `node --test`, Lauf- und Audit-Protokoll | Das Modell: zwei Loopback-HTTP-Server antworten mit geskripteten Chat-Completions |

Bedingungen:

- Claude-Provider `enabled: false`.
- Alle vier Agents auf `runtime: generic`.
- Allowlist nur mit zwei lokalen Endpunkten.
- Kein `claude` auf dem `PATH`, keine `ANTHROPIC_*`/`CLAUDE*`-Variable.

Ablauf und Ergebnis:

1. Der Implementer liest `src/median.mjs`.
2. Endpunkt A fällt aus (503). Der Fallback geht auf B, mit dem gesamten Verlauf inklusive des
   ersten Werkzeugergebnisses. Das ist die Session-Fortsetzung über einen Providerwechsel hinweg.
3. Der Implementer ändert die Datei, `node --test` wird grün.
4. Der Reviewer prüft mit `node --test` und meldet „clean“.
5. Kein Endpunkt hat einen Schlüssel bekommen, alle Läufe stehen auf `local-a`/`local-b`.

Damit ist gezeigt, dass die Laufzeit nichts von Claude braucht. **Nicht gezeigt** ist, wie gut
ein echtes Nicht-Claude-Modell Werkzeuge bedient.

### 5.2 Befund G (behoben)

Der Adapter `openai-compatible` verlangte immer einen API-Schlüssel. Lokale Server ohne
Schlüssel (llama.cpp, vLLM, LM Studio) waren damit nicht nutzbar, obwohl die Doku sie nannte.
Jetzt gilt: Ohne `apiKeyEnv` wird kein Schlüssel gesendet. Mit `apiKeyEnv`, aber ohne
Schlüssel, bleibt es ein `auth`-Fehler (Test in `openai-compatible.test.mjs`).

### 5.3 Vorbereitet, aber nicht gelaufen

- **Opt-in-Live-Suite** `lib/providers/live.test.mjs` mit sechs Tests:
  - Text;
  - strukturierte Ausgabe;
  - vollständiger Tool-Loop mit Dateiänderung;
  - Fehlerklassifikation (unbekanntes Modell, falscher Schlüssel);
  - Fallback;
  - Fortsetzung über mehrere Züge.

  Ohne `HARNESS_LIVE=1`, Provider, Modell und Schlüssel werden alle sechs übersprungen, und in
  autonomen Läufen immer. Aufruf siehe Dateikopf.
- **Lokales Modell**: Qwen2.5-3B-Instruct (GGUF Q4_K_M, sha256 `48f4925d…5e5e`, gegen den
  Registry-Digest geprüft) und `llama-server` aus dem Quellcode von llama.cpp liegen in der
  Session bereit. **Der Start des Servers wurde vom Berechtigungssystem dieser Session
  blockiert.** Die Live-Tests gegen das lokale Modell und der Entwicklungsdurchlauf mit einem
  echten Nicht-Claude-Modell sind deshalb nicht gelaufen. Sie brauchen die Freigabe des
  Gründers (Abschnitt 8).

## 5a. Unabhängige Reviews dieses Durchlaufs

Zwei Reviews (Sicherheit, Korrektheit) prüften den Diff, ohne die Befunde oben zu kennen. Alle
Befunde sind behoben und mit Tests abgedeckt:

| Befund | Schwere | Korrektur |
|---|---|---|
| H. Anführungszeichen verstecken zerstörerische Befehle (`rm "-rf" src`, `r''m -rf`, `git "stash" drop`). Der Guard erlaubte sie, sie liefen also ohne Freigabe | mittel | Die Prüfung läuft zusätzlich auf den Wörtern jedes Segments nach Entfernen der Anführungszeichen, mit demselben Parser wie der Guard |
| I. Quadratische Regex-Laufzeit bei sehr langen Befehlen (150 KB: ca. 10 s, synchron) | niedrig | Befehle über 16 KB gelten als zerstörerisch (Freigabe nötig) |
| J. `@`-Importe in `CLAUDE.md` folgten Symlinks (auch aus dem Projekt hinaus, etwa zum Credential-Store) und bezogen von Agents beschreibbare Dateien ein | niedrig | nur gewöhnliche Dateien unter den Regelpfaden, Pfad ohne Symlink |
| K. Ein `regeln.md` im Projektwurzelverzeichnis (beschreibbar) galt als gemeinsame Regeln | niedrig | nur noch im Harness-Repo selbst |
| L. Muster mit `.*` trafen über `&&` und `\|` hinweg (`rm a && grep -rn x`), Fehlalarme | niedrig | Muster enden an Befehlsgrenzen |
| M. Leere Zeile `capabilities:` gab alle Werkzeuge | niedrig | leer heißt keine Werkzeuge |
| N. Der neue Test hing vom Ort von `node` ab und hinterließ Temp-Dateien | niedrig | eigener `PATH` mit nur `node` und `bash`, Aufräumen |

## 6. Nicht durchgeführte Live-Tests

| Test | OpenAI | xAI Grok | Lokal (llama.cpp) | Gemini / DeepSeek / Ollama / Anthropic-API | Claude-Abo (CLI) |
|---|---|---|---|---|---|
| Tool-Loop vollständig | ausstehend | ausstehend | ausstehend | ausstehend | **live ok** (Läufe 1, 10) |
| Dateiänderungen | ausstehend | ausstehend | ausstehend | ausstehend | **live ok** (Lauf 10, 27/27 Tests) |
| Strukturierte Ausgabe | ausstehend | ausstehend | ausstehend | ausstehend | **live ok** (JSON-Protokoll) |
| Fehlerbehandlung | ausstehend | ausstehend | ausstehend | ausstehend | **live ok** (`bad_response`, Lauf 4) |
| Fallback | ausstehend | ausstehend | ausstehend | ausstehend | nur Mock |
| Session-Fortsetzung | ausstehend | ausstehend | ausstehend | ausstehend | nur Mock |
| Entwicklungsdurchlauf ohne Anthropic | – | – | ausstehend (nur simuliert, 5.1) | ausstehend | – |

Gründe:

- **OpenAI, xAI, Gemini, DeepSeek, Anthropic-API**: Es gibt keine Schlüssel. Die Dienste werden
  abgerechnet (harte Grenze 1, „keine zusätzlichen kostenpflichtigen Dienste“). Die Hosts sind in
  dieser Umgebung nicht freigegeben.
- **Lokal**: Der Serverstart wurde blockiert.
- **Ollama**: In dieser Umgebung nicht installierbar.
- **Bekannte Unsicherheiten, live ungeprüft:**
  - OpenAI-Reasoning-Modelle verlangen `max_completion_tokens` statt `max_tokens`. Der Adapter
    sendet `max_tokens`, das ergäbe dort `invalid_request`.
  - Gemini akzeptiert nur eine Teilmenge von JSON Schema.
  - Grok-Modelle können strukturierte Ausgabe anders unterstützen.
- **Claude Code mit `capabilities:`**: Dass Claude Code die unbekannte Frontmatter-Zeile
  ignoriert, ist plausibel (unbekannte Schlüssel), aber in dieser Session nicht mit einem echten
  Agent-Start belegt. Prüfung: der erste Routinelauf nach dem Harness-Update-PR.

## 7. Offene Sicherheitsrisiken

| # | Risiko | Schwere | Stand |
|---|---|---|---|
| 1 | Agents führen eigenen Code aus (`npm test`, eigene Skripte). Damit können sie Dateien löschen oder Netzwerk nutzen, ohne dass Guard oder Destruktiv-Muster es sehen. Es gibt keine Betriebssystem-Sandbox in der generischen Laufzeit | hoch | Guard, Muster und Werkzeug-Sandbox sind eine zusätzliche Verteidigungslinie, keine Grenze. Gilt genauso für die Laufzeit `claude-code`. Netzwerkgrenze ist die Umgebung (Cloud-Allowlist) |
| 2 | Kleine lokale Modelle sind anfälliger für Prompt-Injection in Werkzeugergebnissen | mittel | Nicht live getestet. Der Guard blockiert die üblichen Folgeaktionen unabhängig vom Modell |
| 3 | `AGENTS.md` ist keine geschützte Regeldatei | mittel | Die Laufzeit ignoriert sie deshalb. Vorschlag in Abschnitt 8 |
| 4 | `@`-Importe in `CLAUDE.md`, die auf ungeschützte Dateien zeigen, kann ein Agent ändern und so die Anweisungen späterer Läufe beeinflussen | mittel | In der generischen Laufzeit behoben (Befund J). In Claude Code bleibt es so, Abhilfe: nur Regeldateien importieren |
| 5 | Audit und Lauf-Protokoll liegen im Cloud-Container nur, solange er lebt | mittel | Langfristige Zahlen weiter über `metrics.mjs`. Kein externer Dienst (harte Grenze 2) |
| 6 | Ein Agent kann `agent-run.mjs` selbst aufrufen (verschachtelter Lauf) | niedrig | Gleiche Konfiguration, gleicher Guard, keine Schlüssel. Er bekommt keine zusätzlichen Rechte |
| 7 | Credential-Store ist eine Klartextdatei (0600) auf dem Rechner des Gründers | niedrig | Nur außerhalb autonomer Läufe nutzbar. Für Agents vom Guard gesperrt |
| 8 | Nicht-autonome Läufe lesen die Konfiguration aus der Arbeitskopie, nicht von `origin/main` | niedrig | bewusst so (Gründer-Sitzung) |
| 9 | Das Destruktiv-Muster bleibt eine Heuristik. `write_file` kann ungeschützte Dateien überschreiben | niedrig | Git stellt sie wieder her. Regeldateien sind geschützt |
| 10 | Der neue Read-Hook kostet pro Lesezugriff einen Node-Start und sperrt auch Projektdateien namens `credentials.json` | niedrig | gewollt streng |
| 11 | `ANTHROPIC_BASE_URL` wird an die Claude-CLI weitergereicht | niedrig | nötig für die gehostete Umgebung. Enthält keinen Schlüssel |
| 12 | (behoben) `loadAgent` nahm `agents/<name>.md`, wenn `.claude/agents/<name>.md` fehlte. In Projekten ist `agents/` keine Regeldatei | – | Fallback nur noch im Harness-Repo (Test in `lib/runtime.test.mjs`) |

## 8. Vorschläge, die eine Freigabe des Gründers brauchen

1. **`AGENTS.md` als Regeldatei schützen.** Dafür in `hooks/rule-paths.mjs` und in der
   CODEOWNERS-Vorlage ergänzen: `/(^|\/)AGENTS\.md$/i`. Danach lädt die Laufzeit `AGENTS.md`
   automatisch als neutrale Projektdatei (der Code ist vorbereitet und getestet). Ohne Freigabe
   unverändert.
2. **Live-Test gegen ein lokales Modell erlauben.** Gemeint ist der Start von `llama-server`
   (127.0.0.1, kein Netz nach außen, kostenlos) in dieser Session. Danach laufen die Live-Suite
   und ein Entwicklungsdurchlauf ohne Anthropic gegen ein echtes Modell.
3. **OpenAI/xAI live**: Das ist nur über eine Änderung der harten Grenze 1 und mit Schlüsseln
   möglich, also eine Kostenentscheidung des Gründers. Die Suite ist vorbereitet.
4. **Neutraler Orchestrator** (Abhängigkeit 1 in `docs/ai-claude-dependencies.md`): Das wäre ein
   eigenes Vorhaben mit ADR, nicht Teil dieses PR.
