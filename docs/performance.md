# Performance des Harness: Baseline und Änderungen (Dezember 2026)

Ziel: Vom Issue schneller zu einem nachweislich funktionierenden, gemergten Ergebnis kommen, und zwar
mit weniger Claude-Aufrufen und weniger Kontext. Sicherheit und Qualität dürfen dabei nicht leiden.
Alle Zahlen hier stammen aus GitHub und sind mit `bin/metrics.mjs` reproduzierbar. Erfundene
Verbesserungen gibt es hier nicht: Was erst nach dem Merge messbar ist, steht als Erwartung da.

## Baseline (15.12., 11:00 UTC, bis 19.12.2026)

`node .claude/harness/bin/metrics.mjs --since 2026-12-15T11:00:00Z` im jeweiligen Projekt:

| | Heimro | Open ClubManager |
|---|---|---|
| Läufe (Lock bis Bericht), Median / Max | 15,5 / 32 min | 43 / 90 min |
| Bot-PRs eröffnet / gemergt / ohne Merge geschlossen | 29 / 24 / 3 | 55 / 52 / 2 |
| PR eröffnet bis gemergt, Median / 75 % | **3,8 h** / 7,9 h | 0,4 h / 3,3 h |
| Im eigenen Lauf gemergt | **33 %** | 73 % |
| Fix-Runden gesamt / je PR | 19 / 0,66 | 55 / 1,0 |
| CI-Dauer je PR (gemessen an Check-Runs) | 2–3 min | ~1 min |

Die CI braucht nur Minuten, der nächste Lauf kommt aber erst nach 4 Stunden. In Heimro nennen
21 von 22 Berichten „CI läuft noch, Review im nächsten Lauf“. Jeder dieser PRs kostet 4 Stunden
Wartezeit für 2–3 Minuten CI.

## Was langsam war (Analyse)

1. **CI-Wartezeit = ein ganzer Takt.** `orchestrate` ließ jeden PR mit `pending: true` liegen. Das
   betraf neue PRs (Schritt 3), jede Fix-Runde und jedes `pr-update-branch`. Ein PR mit einer
   Fix-Runde brauchte so oft 3 Läufe (≈ 8 h), obwohl alle Arbeit in einen Lauf passt.
2. **Riesige Listen im Kontext.** `gh-read.mjs issues` lieferte alle offenen Issues mit vollem
   Text: in Heimro 172 KB (≈ 40.000 Tokens), in Open ClubManager 100 KB, und das in jedem Lauf, oft
   mehrfach. Die Auswahl der Arbeit braucht aber nur Nummer, Titel und Labels.
3. **Guard-Blocks bei Hilfsbefehlen.** Fast jeder Bericht nennt geblockte `jq`-Ausdrücke,
   Schleifen, `node -e` und Shell-Variablen, mit denen der Orchestrator die großen Listen filtern
   wollte. Jeder Block ist ein verschwendeter Aufruf mit Wiederholung.
4. **Reviews nacheinander.** Erst lief der `reviewer`, dann bei Bedarf der `security-reviewer`,
   obwohl beide nur lesen und der Bedarf meist schon im Bericht des Implementers steht. Beide
   holten zudem selbst `git fetch`.
5. **Volle Re-Reviews nach jeder Fix-Runde.** Nach einer Fix-Runde prüften beide Reviewer den
   ganzen PR neu. Weil der Implementer zudem in jeder Fix-Runde `origin/main` einmergte, war ein
   gezieltes Prüfen des Fixes gar nicht möglich.
6. **Guardrails-Fehler erst in der CI.** Übersprungene Tests (`t.Skip`), geänderte Migrationen
   oder Secrets fielen erst in der CI auf und kosteten eine Fix-Runde, also bisher einen Takt.
7. **Modellwahl.** Alle Agents liefen auf dem Standardmodell, auch das Review von
   Dependabot-Patch-Updates und reinen Doku-PRs.
8. **Worktrees.** Ein Lauf hat Reviews mit `isolation: worktree` gestartet. Dort blockiert der Guard
   die Harness-Werkzeuge, weil der Worktree-Pfad unter `.claude/` liegt. Die Reviews liefen doppelt.

Keine Ursache für Langsamkeit sind die Guard-Prüfung selbst (Millisekunden je Aufruf), die
Planung (Issues werden nicht pro Issue neu geplant) und die CI (1–3 min).

## Was geändert wurde

| Änderung | Datei | Wirkung |
|---|---|---|
| `gh-read.mjs checks <n> --wait <s>` (max. 480 s, Abfrage alle 20 s, Frist nach Uhrzeit inkl. API-Zeit, folgt einem neuen Head; insgesamt max. 45 min Warten je Lauf) | `bin/gh-read.mjs` | Der Lauf wartet die Minuten der CI ab, statt 4 h bis zum nächsten Lauf. |
| `orchestrate` nutzt `--wait 480` für neue PRs, Fix-Runden und nach `pr-update-branch` | `skills/orchestrate/SKILL.md` | Issue → PR → CI → Review → Merge-Queue in einem Lauf. |
| `issues --brief`, `pulls --brief` (ohne Texte und Links, Autorenfilter wie bisher) | `bin/gh-read.mjs`, `regeln.md` | Gemessen: Issues-Liste Heimro 172 KB → 13 KB (−92 %), OCM 100 KB → 7,9 KB, PR-Liste 8,7 KB → 0,6 KB. |
| Lese-Regel: keine `jq`, Schleifen, `node -e`, Shell-Variablen; nur die Harness-Werkzeuge | `skills/orchestrate/SKILL.md` | Weniger geblockte und wiederholte Aufrufe. |
| `reviewer` und `security-reviewer` im selben Schritt parallel, ein `git fetch` vorab, nie `isolation: worktree` | `skills/orchestrate/SKILL.md`, Agents | Die Review-Zeit halbiert sich, wenn beide nötig sind. |
| Re-Review nach einer Fix-Runde nur über den Fix-Diff ab dem geprüften SHA je Agent (`<!-- reviewed: <agent> <sha> -->`, nur für den eigenen Befund); volle Prüfung, sobald main eingemergt wurde oder der Agent den Stand nicht selbst geprüft hat | Agents, `orchestrate` | Weniger Kontext je Fix-Runde, ohne dass ungeprüfter Code durchrutscht. |
| Implementer mergt `origin/main` in Fix-Runden nur bei Konflikten oder wenn der Fehler aus main kommt | `agents/implementer.md` | Saubere Fix-Diffs; die Merge-Queue testet ohnehin gegen das neueste main. |
| `bin/precheck.mjs`: die CI-Guardrails lokal vor jedem Push (liest `migrations-path` aus `ci.yml`) | `bin/precheck.mjs`, `bin/install.mjs` (vendort `scripts/`) | Skips, Migrationen und Secrets fallen vor dem Push auf, nicht erst in der CI. |
| Implementer: während der Arbeit nur die Tests des geänderten Moduls, voller Lauf einmal vor dem Push; Bericht max. ~15 Zeilen, nur tatsächlich gelaufene Prüfungen | `agents/implementer.md` | Schnelleres Feedback, kürzere Übergaben. |
| Wiederholt identischer CI-Fehler → keine weitere Fix-Runde im selben Lauf, Bericht „steckt fest“ | `skills/orchestrate/SKILL.md` | Keine Schleife aus gleichen Fehlversuchen. |
| `reviewer` mit `model: sonnet` nur für Dependabot-Patch/Minor und reine Nutzer-Doku; `security-reviewer`, `implementer`, `planner` immer Standardmodell | `skills/orchestrate/SKILL.md` | Weniger Abo-Kontingent für einfache Prüfungen; Sicherheitsprüfung unverändert stark. |
| `bin/metrics.mjs`: Kennzahlen aus GitHub (nur Zahlen, nur Bot-Kommentare, nur Marker) | `bin/metrics.mjs` | Vorher/Nachher messbar, ohne Telemetrie. |

Neue Tests: `checks --wait` (Abfragen, Zeitlimit, neuer Head, fremder Autor, ungültige Werte),
`--brief` (keine Texte, Autorenfilter bleibt), `precheck` (inklusive echtem Git-Repo mit
`it.skip` und Secret), `metrics` (Kennzahlen, Autorenfilter, keine Texte in der Ausgabe),
Installer (vendort `scripts/`, keine Testdateien) und Inhaltstests, die die neuen Regeln in
`orchestrate` und den Agents festhalten.

## Was messbar schneller ist (und was noch nicht)

- **Sofort gemessen:** Kontext der Arbeitsauswahl −92 % (Bytes der Listen, siehe Tabelle).
  `precheck.mjs` findet Skip und Secret lokal (Test mit echtem Repo); vorher kostete das einen
  CI-Lauf plus Fix-Runde.
- **Erwartet, nach dem Merge zu messen:** Heimro „im eigenen Lauf gemergt“ von 33 % in Richtung
  der 73 % von Open ClubManager und mehr, Median „eröffnet bis gemergt“ von 3,8 h auf unter 1 h.
  Open ClubManager zeigt mit demselben Harness, dass das erreichbar ist: Seine kürzere CI war schon
  fertig, wenn der Orchestrator nachsah. Messen mit
  `node .claude/harness/bin/metrics.mjs --since <Merge-Datum>` nach etwa einer Woche.
- **Nicht messbar:** Token je Lauf. Die Routine-Sitzungen geben keine Token-Zahlen an GitHub
  weiter, und Telemetrie kommt nicht in Frage.

## Sicherheit (geprüft, unverändert)

- Der Guard ist unverändert. Die neuen Befehle laufen über die freigegebenen Wege
  (`node .claude/harness/bin/*.mjs`). `scripts/` bleibt eine Regel-Datei und ist nicht direkt
  ausführbar (geprüft mit `decide()`).
- `--brief` filtert nach dem Autorenfilter und kann nur Felder weglassen. `checks --wait` liest
  bei jeder Abfrage den Head neu und wendet die Autorenregel erneut an.
- `metrics.mjs` gibt nur Zahlen aus. Es liest Kommentare nur vom Bot und davon nur Zeitstempel und
  Marker; der Test prüft, dass eingeschleuster Text nicht in der Ausgabe landet.
- Re-Reviews prüfen jeden neuen Commit seit dem geprüften SHA. Ein Merge von main löst die volle
  Prüfung aus. `clean` gilt weiterhin nur für den geprüften Head.
- Keine neuen Abhängigkeiten, keine Kosten, keine Netzwerkziele außer der GitHub-API, keine
  Änderung an Repo-Einstellungen. Die Grenze von 3 Issues gleichzeitig bleibt.

## Offen

- **Implementer parallel in Worktrees.** Das würde die Läufe kürzer machen, aber den Abstand
  zwischen den Läufen nicht. Voraussetzung wäre ein Guard, der Pfade unter
  `.claude/worktrees/<name>/` relativ zum Worktree prüft, ohne den Regel-Datei-Schutz aufzuweichen.
  Zusätzlich braucht es eine Regel gegen Konflikte (z. B. zwei Migrationen mit derselben
  Nummer, wie bei OCM #256/#257). Das ist sicherheitsrelevant und gehört in einen eigenen PR.
- **E2E in der Sandbox** mit einem echten Lauf: nach dem Merge per Sync-PR in
  `harness-sandbox` installieren, ein kleines Issue anlegen und einen Lauf starten. Die
  Werkzeuge selbst sind gegen Sandbox, Heimro und OCM live geprüft (nur lesend).
- **Takt.** Der 4-Stunden-Takt bleibt die größte feste Wartezeit für neue Arbeit. Ein kürzerer
  Takt ist eine Einstellung der Routine und Sache des Gründers.
