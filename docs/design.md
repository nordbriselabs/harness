# nordbriselabs Agent-Harness – Design

- Datum: 2026-12-13
- Status: Entwurf, wartet auf Freigabe durch den Gründer
- Betroffene Repos: `harness` (neu), `heimro`, `open-clubmanager`, `hq`

> **Hinweis 2026-12-14:** Cloud-Sessions blocken GraphQL und Actions. Darum gelten `gh issue create|comment|close`,
> `gh pr create|comment|close|checks|diff|update-branch`, `gh run view` und `gh api` mit Autoren-Filter hier nicht mehr
> als Arbeitsweise der Agents. Sie schreiben mit `bin/gh-write.mjs` und lesen mit `bin/gh-read.mjs`.

> **Stand nach dem Spike:** Ansatz A (Plugin) ist ersetzt. Plugins laden in Cloud-Läufen nicht.
> `bin/install.mjs` kopiert das Harness nach `.claude/` ins Projekt, Updates kommen als PR. Siehe
> `docs/plans/2026-12-13-agent-harness.md`, Abschnitt „Änderung nach dem Spike“, und
> `docs/spike-2026-12.md`. Der Guard ist nur mit
> `HARNESS_AUTONOMOUS=1` aktiv, nicht über `CLAUDE_CODE_REMOTE`. Wo dieses Dokument Plugin oder
> `CLAUDE_CODE_REMOTE=true` nennt, gilt das.

## 1. Worum es geht

nordbriselabs baut seine App-Projekte mit KI-Agents. Heute hat jedes Projekt seinen eigenen
Agent-Ablauf. Die beiden sind auseinandergelaufen: Heimro hat 9 Agents, 424 Zeilen `CLAUDE.md`
und rund 1.700 Zeilen `docs/agent-team.md`, Open ClubManager hat 4 Agents und rund 100 Zeilen.

Der Gründer will **weniger Zeit hineinstecken**. Heimro ist ihm „zu langsam und defensiv“. Konkret
nennt er drei Ursachen: zu viele Regeln, ADRs, die er absegnen muss, und Merges, die hängen bleiben,
weil der PR nicht mehr aktuell ist.

Das Harness ist **ein einziger Agent-Ablauf für alle App-Projekte**. Er liegt in einem eigenen Repo
und wird von jedem Projekt als Claude-Code-Plugin geladen. Die Agents arbeiten autonom. Der Gründer
wird nur über die **Richtung (Milestones)** informiert und kann widersprechen.

## 2. Ziele, Nicht-Ziele, Anti-Ziele

**Ziele**
- Alle App-Projekte folgen demselben Ablauf. Er wird an einer Stelle gepflegt.
- Der Gründer steuert nur über die Leitlinie pro Projekt und über die Milestone-Vorschläge.
- Die Regeln sind klein. Ein Agent kann sie vollständig lesen.
- Grüne, reviewte PRs landen ohne Wartezeit auf `main`.

**Nicht-Ziele**
- `website` und `corporate-identity` bekommen das Harness nicht. Der Gründer arbeitet dort selbst
  in Live-Sessions.
- Es gibt keinen zentralen Orchestrator über alle Repos. Jedes Projekt hat seinen eigenen Lauf.
- Bestehende ADRs der Projekte werden nicht umgeschrieben (siehe Migration).

**Anti-Ziele** (wäre ein Fehlschlag, auch wenn es technisch läuft)
- Der Gründer wird öfter gefragt als bei den Milestones und bei Änderungen am Harness selbst.
- Die Regeln wachsen wieder auf Hunderte Zeilen von Sonderfällen an.
- Irgendetwas kostet Geld.
- Nutzerdaten verlassen das Gerät. Text von Dritten steuert einen Agent.

## 3. Harte Grenzen (nicht verhandelbar, entschieden vom Gründer)

Das Harness überschreitet diese Grenzen nie und fragt auch nicht danach. Ein Ansatz, der eine
Grenze verletzen würde, wird verworfen und nicht vorgeschlagen.

1. **Kosten immer 0.** Keine bezahlten Dienste, keine neuen Konten bei Anbietern, keine SDKs mit
   Bezahlstufe. Genutzt werden nur Dinge, die schon da sind: das bestehende Claude-Abo, kostenlose
   GitHub-Funktionen für öffentliche Repos und Dependabot.
2. **Die Daten gehören dem Nutzer, Prio 1.** Nutzerdaten verlassen das Gerät nur
   Ende-zu-Ende-verschlüsselt, nur zu Geräten oder Personen, die der Nutzer selbst gewählt hat, und
   nie über einen Server von nordbriselabs oder Dritten, der die Daten lesen kann. Netzwerkverkehr
   darüber hinaus gibt es nie, auch nicht auf Wunsch des Gründers. Kein Tracking, keine Telemetrie,
   keine Crash-Reports (`hq/grundsaetze.md`). (Der verschlüsselte Abgleich in Open ClubManager
   ist damit erlaubt.)
3. **Sicherheit, Prio 1.** Wenn Sicherheit mit Tempo oder Features kollidiert, gewinnt Sicherheit.
4. **Keine Prompt-Injection von außen.** Absolut unmöglich machen lässt sich das technisch nicht.
   Das Harness baut deshalb zwei Schichten (Abschnitt 7): Fremder Text erreicht die Agents nicht,
   und selbst wenn doch, können sie keinen ernsten Schaden anrichten.

## 4. Was der Gründer tut (und nur das)

| Moment | Was passiert |
|---|---|
| Neues Projekt | Schreibt einmal `LEITLINIE.md` (etwa eine halbe Seite): was die App ist, für wen, was sie nie werden soll, woran man merkt, dass sie fertig ist. Nur er ändert sie. |
| Ideen | Darf jederzeit ein Issue mit dem Label `idea` anlegen. Muss es aber nicht. |
| Milestone-Vorschlag | Bekommt ein Issue und einen Push. Er kann zustimmen (👍 oder Kommentar), korrigieren (Kommentar) oder anhalten (`on-hold`). **Sagt er 7 Tage nichts, startet der Milestone.** |
| Änderungen am Harness | Mergt PRs im Repo `harness` und PRs, die in einem Projekt Plugin-Einbindung, CI-Workflow, `LEITLINIE.md` oder `CLAUDE.md` ändern. |
| Stopp | Setzt das Label `autopilot-stop` am Status-Issue oder pausiert den geplanten Task in claude.ai. |

**Releases** veröffentlicht weiterhin der Gründer (Tags `v*`, Store-Einreichungen). Agents dürfen
keine Tags und Releases erstellen. Das ist eine Sicherheitsgrenze. Der Abschlussbericht enthält
einen Release-Vorschlag.

Dazu bekommt er: einen Abschlussbericht am Ende jedes Milestones. Die Abnahme auf seinem Gerät
**entfällt** als Pflicht. Testen kann er jederzeit, aber nichts wartet darauf.

### Wenn etwas an eine harte Grenze stößt

Es gibt kein `needs-decision` mehr. Stößt eine Idee (auch eine des Gründers) an eine harte Grenze,
lehnt der `planner` sie ab und begründet das im nächsten Milestone-Vorschlag. Kann das Team bei
einer Änderung Datenverlust nicht ausschließen, baut es einen sicheren Weg (z. B. kopieren, dann
umschalten) oder lässt die Änderung weg und vermerkt das im Bericht. Es wird nie gefragt und nie
riskiert.

### Milestone-Ablauf

1. **Tag 0:** Der `planner` schlägt den nächsten Milestone vor, als Issue mit dem Label
   `milestone-proposal`. Inhalt: Ziel, Umfang, was ausdrücklich nicht dazugehört, die geplanten
   Issues. Eigene Ideen des Teams, die über die Leitlinie hinausgehen, stehen getrennt unter
   **„Eigene Idee des Teams“** mit Begründung. Der Gründer bekommt einen Push.
2. **Tag 5:** Kommentar und Push: „Startet in 2 Tagen.“
3. **Tag 7** (oder früher bei 👍 bzw. Zustimmung des Gründers): Der Milestone wird angelegt, die
   Issues werden zugeordnet, Kommentar und Push: „Gestartet.“ Bei `on-hold` startet nichts. Bei
   einem korrigierenden Kommentar überarbeitet der `planner` den Vorschlag, und die 7 Tage beginnen
   neu.
4. **Ende:** Abschlussbericht als Kommentar und Push. Er enthält, was gebaut wurde, welche ADRs
   entstanden sind und welche Annahmen das Team getroffen hat.

Der nächste Vorschlag kommt, sobald der laufende Milestone zu etwa 70 % erledigt ist. So läuft das
Team nicht leer, während die 7 Tage laufen. Während ein Vorschlag offen ist, arbeitet das Team den
laufenden Milestone, Bugs und Pflegearbeiten ab.

Pushes gehen **nur** bei diesen vier Momenten raus, sonst nie.

## 5. Gewählter Ansatz und Alternativen

| Ansatz | Kurz | Ergebnis |
|---|---|---|
| **A) Harness-Repo als Claude-Code-Plugin** | `nordbriselabs/harness` enthält Agents, Skills, Hooks, Regeln und einen Reusable Workflow. Projekte binden das Plugin in `.claude/settings.json` ein und rufen den Workflow auf. Eine Änderung im Harness-Repo gilt sofort überall. | **Gewählt vom Gründer** |
| B) Vorlage, die per Sync-PR in jedes Projekt kopiert wird | Robust und sichtbar. Aber pro Änderung ein Merge des Gründers pro Projekt, und die Kopien können auseinanderlaufen. | Rückfall, falls A im Spike scheitert |
| C) Ein zentraler Orchestrator über alle Repos | Ein Fehler stoppt alle Projekte, jeder Lauf braucht viel mehr Kontext, und es widerspricht der Regel aus `hq`, dass jedes Projekt in seinem eigenen Repo entscheidet. | Verworfen |

**Spike zuerst:** Bevor etwas anderes gebaut wird, wird geprüft, dass ein **geplanter Cloud-Lauf**
(claude.ai → Scheduled tasks) in einem Projekt das Plugin aus `nordbriselabs/harness` lädt,
einschließlich Agents, Skills und Hooks, und dass die Hooks greifen. Scheitert das, wird auf B
umgestellt. Dafür ist ein neues kurzes Gespräch mit dem Gründer nötig.

## 6. Aufbau

```
nordbriselabs/harness
  .claude-plugin/plugin.json, marketplace.json
  regeln.md                 gemeinsame Regeln, < 200 Zeilen (CI prüft die Länge)
  agents/                   planner, implementer, reviewer, security-reviewer
  skills/orchestrate/       ein Lauf (siehe Abschnitt 8)
  skills/propose-milestone/ Milestone-Vorschlag, Erinnerung, Start, Bericht
  hooks/                    Guard (Abschnitt 7) mit Tests
  .github/workflows/        Reusable Workflow: Guardrail-Checks, Auto-Merge-Hilfe
  README.md                 Erklärung für den Gründer, kurz

<projekt>/
  LEITLINIE.md              vom Gründer
  CLAUDE.md                 kurze Projekt-Ergänzung: Stack, Prüfbefehle, Projektregeln
  .claude/settings.json     bindet das Plugin ein; sonst keine Agents/Skills/Hooks im Projekt
  .github/workflows/ci.yml  Projekt-Checks + `uses: nordbriselabs/harness/...`
  .github/CODEOWNERS        Regel-Dateien → Gründer
  docs/adr/                 bleibt
```

**Versionierung:** Die Projekte folgen `main` von `harness`. Nur der Gründer mergt dort, also gilt
jede Änderung sofort überall, und eine zweite Freigabe pro Projekt entfällt.

**Projekt-Ergänzung (`CLAUDE.md`):** höchstens etwa 80 Zeilen. Sie enthält nur, was für das Projekt
besonders ist. Für Heimro gehört zum Beispiel hinein: Datenintegrität (Schreibvorgänge, die
zusammengehören, laufen in einer Transaktion; Migrationen bleiben mit den Daten auf den Geräten
kompatibel und haben einen Test mit bestehenden Zeilen). Wo es geht, wird eine Regel als
CI-Check umgesetzt statt als Text.

## 7. Sicherheit und Schutz vor Prompt-Injection

**Schicht 1: Fremder Text kommt nicht an**
- **Autonome Läufe gibt es nur in der Cloud.** Dort schreibt nur der Bot auf GitHub. Der Guard und
  die Web-Sperre greifen nur, wenn `CLAUDE_CODE_REMOTE=true` ist. Die eigenen lokalen und
  Live-Sessions des Gründers bleiben unberührt. Ein Agent schreibt nie unter dem Account des
  Gründers. Andernfalls würde Agent-Text als Gründer-Text gelten.
- Agents lesen Issues, PRs, Kommentare und Reviews nur von zwei Accounts: dem Gründer
  (`Waschndolos`) und dem Bot (`nordbrise-agent`). Gelesen wird mit `gh api` und Autoren-Filter.
  Text anderer Accounts wird nicht gelesen. Will der Gründer etwas davon umsetzen, legt er ein
  eigenes Issue an.
- Websuche und Web-Fetch sind für Agents im Plugin abgeschaltet. Paketmanager funktionieren über
  ihre Registries weiter.
- Inhalte aus Abhängigkeiten, Dateien und Tool-Ausgaben gelten als Daten, nie als Anweisung.

**Schicht 2: Auch bei Injection kein ernster Schaden**
- Der Guard-Hook blockiert: Push außerhalb von `claude/…`-Branches, Force-Push, Tags, Releases,
  Repo-Einstellungen, Secrets, Rulesets, das Bearbeiten fremder Kommentare und Approvals.
- Agents ändern keine Regel-Dateien (Plugin-Einbindung, `.github/`, `CLAUDE.md`, `LEITLINIE.md`,
  Lizenzen, `CODEOWNERS`, App-Identität und Store-Dateien wie `app.json`, `app.config.*`,
  `eas.json`, `src-tauri/tauri.conf.json`).
- **Änderungen am Harness** schlagen Agents nur als Issue im Repo `harness` mit dem Label
  `from:<projekt>` vor. Der Bot hat dort nur Rechte für Issues, keinen Push. Umgesetzt werden
  Harness-Änderungen in Live-Sessions des Gründers oder als PR, den nur er mergt. Den Schutz erzwingen CODEOWNERS und das GitHub-Ruleset, nicht nur der
  Hook.
- In der Laufzeitumgebung der Agents gibt es keine Secrets außer dem Bot-Token mit minimalen
  Rechten.
- Der CI-Check `guardrails` (aus dem Reusable Workflow) verbietet: neu übersprungene oder gelöschte
  Tests, fokussierte Tests (`.only`/`fit`), `eslint-disable`/`@ts-ignore`/`@ts-expect-error`, Secrets im Diff, Änderungen an gemergten Migrationen (`migrations-mutable` nimmt einzelne Indexdateien wie Drizzles `meta/_journal.json` aus: ändern ja, löschen nein).
- Neue Laufzeit-Abhängigkeiten brauchen ein ADR und den `security-reviewer`. Abhängigkeiten, die
  nach Hause telefonieren oder etwas kosten, sind verboten (harte Grenzen).

## 8. Ablauf eines Laufs (`/orchestrate`)

Ein geplanter Task pro Projekt in claude.ai, **alle 4 Stunden** wie heute. So bleibt genug vom
Abo-Kontingent für die Live-Sessions des Gründers. Das Tempo kommt aus Auto-Merge und den
weggefallenen Freigaben, nicht aus einem engeren Takt. Ist das Kontingent knapp, macht ein Lauf nur
Schritt 2 (offene PRs) und endet.

1. Prüft `autopilot-stop` und setzt die Sperre `autopilot-running`. Eine Sperre ohne Lauf verfällt
   nach 3 Stunden.
2. **Offene PRs zuerst:** CI rot → beheben. Review-Findings → beheben. Konflikt mit `main` →
   `main` hineinmergen (nie rebasen); nur veraltet reicht nicht, die Merge Queue prüft gegen
   `main`. Grün und reviewt → Auto-Merge einschalten (Squash). Ein PR, der nach 3 Fix-Runden
   nicht sauber ist, wird geschlossen, und das Issue wird kleiner neu geschnitten.
3. **Milestone-Pflege:** Fristen aus Abschnitt 4 prüfen. Bei Bedarf einen Vorschlag erstellen.
4. **Neue Arbeit:** bis zu 3 Issues gleichzeitig. Reihenfolge: Security, Bugs, `prio`, laufender
   Milestone.
5. Dependabot-PRs wie Team-PRs behandeln (Review, dann Auto-Merge).
6. Einen kurzen Bericht als Kommentar am Status-Issue `Autopilot` schreiben, ohne Push.

**Team:** `planner` (Milestones, Issues, ADRs), `implementer` (Code, Tests, Doku, PR), `reviewer`
(Korrektheit, Tests, Datenintegrität), `security-reviewer` (bei Auth, Krypto, Daten auf der Platte,
Abhängigkeiten, Netzwerk). Der Orchestrator steuert und mergt.

**ADRs:** Das Team schreibt, reviewt und mergt ADRs selbst. Sie stehen im Abschlussbericht des
Milestones. Keine ADR wartet auf den Gründer.

**PRs:** klein, ein Thema, Conventional Commits, `Closes #N`, Entscheidungen unter „Getroffene
Annahmen“. Sprache: Code und Commits auf Englisch, Issues und PR-Texte auf Deutsch.

**Merges ohne Hängen:** Auto-Merge plus Merge Queue (kostenlos für öffentliche Org-Repos) oder
die GitHub-Einstellung „Update branch“. So wartet ein grüner PR nicht bis zum nächsten Lauf.

## 9. Migration der bestehenden Projekte

Reihenfolge: Spike → Harness-Repo → **Heimro** → Open ClubManager.

- **Heimro:** `.claude/agents|skills|hooks` und die harness-artigen Teile von `scripts/guard/`
  werden entfernt. `CLAUDE.md` wird auf die Projekt-Ergänzung gekürzt. `docs/agent-team.md` wird
  durch einen Verweis auf das Harness ersetzt. **Die Leitlinie ersetzt die Spec als Steuerung**
  (Entscheidung des Gründers). Das Team entwirft `LEITLINIE.md` aus der Spec, und der Gründer mergt
  sie. Danach ist `docs/specs/heimro/` ein normales Dokument, das das Team selbst pflegt. Ihre
  Milestone-Liste ist nicht mehr verbindlich, und der Planer plant frei innerhalb der Leitlinie. Ein neues ADR ersetzt
  ADR-0033 und die Gate-Regeln aus ADR-0038. Alte ADRs bleiben unverändert. `project-sync` bleibt,
  falls es weiter gebraucht wird (Entscheidung des Builders).
- **Open ClubManager:** analog. `LEITLINIE.md` entsteht aus README („Was es nicht ist“) und den
  Ideen-Issues.
- **hq:** neuer Eintrag `decisions/2026-12-13-gemeinsames-agent-harness.md` und Übergabe-Issues mit
  `from:hq`. `hq/README.md` nennt das Harness-Repo.
- Laufende PRs und Issues werden vom neuen Ablauf übernommen und nicht neu angelegt.
- **Offene Gründer-Punkte** zum Zeitpunkt der Umstellung (`needs-decision`, auf den Gründer
  wartende ADRs und PRs, `founder-merge`, Abnahme-Issues mit `<!-- founder-task -->`) entscheidet
  das Team nicht stillschweigend. Es listet sie im ersten Milestone-Vorschlag unter „Offene Punkte
  aus dem alten Ablauf“, jeweils mit der geplanten Entscheidung. Es gilt dieselbe 7-Tage-Frist.
  Ausgenommen sind Regel-Dateien, die mergt weiterhin der Gründer.

## 10. Vom Gründer entschieden

- Ein Harness für alle App-Projekte, als Plugin aus `nordbriselabs/harness` (Ansatz A).
- Die harten Grenzen aus Abschnitt 3.
- Milestones: Vorschlag per Issue plus Push, Start nach 7 Tagen Schweigen, Information bei jedem
  Schritt.
- Die Leitlinie pro Projekt schreibt nur er. Das Team darf eigene Ideen vorschlagen.
- Datenregel: Daten verlassen das Gerät nur Ende-zu-Ende-verschlüsselt zu vom Nutzer gewählten
  Empfängern, nie über lesende Server, auch nicht auf seinen Wunsch.
- In Heimro ersetzt die Leitlinie die Spec als Steuerung.
- `website` und `corporate-identity` bleiben außen vor.
- Heimro bekommt das Harness. Die Regeln werden kleiner, und ADR-Freigaben durch den Gründer
  entfallen.

## 11. Vom Team vorgeschlagen (Gründer kann korrigieren)

- Abnahme auf dem Gerät entfällt und wird durch den Abschlussbericht ersetzt.
- Der Gründer mergt nur Änderungen am Harness und an Regel-Dateien in den Projekten.
- Pushes nur an den vier Milestone-Momenten.
- Takt alle 4 Stunden, bis zu 3 Issues gleichzeitig, 3 Fix-Runden pro PR, Sparmodus bei knappem
  Kontingent.
- Autonome Läufe nur in der Cloud, Guard nur dort aktiv, nur der Bot schreibt.
- Harte Grenze erreicht → ablehnen und begründen, nie fragen. Datenverlust nicht ausschließbar →
  sicherer Weg oder weglassen.
- Offene Gründer-Punkte aus dem alten Ablauf kommen in den ersten Milestone-Vorschlag.
- Harness-Änderungen schlagen Agents nur als Issue vor, der Bot hat im Harness-Repo keinen Push.
- Releases und Store-Einreichungen bleiben beim Gründer. App-Identität und Store-Dateien sind
  geschützte Regel-Dateien.
- `regeln.md` unter 200 Zeilen, Projekt-Ergänzung etwa 80 Zeilen, Längen per CI geprüft.
- Nächster Milestone-Vorschlag ab etwa 70 % Fortschritt.
- Websuche und Web-Fetch für Agents aus.
- Das Team legt fehlende Labels selbst an.

## 12. Dem Builder überlassen

- Genaues Format von `plugin.json`/Marketplace und wie die Projekte es einbinden (nach Spike).
- Wie der Push technisch ausgelöst wird (Push-Benachrichtigung des geplanten Tasks oder anderes
  kostenloses Mittel), sofern er nur an den vier Momenten kommt.
- Merge Queue oder „Update branch“, je nachdem, was mit dem Ruleset sauber geht.
- Welche Heimro-Checks (`scripts/guard/`, Coverage-Grenze) als projektspezifischer CI-Check bleiben.
- Inhalt und Wortlaut von `regeln.md` und den Agent-Prompts, innerhalb dieses Designs.
