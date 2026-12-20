# Migration auf die KI-Schicht

Kurz: **Für bestehende Projekte ändert sich nichts, bis du es willst.** Ohne
`.claude/harness.config.json` gilt die Standardkonfiguration. Sie ergibt genau das bisherige
Verhalten: Claude Code, Abo, Standardmodell, `sonnet` im Fast Lane.

## Schritt 1: Harness-Update mergen (automatisch)

Der nächste Lauf öffnet wie immer den PR „Harness-Update <sha7>“. Neu darin sind:

- `.claude/harness/lib/` (KI-Schicht, ohne Tests)
- `.claude/harness/bin/ai.mjs` und `agent-run.mjs`
- der erweiterte Guard
- der Absatz „Models“ in `orchestrate`

Prüfen und mergen wie jedes Update. Danach ruft `orchestrate` einmal pro Lauf
`ai.mjs assignments` auf. Scheitert der Aufruf, gilt die alte Regel weiter.

## Schritt 2: Stand ansehen (optional)

In einer Live-Session, also nicht autonom, im Projektordner:

```
node .claude/harness/bin/ai.mjs status        # Provider, Policy, Zuordnung
node .claude/harness/bin/ai.mjs assignments   # welches Modell welcher Agent bekommt
node .claude/harness/bin/ai.mjs serve         # Web-Oberfläche auf 127.0.0.1, URL mit Einmal-Token
```

## Schritt 3: Weitere Provider (nur mit Entscheidung des Gründers)

- **Lokal und kostenlos (Ollama)**: Erlaubt die harte Grenze 1 schon. Ollama auf dem Rechner
  installieren und ein Modell laden. Dann kommt in die Konfiguration:
  `"providers": {"ollama": {"enabled": true, "models": [{"id": "qwen2.5-coder:14b", "tier": "balanced"}]}}`.
  Anschließend `ai.mjs providers test ollama`. Achtung: Ollama läuft nur auf deinem Rechner, nicht in
  der Cloud-Routine.
- **Lokal und kostenlos (OpenAI-kompatibler Server: llama.cpp, vLLM, LM Studio)**: Ebenfalls
  erlaubt. Ohne `apiKeyEnv` sendet der Adapter keinen Schlüssel. `billing: "free"` und
  `data: "local"` sind nur mit einer Loopback-Adresse gültig:
  `"providers": {"local": {"type": "openai-compatible", "enabled": true, "billing": "free", "data": "local", "baseUrl": "http://127.0.0.1:8088/v1", "models": [{"id": "qwen2.5-3b", "tier": "fast"}]}}`
  und `"local"` in `policy.providerAllowlist`. Ganz ohne Anthropic: zusätzlich
  `"claude": {"enabled": false}` und alle Agents auf `"runtime": "generic"`
  (Beispiel: `bin/no-anthropic.test.mjs`). Dann braucht es mindestens ein Modell mit
  `"tier": "strong"`, sonst hat `security-reviewer` (`minTier: strong`) keine Zuordnung.
- **Abgerechnete APIs (OpenAI, xAI, Gemini, DeepSeek, Anthropic-API)**: Gesperrt durch die harte
  Grenze 1 („Kosten immer 0“). Einschalten erfordert zwei Änderungen durch dich. Erstens die harte
  Grenze in `regeln.md` im Harness-Repo. Zweitens in `.claude/harness.config.json`:
  `policy.allowBilledApi: true`, den Provider in `policy.providerAllowlist`, `enabled: true`, Modelle
  mit `price`. Den Schlüssel setzt du mit `ai.mjs credentials set <provider>` (Eingabe über stdin,
  0600, außerhalb des Repos) oder als Umgebungsvariable der Cloud-Umgebung. Danach
  `ai.mjs providers test <provider>`. Eine erfolgreiche Anmeldung allein zählt nicht: Erst der Test
  aus Text, JSON, Tool-Aufruf und Streaming zeigt, dass der Provider funktioniert.

## Schritt 4: Agents auf einen anderen Provider legen

`orchestrate` startet Agents über Claude Code. Fremde Modelle laufen nur über die generische
Laufzeit, damit jeder Werkzeugaufruf durch den Guard geht:

```json
{ "agents": { "reviewer": { "runtime": "generic", "provider": "ollama", "model": "auto" } } }
```

`orchestrate` ruft für diesen Agent dann `agent-run.mjs` mit `--provider` und `--model` aus der Zuordnung auf. Die Validierung lehnt einen
Nicht-Claude-Provider auf der Laufzeit `claude-code` ab. `security-reviewer` bleibt immer auf der
starken Stufe.

Für die Cloud-Routine gilt: **keine Provider-Schlüssel in der Umgebung „Autopilot“.** Agents
könnten sie lesen, und `agent-run` verweigert dann den Start. Abgerechnete Provider sind für die
Routine ohnehin gesperrt. Autonome Läufe lesen die Konfiguration von `origin/main`: Eine Änderung
wirkt erst, wenn sie gemergt ist.

## Zurück

Datei `.claude/harness.config.json` löschen (per PR). Dann gilt wieder die Standardkonfiguration.
Eine Empfehlung aus `ai.mjs recommend` nimmst du mit demselben `ai.mjs set` zurück, mit dem du sie
übernommen hast.

## Was nicht migriert wird

- Die Routine bleibt Claude Code in claude.ai: Der Guard ist dort als Hook erprobt.
- `gh-read`, `gh-write`, `enqueue`, `sync`, `metrics` und `precheck` sind unverändert.
- Messwerte der KI-Schicht liegen lokal (`~/.nordbrise-harness/<projekt>` oder `HARNESS_STATE_DIR`).
  In Cloud-Läufen leben sie nur so lange wie der Container. Langfristige Zahlen kommen weiter aus
  `metrics.mjs`.
