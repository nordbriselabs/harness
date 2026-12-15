# <projekt>

@.claude/harness/regeln.md

The shared rules above bind every agent. This file only adds project facts. It wins on
stack, commands and conventions, never on the hard limits or the safety rules.
What the app is and never becomes: `LEITLINIE.md`.

## Stack

- <projekt>: <language, framework, platforms>

## Commands

Run from the project root. CI runs the same checks (`.github/workflows/ci.yml`).
Use only forms the harness guard allows: npm or pnpm scripts (`npm test`, `pnpm run lint`,
`pnpm --filter <package> run <script>`; always with `run`, never the short form `pnpm <script>`),
`go test`/`go build`, `python -m pytest`, or a project script run as `./script.sh`. Other
tools are blocked in autonomous runs and show up as guard blocks in the Autopilot report.

- Install: `<command>`
- Build: `<command>`
- Test: `<command>`
- Lint: `<command>`

## Layout

- `<folder>/`: <what lives there>
- ADRs: `docs/adr/`

## Conventions

- <naming, error handling, test style, anything an agent must know>

## Project limits

- <limits beyond the shared rules, e.g. supported OS versions, offline only>
