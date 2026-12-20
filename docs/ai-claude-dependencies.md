# Verbleibende Claude-Abhängigkeiten (Stand: Dezember 2026)

Diese Liste beantwortet eine Frage: Was braucht heute noch Claude, Claude Code oder Anthropic,
und was nicht mehr? „Nötig“ heißt, dass es ohne Claude nicht läuft. „Nur Name“ heißt, dass ein
Pfad oder Bezeichner „claude“ enthält, technisch aber nichts von Claude braucht.

## Kurzfassung

- **Die generische Laufzeit braucht Claude nicht.** `agent-run.mjs` mit Router, Werkzeugen,
  Guard, Fallback und Audit läuft ohne `claude`-Programm, ohne `ANTHROPIC_*`-Variable und mit
  abgeschaltetem Claude-Provider. Das belegt `bin/no-anthropic.test.mjs` (ein Lauf aus
  Implementierung und Review). Das Modell dort ist allerdings geskriptet: Die Qualität eines echten
  Nicht-Claude-Modells ist damit **nicht** gezeigt (siehe `docs/ai-hardening-2026-12.md`,
  Abschnitt 5).
- **Die Orchestrierung braucht Claude Code weiterhin.** Die 4-stündliche Routine, das Starten der
  Agents und die Hook-Durchsetzung des Guards für die Laufzeit `claude-code` sind Claude Code.
- **Die Standardkonfiguration ist Claude.** Ohne `.claude/harness.config.json` läuft alles wie
  vorher über das Claude-Abo.

## 1. Nötig für den heutigen Betrieb

| # | Abhängigkeit | Wo | Ersatz heute | Was ein Ersatz bräuchte |
|---|---|---|---|---|
| 1 | Routine und Orchestrator sind eine Claude-Code-Session (geplante Aufgabe in claude.ai) | `skills/orchestrate/SKILL.md`, `skills/propose-milestone/SKILL.md` | keiner | einen neutralen Orchestrator (Node-Skript mit derselben Schrittfolge), der Agents über `agent-run.mjs` startet. Größeres Vorhaben, eigenes ADR |
| 2 | Agents der Laufzeit `claude-code` starten über das Agent-Werkzeug von Claude Code | `skills/orchestrate/SKILL.md`, Abschnitt „Models“ | pro Agent `runtime: "generic"` | – (vorhanden) |
| 3 | Guard-Durchsetzung für `claude-code` über PreToolUse-Hooks in `.claude/settings.json` mit `CLAUDE_PROJECT_DIR` | `bin/install.mjs`, `hooks/guard-entry.mjs` | die generische Laufzeit ruft `decide()` direkt auf, ohne Hook | – (vorhanden) |
| 4 | Standardkonfiguration: Provider `claude` (Claude-CLI, Abo) eingeschaltet, alle Agents auf `claude-code`, Allowlist `claude`, `ollama` | `lib/config.mjs` (`DEFAULT_CONFIG`) | eigene Konfiguration (Beispiel in `docs/ai-migration.md`, Schritt 3) | eine Entscheidung des Gründers, kein Code |
| 5 | Skills im Claude-Code-Format | `skills/*/SKILL.md` | keiner | siehe 1 |
| 6 | Die Cloud-Umgebung der Routine (claude.ai Code, `ANTHROPIC_BASE_URL`) | Betrieb | keiner | eine andere Ausführungsumgebung. Kosten- und Datenfrage für den Gründer |

## 2. Optional, abschaltbar

| # | Abhängigkeit | Wo | Abschalten |
|---|---|---|---|
| 7 | Adapter `claude-cli` (Abo) | `lib/providers/claude-cli.mjs` | `"claude": {"enabled": false}`. Das Modul wird importiert, aber nie ausgeführt |
| 8 | Adapter `anthropic` (abgerechnete API) | `lib/providers/anthropic.mjs` | ist standardmäßig aus (harte Grenze 1) |
| 9 | Router-Regel: Laufzeit `claude-code` nimmt nur `claude-cli` | `lib/router.mjs`, `lib/config.mjs` | Agent auf `generic` legen |

## 3. Nur Name oder Format (technisch neutral)

| # | Abhängigkeit | Wo | Bemerkung |
|---|---|---|---|
| 10 | Verzeichnis `.claude/` für Harness, Agents, Skills und Konfiguration | `install.mjs`, `sync.mjs`, `config.mjs`, `instructions.mjs` | Der Regeldatei-Schutz hängt an `.claude/**`. Umbenennen ist eine Regeländerung |
| 11 | `CLAUDE.md` als Projektinstruktion | `regeln.md`, Agent-Texte, `templates/project/CLAUDE.md`, `lib/instructions.mjs` | Die Laufzeit liest sie nur noch zur Kompatibilität. Die gemeinsamen Regeln lädt sie selbst. `AGENTS.md` ist vorbereitet, aber erst nach dem Schutz durch den Guard aktiv |
| 12 | Branch-Präfix `claude/` | `hooks/guard.mjs`, `bin/gh-write.mjs`, `regeln.md`, Agents, Skills | Bezeichner. Umbenennen ist eine Regeländerung |
| 13 | Der Guard erwartet Claude-Code-Werkzeugnamen (`Bash`, `Write`, `Edit`, `Read` …) | `hooks/guard.mjs` (`decide`) | Die Werkzeugschicht übersetzt (`write_file` → `Write` …) |
| 14 | Frontmatter `tools:` (Claude-Code-Liste) | `agents/*.md` | Neutral ist jetzt `capabilities:`. `tools:` bleibt für Claude Code stehen. Ein Test hält beide deckungsgleich |
| 15 | Übersetzungshinweis im Prompt („Read → read_file …“) | `lib/runtime.mjs` (`NAME_MAP`) | weil Agent-Texte Claude-Code-Werkzeuge nennen |

## 4. Nicht mehr abhängig (mit diesem PR erledigt)

- Werkzeugrechte der generischen Laufzeit: aus `capabilities:`, nicht mehr aus `tools:`.
- Projektinstruktionen: `lib/instructions.mjs` lädt die gemeinsamen Regeln ausdrücklich. Die
  Laufzeit hängt nicht mehr an der Claude-spezifischen `@`-Importzeile in `CLAUDE.md`.
- Lokale OpenAI-kompatible Server ohne Schlüssel (llama.cpp, vLLM, LM Studio): Vorher verlangte
  der Adapter immer einen API-Schlüssel und war dafür unbrauchbar.
