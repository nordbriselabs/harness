# KI-Schicht: Provider, Router, Laufzeit, Werkzeuge, Control Center

- Datum: 2026-12-20
- Status: umgesetzt auf `claude/sharp-gauss-jl6b65`, wartet auf Review durch den Gründer
- Code: `lib/`, `bin/ai.mjs`, `bin/agent-run.mjs`; Konfiguration `.claude/harness.config.json` im Projekt

## 1. Ausgangslage (Audit vor dem Umbau)

Das Harness war ein reines Claude-Code-Harness. Bestandsaufnahme der Claude-Abhängigkeiten:

| Stelle | Abhängigkeit | Art |
|---|---|---|
| `agents/*.md`, `skills/*/SKILL.md` | Frontmatter und Prompts für Claude Code (Werkzeugnamen `Read`, `Bash`, `Agent` …) | Laufzeit |
| `skills/orchestrate` „Models“ | fest verdrahtet: `reviewer` mit `model: sonnet` im Fast Lane, sonst Standardmodell | Modellwahl |
| `hooks/guard.mjs` | PreToolUse-Hook von Claude Code (`tool_name`, `tool_input`) | Sicherheit |
| `bin/install.mjs` | schreibt `.claude/settings.json` (Hook-Registrierung für Claude Code) | Installation |
| Routine „Autopilot“ | claude.ai-Cloud-Umgebung, Claude-Abo | Ausführung |
| `gh-read`, `gh-write`, `enqueue`, `sync`, `metrics`, `precheck` | keine: reines Node, providerunabhängig | – |

Es gab keine Provider-Abstraktion, keinen Router, kein zentrales Modell-Config und keine
Messung pro Modell. Der einzige Ausführungsweg war Claude Code.

## 2. Architektur danach

Vier getrennte Ebenen, jede einzeln austauschbar:

```
Orchestrierung      skills/orchestrate (unverändert Claude Code)  ──  bin/agent-run.mjs (generisch)
      │                         │ fragt: ai.mjs assignments                │
Router              lib/router.mjs  (Kategorie, Stufe, Policy, Messwerte, Fallback-Kette)
      │
Agent-Laufzeit      claude-code (bestehend)   |   generic: lib/runtime.mjs (Tool-Loop, Sessions, Fallback)
      │                                                     │
Werkzeuge                                         lib/tools.mjs → hooks/guard.mjs decide() + Sandbox + Audit
      │
Modell-Provider     lib/providers/: claude-cli · anthropic · openai-compatible (OpenAI, xAI, DeepSeek, …) · gemini · ollama
```

Querschnitt: `lib/config.mjs` (eine Konfiguration), `lib/policy.mjs` (wer darf Daten bekommen),
`lib/engine.mjs` (Retry, Fallback, Abhängigkeitsgraph), `lib/store.mjs` (lokale Messwerte und Audit),
`lib/optimize.mjs` (Empfehlungen), `lib/bench.mjs` (Benchmark), `lib/control.mjs` + `bin/ai.mjs`
+ `lib/ui.mjs` (Control Center als CLI und lokale Web-Oberfläche).

### 2.1 Provider-Vertrag (`lib/providers/base.mjs`)

Jeder Adapter liefert `generate`, `stream`, `capabilities(model)`, `listModels` und gibt ein
einheitliches Ergebnis zurück: Text, Tool-Aufrufe, strukturiertes JSON, Stop-Grund, Session-ID,
Nutzung (Tokens, Kosten mit `costBasis`). Fehler sind `ProviderError` mit festen Arten (`auth`,
`rate_limit`, `timeout`, `unavailable`, `policy`, `bad_response` …); daraus folgen Retry und Fallback.
Abbruch über `AbortSignal`, Zeitlimit pro Anfrage. Alle Fehlertexte laufen durch `redact()`.

| Adapter | Fähigkeiten | Abrechnung |
|---|---|---|
| `claude-cli` | Text, Streaming, strukturiert (`--json-schema`), Sessions (`--resume`), keine nativen Tools (`--tools ""`) | Abo (`subscription`). API-Schlüssel werden aus der Kindumgebung entfernt, damit nie API-Abrechnung entsteht |
| `anthropic` | Messages API, native Tools, strukturiert über erzwungenes Tool | API, abgerechnet |
| `openai-compatible` | Chat Completions: OpenAI, xAI Grok, DeepSeek, jeder kompatible Endpunkt | API, abgerechnet |
| `gemini` | generateContent, native Tools, `responseSchema` | API, abgerechnet |
| `ollama` | lokale Modelle, nur Loopback als `local` zulässig | kostenlos, lokal |

Codex: Als Modell über `openai-compatible` nutzbar. Die Codex-CLI als eigene Laufzeit ist
bewusst nicht eingebaut (Abschnitt 5).

### 2.2 Router (`lib/router.mjs`)

1. **Klassifizieren** (`classifyTask`): Dependabot Patch/Minor und reine Doku → Fast Lane;
   Sicherheitswörter oder -Label → `security`; `bug` → `bugfix`; Conventional-Commit-Präfixe;
   sonst die Standardkategorie des Agents. Kategorien: architecture, research, coding, bugfix,
   refactor, review, security, testing, docs, maintenance.
2. **Zielstufe**: `strong` für komplexe Arbeit, `fastLaneTier` (Standard `balanced`) im Fast Lane;
   `security-reviewer` hat immer `minTier: strong`.
3. **Filtern**: Pins (Task > Agent > Kategorie), Provider- und Modell-Allowlist, Abrechnung,
   `localOnlyCategories`, Fähigkeiten der Laufzeit, Gesundheit (3 Fehler in 15 Minuten = aus).
4. **Bewerten** nach Priorität (`quality`, `speed`, `cost`, `balanced`): Eignung, Qualität,
   Tempo, Kosten, Zuverlässigkeit. Gemessene Werte ersetzen die Stufen-Schätzung erst ab
   `minSamples` (Standard 5) Läufen. Gleichstand: Reihenfolge in der Konfiguration.
5. **Ergebnis** mit Begründungen, allen Kandidaten und bis zu 3 Fallbacks. Fallbacks kommen nur
   aus derselben gefilterten Liste: ein Fallback kann die Datenpolitik nie verletzen.

Mit der Standardkonfiguration ergibt der Router genau die alte Regel: alles auf dem
Standardmodell, `reviewer` (und `implementer`) im Fast Lane auf `sonnet`. Prüfen:
`node .claude/harness/bin/ai.mjs assignments`.

### 2.3 Generische Laufzeit (`lib/runtime.mjs`, `bin/agent-run.mjs`)

Ein Tool-Loop für jedes Modell. Er nutzt native Tool-Aufrufe, wenn der Provider sie hat, sonst ein
JSON-Aktionsprotokoll über strukturierte Ausgabe (`{"action":"tool"|"final", …}`). Sessions
werden fortgesetzt, wo der Provider sie kann. Alte Tool-Ausgaben werden ab einem Budget gekürzt.
Ungültige Aktionen und Antworten ohne strukturierte Ausgabe werden bis zu zweimal neu angefragt.
Native Fehlversuche haben einen eigenen Zähler. Ist er erschöpft, gilt der Lauf als gescheitert,
nicht als Ergebnis. Token- und Kostensummen gibt es nur, wenn jeder Zug sie gemeldet hat.
Beim Wechsel auf einen Fallback-Provider bleibt der Verlauf erhalten, die Session nicht.

Der Agent-Prompt ist dieselbe Datei wie für Claude Code (`.claude/agents/<agent>.md`). Die
Rechte stehen providerneutral in der Frontmatter-Zeile `capabilities:` (Harness-Werkzeugnamen
wie `read_file`, `run_command`). Ein Test stellt sicher, dass sie genau dasselbe gewähren wie
die Claude-Code-Zeile `tools:`. Fehlt `capabilities:`, gilt `tools:` zur Kompatibilität. Die
Konfiguration kann die Rechte nur einschränken.

Projektinstruktionen lädt `lib/instructions.mjs` providerneutral, jede Datei höchstens einmal:

1. die gemeinsamen Regeln `.claude/harness/regeln.md`, immer und ausdrücklich, nicht über eine
   `@`-Zeile;
2. `AGENTS.md` als neutrale Projektdatei, aber nur, solange der Guard sie als Regeldatei schützt.
   Heute tut er das nicht. Sie wird deshalb mit Warnung ignoriert, sonst könnte ein Agent seine
   eigenen Anweisungen umschreiben. Der Vorschlag dazu steht in `docs/ai-hardening-2026-12.md`;
3. `CLAUDE.md` zur Kompatibilität. `@`-Importe werden nur eingebettet, wenn sie auf eine
   gewöhnliche Datei unter den Regelpfaden zeigen (kein Symlink). Andere Importe bleiben mit
   Warnung draußen, denn eine Datei, die ein Agent ändern kann, darf nicht die Anweisungen
   späterer Läufe bestimmen. Claude Code selbst bettet jeden Import ein.

Welche Dateien geladen wurden, steht im Lauf-Protokoll (`instructions`).

### 2.4 Werkzeugschicht (`lib/tools.mjs`)

MCP-förmige Werkzeuge (Name, Beschreibung, JSON-Schema): `read_file`, `list_files`, `search`,
`write_file`, `edit_file`, `run_command`.

- **Rechte pro Agent**, nie pauschal: Ohne Eintrag in `capabilities:` (oder, zur
  Kompatibilität, `tools:`) gibt es das Werkzeug nicht.
- **Guard**: Schreiben, Ändern und Befehle laufen durch `decide()` aus `hooks/guard.mjs`,
  zwangsweise im autonomen Modus. Es gilt also dieselbe Allowlist und derselbe
  Regel-Datei-Schutz wie in Claude Code.
- **Sandbox**: Pfade nach `realpath` nur im Projekt (auch über Symlinks). `.env`, `.git/`,
  Schlüssel und `credentials.json` sind nie lesbar.
- **Zerstörerische Aktionen** (`rm -rf`, `git reset --hard`, Force-Push, `find -delete` …)
  brauchen eine menschliche Freigabe. Es zählt nur ein wörtliches `true` des Freigabe-Callbacks.
  Kein Callback (`approve: null` in `agent-run.mjs`), `false`, ein anderer Wert oder eine
  Ausnahme bedeuten Ablehnung. Eine Freigabe hebt den Guard nie auf: Was er verbietet, bleibt
  verboten. Das Audit hält die Freigabe-Entscheidung fest (`approval`). `agent-run.mjs` hat
  keinen Freigabekanal, dort werden zerstörerische Aktionen also immer abgelehnt.
- **Befehle** laufen ohne Provider-Schlüssel in der Umgebung und mit `HARNESS_AUTONOMOUS=1`.
- **Audit**: Jeder Aufruf erzeugt einen Datensatz (Werkzeug, Ziel, Urteil, Erfolg, Dauer, Fehler).
  Er wird gekürzt und redigiert.

### 2.5 Ausführung (`lib/engine.mjs`)

`withRetry` (exponentiell, `retry-after` bis 30 s, dauerhafte Fehler nie wiederholt),
`withFallback` (weiter nur bei Fallback-Fehlerarten, nie bei `policy` oder Abbruch), `runGraph`
(Abhängigkeiten, Zyklenprüfung, **höchstens 3 parallel**, auch wenn mehr verlangt wird;
abhängige Aufgaben fehlgeschlagener Vorgänger werden übersprungen). `harness.maxParallelIssues`
ist auf 1..3 begrenzt. Ohne Benchmark gibt es keine Erhöhung.

### 2.6 Control Center

- CLI `node .claude/harness/bin/ai.mjs`. Agents dürfen nur lesen: `status`, `providers`, `agents`,
  `assignments`, `runs`, `route`, `recommend`. Alles Ändernde (`enable`, `disable`, `set`,
  `credentials`, `providers check|test`, `bench`, `serve`) verweigert das Werkzeug bei
  `HARNESS_AUTONOMOUS=1` selbst, und der Guard blockiert es zusätzlich.
- Web-Oberfläche `ai.mjs serve`: nur `127.0.0.1`, Einmal-Token im URL-Fragment (landet nicht in
  Logs), Bearer-Header, Host- und Origin-Prüfung, strikte CSP, nur JSON-POST, Darstellung nur
  per `textContent`. Reiter: Überblick, Provider, Agents, Routing, Monitoring, Benchmark,
  Empfehlungen. API-Schlüssel sind dort nur schreibbar, nie lesbar.
- Monitoring liest die lokalen Datensätze aus `lib/store.mjs`. **Gemessen** heißt: aus echten
  Läufen. Schätzungen sind gekennzeichnet (`costBasis: estimate` oder `list-price-equivalent`,
  Stufen-Prior „no measured history yet“). Ohne Preisangabe in der Konfiguration gibt es keine
  Kostenzahl.

### 2.7 Selbstoptimierung (`lib/optimize.mjs`)

Nur Empfehlungen, nie automatische Änderungen: unzuverlässige Modelle, viele Retries, schlechte
Tool-Zuverlässigkeit, langsame oder teure Modelle (nur mit Kostendaten), bessere Zuordnung aus
Messwerten, viele Fix-Runden (aus GitHub-Metriken). Jede Empfehlung nennt Beleg und Befehl. Sie
ist mit `ai.mjs set` umkehrbar. `security-reviewer` und `policy` werden nie vorgeschlagen.

## 3. Konfiguration

Eine Datei: `.claude/harness.config.json` im Projekt, nur Abweichungen vom Standard
(`DEFAULT_CONFIG` in `lib/config.mjs`). Sie liegt unter `.claude/**` und ist damit Regel-Datei:
Agents ändern sie nie, Änderungen gehen per PR über den Gründer. Ein zweites Konfigsystem gibt es
nicht. Die Validierung ist streng und lehnt unter anderem ab:

- unbekannte Schlüssel
- `maxParallelIssues` > 3
- `requireApprovalForDestructive: false`
- schwächeren `security-reviewer`
- Zugangsdaten in `headers`
- `http://` zu fremden Hosts
- „lokales“ Ollama auf fremdem Host
- Nicht-Claude-Provider auf der Laufzeit `claude-code`
- `claude-cli` mit `billing: api`

**API-Schlüssel** stehen nie in der Konfiguration. Reihenfolge: Umgebungsvariable (`apiKeyEnv`),
dann `~/.config/nordbrise-harness/credentials.json` (0600, außerhalb des Repos, nur außerhalb
autonomer Läufe gelesen). Der Guard blockiert Befehle, die diese Datei oder das State-Verzeichnis
nennen.

## 4. Sicherheit und harte Grenzen

| Anforderung | Umsetzung |
|---|---|
| Kosten immer 0 | `policy.allowBilledApi: false` sperrt alle abgerechneten APIs. Der Code setzt es nie um. Einschalten erfordert, dass der Gründer die harte Grenze 1 in `regeln.md` **und** die Konfiguration ändert. Abo-CLI und API sind getrennte Abrechnungsklassen. |
| Provider-/Modell-Allowlist | `policy.providerAllowlist`, `policy.modelAllowlist`, geprüft vor jedem Aufruf und bei der Fallback-Auswahl |
| Datenweitergabe | `data: local\|external` pro Provider, `localOnlyCategories`; kein Fallback aus der Allowlist heraus |
| Dateisystem, Shell | Sandbox und Guard (2.4) |
| Prompt-Injection | Nur Founder-/Bot-Text über gh-read. Werkzeugausgaben gehen als Daten an das Modell, nie als Anweisungen. Der Guard begrenzt die Folgen. |
| Menschliche Freigabe | zerstörerische Aktionen; im autonomen Lauf abgelehnt |
| Audit | `audit.jsonl` pro Werkzeugaufruf, `runs.jsonl` pro Lauf, lokal und redigiert |
| Keine Telemetrie | Kein Datensatz verlässt den Rechner. Netzverkehr nur zum gewählten Provider. |
| Schlüssel in autonomen Läufen | Jedes Programm eines autonomen Laufs kann die Umgebung lesen, auch über `/proc` oder eigene Skripte. Deshalb stehen dort **nie** Provider-Schlüssel. `agent-run` verweigert den Start, falls doch, und der Guard sperrt `/proc` und `/dev`. |
| Konfiguration in autonomen Läufen | Nur von `origin/main`, also so, wie du sie gemergt hast. Die Arbeitskopie wird ignoriert. |
| Claude-CLI als Modell | Ohne Werkzeuge und MCP. Eigenes 0700-Verzeichnis pro Aufruf, nur Nutzer-Einstellungen. Ohne API-, Bedrock- oder Vertex-Variablen, damit keine API-Abrechnung entsteht. |
| Grenze des Guards | Agents dürfen selbst geschriebenen Code ausführen (`npm test`, `node src/…`). Die Guard-Regeln für Store und `/proc` sind darum eine zusätzliche Schicht, keine Garantie. Die eigentliche Grenze ist, dass es auf dem Rechner eines autonomen Laufs keinen Store und keine Schlüssel gibt. |

## 5. Entscheidungen

1. **MCP**: Die Werkzeuge haben MCP-Form (Name, Beschreibung, `inputSchema`), damit jeder Provider
   sie gleich sieht. Externe MCP-Server bleiben aus (`--strict-mcp-config`). Jeder Server wäre
   neue Angriffsfläche und Netzverkehr außerhalb des Guards. Ein MCP-Server-Modus kann später
   dieselbe Werkzeugschicht anbieten.
2. **Keine Codex-CLI- oder Gemini-CLI-Laufzeit**: Deren eigene Werkzeuge liefen am Guard vorbei.
   Fremde Modelle laufen nur über die generische Laufzeit, in der jeder Werkzeugaufruf durch
   `decide()` geht.
3. **Claude Code bleibt Standard-Laufzeit**: Die Routine, der Hook und die Prompts sind erprobt
   (`docs/e2e-2026-12.md`). Die generische Laufzeit ist zusätzlich da, kein Ersatz.
4. **Keine Abhängigkeiten**: Alle Adapter nutzen `fetch` und `node:child_process` direkt. Es gibt
   keine SDKs, also auch keine mit bezahlter Stufe.
5. **Abrechnung über das Abo**: `claude-cli` entfernt `ANTHROPIC_API_KEY` und andere Schlüssel
   aus der Kindumgebung. So kann ein Schlüssel in der Umgebung nie unbemerkt API-Kosten
   auslösen.
