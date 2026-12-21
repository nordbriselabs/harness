# GitHub Actions: Lieferkette, Rechte, Secrets

Gilt für die Vorlagen in `deploy/workflow-templates/` (werden ins **Projekt**-Repository kopiert)
und für die eigenen Workflows des Harness (`.github/workflows/`).

## Gepinnte Actions

Jede externe Action ist auf einen vollständigen Commit-SHA gepinnt; die Version steht als
Kommentar dahinter. Ein Tag (`@v1`) kann der Herausgeber jederzeit auf anderen Code umbiegen,
ein SHA nicht. Stand 21.12.2026, ermittelt mit `git ls-remote --tags` (der SHA ist der Commit,
auf den der Haupt-Tag an diesem Tag zeigte):

| Action | Version | Commit-SHA | Wo |
|---|---|---|---|
| `anthropics/claude-code-action` | v1.0.298 | `bbf0250c9672175517039bce8e01e0ec1dfc7b23` | `nordbrise-claude.yml` |
| `openai/codex-action` | v1.16 | `72a8252ca7bc8723ad872daa57b92783c378dc11` | `nordbrise-codex.yml` |
| `google-github-actions/run-gemini-cli` | v0.1.22 | `f77273f4c914e4bf38440cf36a0369cb64a37489` | `nordbrise-gemini.yml` |
| `actions/checkout` | v6.1.0 | `d23441a48e516b6c34aea4fa41551a30e30af803` | Vorlagen |
| `actions/checkout` | v4.4.0 | `11d5960a326750d5838078e36cf38b85af677262` | Harness-Workflows |
| `actions/setup-node` | v4.4.0 | `49933ea5288caeca8642d1e84afbd3f7d6820020` | Harness-Workflows |
| `actions/upload-artifact` | v6.0.0 | `b7c566a772e6b6bfb58ed0dc250532a479d7789f` | Vorlagen |
| `actions/download-artifact` | v7.0.0 | `37930b1c2abaa49bbe596cd826c3c89aef350131` | Vorlagen |

`deploy/workflows.test.mjs` lässt CI scheitern, sobald irgendwo ein `uses:` ohne SHA und
Versionskommentar steht oder dieselbe Action an zwei Stellen verschieden gepinnt ist.

## Rechte und Secrets je Job (Vorlagen)

| Job | `GITHUB_TOKEN` | Secret | Was er tut |
|---|---|---|---|
| (Workflow-Vorgabe) | `contents: read` | – | – |
| `agent` | `contents: read`, Checkout ohne gespeicherten Token | genau eines: `CLAUDE_CODE_OAUTH_TOKEN` bzw. `OPENAI_API_KEY` bzw. `GEMINI_API_KEY`, nur als Eingabe der Action, nie als Umgebung eines Shell-Schritts | Agent arbeitet; Änderungen verlassen den Job nur als Patch-Artefakt |
| `push` | `contents: write` | **keines** (kein Modell-Secret) | wendet den Patch an, prüft ihn, pusht nur auf den Aufgaben-Branch `nordbrise/…` |

Härtungen, die die Tests mit echtem `git` und `bash` prüfen:

- **Eingeschleuste Git-Konfiguration läuft nicht.** Der Agent kann Dateien schreiben, auch unter
  `.git/`. Vor seinem Lauf wird `.git` kopiert; der Patch entsteht mit dieser Kopie. Ein Filter-
  Treiber in `.git/config` würde sonst beim `git add` laufen (mit der alten Vorlage nachgestellt).
  Auch die Kopie kann der Agent beschreiben; ihr Fingerabdruck ist deshalb eine Step-Ausgabe, die
  er nicht ändern kann. Weicht die Kopie ab, wird nichts eingesammelt.
- **Push-Job ohne fremde Konfiguration:** Checkout ohne gespeicherten Token, keine System- oder
  globale Git-Konfiguration (z. B. git-lfs-Filter), der Token wird nur beim `git push` als Header
  übergeben.
- **`.github/` bleibt tabu, auch bei Umbenennungen und Namen mit Sonderzeichen** (NUL-getrennte,
  ungequotete Liste). Geprüft wird das Ergebnis nach `git apply`
  (`git diff --cached --name-only --no-renames`), nicht die Patch-Zeilen.
- Eingaben erreichen Shell-Schritte nur über Umgebungsvariablen, nie als `${{ }}` in `run:`.
- Gemergt wird nie im Workflow, nur nach Freigabe im Control Center.

## Update-Prozess

- **Harness-Workflows:** `.github/dependabot.yml` (wöchentlich). Dependabot ändert SHA und
  Versionskommentar gemeinsam.
- **Vorlagen in Projekten:** `deploy/workflow-templates/dependabot.yml` zusammen mit den
  Workflows nach `.github/` des Projekts kopieren. Dependabot scannt die Vorlagen im Harness
  selbst nicht; ihre SHAs aktualisiert ein Harness-PR, der diese Tabelle mitändert.
- **Vor jedem Merge eines Updates:** die Änderungen der Action zwischen altem und neuem SHA
  ansehen (`https://github.com/<owner>/<action>/compare/<alt>...<neu>`), besonders bei
  `claude-code-action`, `codex-action` und `run-gemini-cli`: Sie bekommen das Modell-Secret.

## Bekanntes Restrisiko

- **`sync-projects` (Harness):** Der Job checkt das Projekt mit `HARNESS_SYNC_TOKEN` aus und
  führt dann `.claude/harness/bin/sync.mjs` **aus dem Projekt** aus. Dieser Code liegt im
  Projekt-Repository; wer dort Code auf `main` bringt, erreicht den Token. Abhilfe (offen): das
  Sync-Skript aus dem Harness-Checkout selbst ausführen. Bis dahin schützen nur Branch-Regeln und
  CODEOWNERS der Projekte.
- `actions/checkout` steht in den Harness-Workflows auf v4, in den Vorlagen auf v6: zwei
  getrennt gepflegte Pins.
