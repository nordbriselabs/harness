# Architektur: Zentrale, Cloud-Agenten und Runner (Phase 2.1)

Dieses Dokument beschreibt, was wo läuft und wer was darf. Einzelheiten stehen in:

| Thema | Dokument |
|---|---|
| Installation auf einem Hetzner-VPS | `docs/CLOUD_DEPLOYMENT.md` |
| Welche Anbieter wie angebunden sind | `docs/PROVIDER_INTEGRATIONS.md` |
| YubiKey/FIDO2-Anmeldung, Rollen, Sitzungen | `docs/WEBAUTHN_SECURITY.md` |
| Notfallzugang | `docs/RECOVERY.md` |
| Betrieb, Backups, Updates, Kosten | `docs/OPERATIONS.md` |
| Zentrale aus Phase 2 (Aufgaben, Spezialisten, Freigaben) | `docs/central-manager.md` |

## 1. Ist-Zustand vor Phase 2.1 und was erhalten bleibt

Phase 1 (Autopilot, Guard, Routinen) und Phase 2 (Zentrale, Spezialisten, Freigaben, Policy-Engine,
Provider-Schicht `lib/providers/`) bleiben unverändert in Funktion. Phase 2.1 baut darauf auf.

- **Provider-Abstraktion:** wiederverwendet. API-Agenten (Art B) laufen weiter über
  `lib/providers/` und den Phase-1-Agenten-Loop.
- **Policy-Engine, Tool-Guard, Freigaben:** wiederverwendet. Cloud-Aufgaben sind eine neue
  Freigabeart, `cloud-agent-run`, im selben Freigabesystem.
- **Ablage:** wiederverwendet: dieselbe dateibasierte Ablage mit Audit-Log, keine externe
  Datenbank. Neu sind die Sammlungen `users`, `credentials`, `enrollments`, `secrets`,
  `cloudtasks`, `runners` und `runnerjobs`.

**Ersetzt** wurde nur der Passphrasen-Login aus Phase 2 (`auth.mjs`). Grund: Die Anforderung
schließt eine reine Passwortanmeldung ausdrücklich aus. An seine Stelle tritt WebAuthn
(`identity.mjs`, `webauthn.mjs`, `sessions.mjs`). Bestehende Daten werden automatisch migriert:
Schema 1 → 2 sichert den Zustand zuerst als tar-Archiv und entfernt dann die alte Passphrasen-Datei.

## 2. Zielbild

```
                Internet (HTTPS, nur Port 443/80)
                          │
            ┌─────────────▼──────────────────────────── Hetzner-VPS (CX23, keine GPU) ─┐
            │  Caddy (TLS, Let's Encrypt)                                              │
            │     │                                                                    │
            │  Container "manager" (uid 10001, read-only, keine Capabilities)          │
            │     Control Center (WebAuthn-Login, Rollen)                              │
            │     Orchestrierung, Scheduler, Freigaben, Policy, Audit                  │
            │     Provider-Routing (Art B), Cloud-Aufgaben (Art A/C)                   │
            │     Ablage /data (Datensätze, Audit-Log, Gedächtnis)                     │
            │     verschlüsselte Zugänge (AES-256-GCM, Hauptschlüssel als Datei)       │
            │     │ 127.0.0.1:4780                                                     │
            │  Sandbox-Runner (systemd, Benutzer nordbrise-runner, uid 10002)          │
            │     führt Befehle der Spezialisten in bubblewrap aus:                    │
            │     kein Netz, nur der Projektordner, keine Umgebung, eigene uid         │
            └──────────────────────────────────────────────────────────────────────────┘
                 │ GitHub REST (Token nur für die nötigen Repos)    │ Anthropic API
                 ▼                                                  ▼
          GitHub: Branches, PRs, Actions-Läufe        Claude Managed Agents (Sitzungen)
          (Claude/Codex/Gemini in Actions)

     optional: eigener Rechner ── lokaler Runner (ausgehend, Ed25519) ── Claude CLI / Codex CLI
```

Auf dem VPS laufen **kein lokales Sprachmodell und keine GPU**. Modelle laufen beim Anbieter.
Lokal über `http://localhost:4780` funktioniert alles weiter wie bisher. Der Server-Modus wird
nur mit `NORDBRISE_PUBLIC_ORIGIN` aktiv.

## 3. Drei Ausführungsarten

| Art | Wo das Modell arbeitet | Wo Werkzeuge laufen | PC nötig? | Anbieter |
|---|---|---|---|---|
| **A: native Cloud-Agenten** | beim Anbieter | beim Anbieter (Container von Anthropic bzw. GitHub-Runner) | nein | Claude Managed Agents; Claude Code, Codex und Gemini CLI in GitHub Actions |
| **B: API-Agenten** | Modell-API des Anbieters | Sandbox-Runner auf dem VPS (bubblewrap) | nein | Phase-1/2-Provider: anthropic, openai, google, xai, deepseek, ollama (nur lokal) |
| **C: lokaler Runner** (optional) | Claude CLI bzw. Codex CLI auf dem eigenen Rechner, mit der eigenen Anmeldung | eigener Rechner, Git-Worktree | ja | Claude Code CLI, Codex CLI |

CLI-, API- und Cloud-Agenten sind verschiedene Ausführungsmodelle und werden nicht vermischt.
Die Abo-Anmeldung der Claude CLI wird **nie** auf den Server kopiert. Wer sein Abo ohne
eingeschalteten PC nutzen will, legt den offiziellen `CLAUDE_CODE_OAUTH_TOKEN` als Secret in
GitHub ab (Art A, Claude Code in GitHub Actions). Die Zentrale sieht diesen Token nie.

Abgerechnete Anbieter (Managed Agents, Codex/Gemini in Actions, alle API-Provider der Art B) sind
standardmäßig aus. Jede Aufgabe braucht eine eigene Freigabe mit Budget. Die Zentrale wechselt
nie still von Abo auf API.

## 4. Einheitliche Schnittstelle für Cloud-Agenten

`lib/cloud/agents.mjs` definiert für jeden Anbieter dieselben acht Operationen:

`createTask`, `startTask`, `getTaskStatus`, `getTaskResult`, `cancelTask`, `getTaskLogs`,
`getArtifacts`, `getRepositoryChanges`.

Bietet ein Anbieter eine Operation offiziell nicht an, wirft der Adapter `UnsupportedOperation`
mit der Begründung. Es wird nichts nachgebaut oder vorgetäuscht. Die Oberfläche (Reiter
„Cloud-Agenten“) zeigt die Matrix mit allen Begründungen.

Adapter:

- `lib/cloud/managed-agents.mjs`: Anthropic Managed Agents (REST, Beta)
- `lib/cloud/github-workflow.mjs`: GitHub Actions per `workflow_dispatch`
- `lib/cloud/local-runner.mjs`: Aufträge an den lokalen Runner

`lib/cloud/service.mjs` steuert den Lebenszyklus:

```
angelegt → wartet auf Freigabe → startet → läuft → Prüfung (PR als Entwurf) → Zusammenführung angefragt → zusammengeführt
                       ↘ abgelehnt                 ↘ fehlgeschlagen / abgebrochen
```

## 5. GitHub als Übergabeschicht

- Jede Aufgabe bekommt einen eigenen Branch `nordbrise/<aufgabe>-<slug>` von der aktuellen Basis.
- **Branch-Sperre:** Ein Branch gehört genau einer laufenden Aufgabe. Eine zweite Aufgabe auf
  demselben Branch wird abgewiesen. Agenten schreiben nie auf `main`.
- Nach dem Lauf vergleicht die Zentrale Basis und Branch über die GitHub-Compare-API und legt
  einen **Entwurfs-PR** an.
- Zusammengeführt wird nur über eine eigene Freigabe `git-merge`. Sie ist an den geprüften
  Head-SHA gebunden: Ändert sich der Branch danach, ist die Freigabe ungültig.
- Änderungen unter `.github/` werden von den Workflow-Vorlagen und vom lokalen Runner verweigert.
  Ein Agent kann so keine Workflows einschleusen.

## 6. Sicherheitsgrenzen

| Grenze | Umsetzung |
|---|---|
| Projektcode nie mit Serverrechten | Manager-Container: uid 10001, read-only, `cap_drop: ALL`, `no-new-privileges`. Befehle der Spezialisten laufen im Server-Modus nur im Sandbox-Runner (bubblewrap: `--unshare-all`, `--clearenv`, Projektordner als `/work`, uid 1000, kein Netz). Ohne Sandbox werden Befehle im Server-Modus verweigert (fail closed). Der Runner hat eine eigene uid/gid (10002), getrennt vom Manager (10001): Hauptschlüssel, Daten der Zentrale und nicht freigegebene Projekte sind für ihn per Dateirecht gesperrt (`deploy/isolation.mjs`). |
| Projekte voneinander getrennt | Ein Befehl sieht nur seinen eigenen Projektordner. Die Registry verhindert überlappende Ordner. Runner haben eine Projektliste. |
| Geheimnisse nicht in Prompts oder Logs | Zugänge liegen AES-256-GCM-verschlüsselt in der Ablage. Ihre Werte werden in Audit, Logs und Antworten geschwärzt. Spezialisten und Cloud-Agenten bekommen nie Provider-Schlüssel. Prompts enthalten keine Zugänge. |
| Prompt-Injection | Aufgabentexte von Agenten sind Daten. Die Zentrale setzt ihre Regeln vor jeden Cloud-Prompt. Agenten haben nur Dateiwerkzeuge (Claude: Read/Edit/Write/Glob/Grep, keine Shell). Ergebnisse kommen nur als Branch an und werden vor dem Merge geprüft. |
| Destruktive Aktionen | Freigabe durch einen Menschen; als kritische Freigabe zusätzlich mit Hardware-Schlüssel. |
| Kosten | Abgerechnete Anbieter sind aus. Je Aufgabe gibt es ein Budget und eine Obergrenze (Owner, mit Schlüssel). Managed Agents mit hartem `session.budget`. |
| Git-Merges | Nur nach eigener Freigabe für genau diesen SHA. Die Zentrale merged nie selbst ohne Freigabe. |
| Runner | Keine Admin-Rechte, keine Provider-Zugänge, kein Hauptschlüssel. Anmeldung getrennt vom Admin-Login. |

## 7. Runner-Protokoll

Ein Runner verbindet sich immer **ausgehend** mit der Zentrale. Kein Rechner wird ins Internet
geöffnet.

1. **Registrierung:** Der Owner legt den Runner im Control Center an (kritische Aktion, mit
   Schlüssel bestätigt). Er bekommt einen Einmal-Token, 30 Minuten gültig; gespeichert wird nur
   sein Hash. Der Runner erzeugt ein Ed25519-Schlüsselpaar und schickt nur den öffentlichen
   Schlüssel. Der private Schlüssel bleibt in `runner-key.pem` (0600).
2. **Anmeldung:** Die Zentrale schickt eine Nonce, gültig 60 s. Der Runner signiert
   `nordbrise-runner-v1\n<runnerId>\n<nonce>` und bekommt dafür einen Zugangstoken, 10 Minuten
   gültig. Die Zentrale hält ihn nur im Speicher, als Hash.
3. **Aufträge:** Der Runner holt Aufträge per Long-Poll unter `/runner/v1/*` ab. Dort gilt nur der
   Bearer-Token; Cookies werden ignoriert. Unter `/api/*` wird umgekehrt der Bearer-Token
   ignoriert.
4. **Widerruf:** Der Owner widerruft einen Runner mit Schlüssel. Seine Tokens sind sofort ungültig.

Fehlversuche werden je Client gedrosselt und im Audit protokolliert. Ein Agent-Job braucht
keinen YubiKey. Der Mensch bestätigt die **Freigabe** und nicht jeden Job.

## 8. Rollen und Freigaben

Vier Rollen, alle serverseitig geprüft: Owner, Projektmanager, Operator, Nur lesen (Tabelle in
`docs/WEBAUTHN_SECURITY.md`).

Kritische Aktionen brauchen die Owner-Rolle **und** eine frische WebAuthn-Bestätigung für genau
diese Aktion (Step-up):

- Schlüssel, Benutzer, Zugänge, Runner, Kostenlimits, Sicherheitseinstellungen
- kritische Freigaben: destruktiv, kostenpflichtig, Merge, Cloud-Lauf

Jede dieser Aktionen steht im Audit-Log mit Person, Zeit und Ergebnis.

## 9. Was getestet ist und wie

| Bereich | Test | Echt oder Mock |
|---|---|---|
| WebAuthn (Registrierung, Anmeldung, Replay, falscher Origin, widerrufener Schlüssel, zwei Schlüssel, Recovery) | `lib/manager/webauthn.test.mjs`, `auth-http.test.mjs` | echte Bibliothek, Software-Authenticator mit echten Signaturen. Zusätzlich im Browser mit dem virtuellen Authenticator von Chromium (CDP). Ein physischer YubiKey wurde in dieser Umgebung nicht getestet. |
| Sitzungen, CSRF, Rollen, Ablauf | `auth-http.test.mjs`, `server.test.mjs` | echter HTTP-Server |
| Cloud-Schnittstelle und Adapter | `lib/cloud/cloud.test.mjs` | **Mock-Server** für Anthropic und GitHub (lokaler HTTP-Server mit den dokumentierten Antworten). Es gibt keine Live-Aufrufe: Sie würden Geld kosten bzw. echte Zugänge brauchen. Alle Anbieter stehen auf `testedLive: false`. |
| Trennung Manager/Runner (effektive Dateirechte) | `deploy/isolation.test.mjs` | als root: echte Verzeichnisstruktur, Zugriffe wirklich als Runner-uid 10002 (setpriv): Hauptschlüssel, Daten, Zugänge, Audit, nicht freigegebene Projekte verweigert; freigegebene les- und schreibbar, `.git` darin nicht schreibbar (kein Filter-Treiber mit Manager-Rechten); Umbenenn-Wettlauf gegen `release`; Hardlinks über `revoke` hinweg; bubblewrap als Runner-uid. In CI mit `sudo`, Überspringen gilt dort als Fehler. |
| Runner-Protokoll, Sandbox, lokaler Runner | `lib/runner/runner.test.mjs` | echtes Protokoll über HTTP, echtes bubblewrap (falls installiert), echtes Git mit Bare-Repo; die CLI ist eine Attrappe |
| Wartung (Schema, Backup, Restore) | `lib/manager/maintenance.test.mjs` | echtes tar |
| Container | manuell | Image gebaut und gestartet: uid 10001, read-only, healthy, `/healthz`, Host-Prüfung 421, HSTS/CSP |
