# AGENTS.md

AI coding agent guide. Workflow & setup: [CONTRIBUTING.md](CONTRIBUTING.md) · Architecture: [docs/README.md](docs/README.md) · UI spec: [docs/design/ui-standard.md](docs/design/ui-standard.md).

## Repo map (DSH `0.2.2-rc.5`)

- `ds-bot/` — Core DSH plugin (`index.js`, `src/{host,client,deep-view,office,shared}/`, `web-search.js`, `web-fetch.js`, `code-mode.js`)
- `app/` — Electron desktop app (`src/` main, `ui/src/` React UI, `engine/` DSH host profile)
- `link/` · `mobile/` — Noise IK link & Relay Server; Expo RN app + browser remote
- `cloud-auth/` · `telemetry/` · `browser-plugins/` · `docker/` — OAuth Worker, opt-in telemetry, browser wrappers, Docker
- `docs/` · `scripts/` — Plans (`docs/plans/`), design specs, and CI/hygiene scripts

**Core invariants:** Each Bot has its own profile in DSH Sessions (private chat, per-group chat, background tasks). Model Bots use DSH's agent loop; local-agent Bots use the CLI's loop; auxiliary/media/web calls bypass it. Only Main Bots manage Bots; only the user deletes Bots or changes Main Bot status.

## Hard rules

1. **Build on DSH; never patch it.** Use documented APIs (`@deepseek-ai/dsh/profile-boot`, `dsh` CLI); report missing capabilities.
2. **No secrets.** Never write, print, or commit keys, tokens, cookies, personal paths/emails, or `DSH_HOME`; use `ds-bot/dev/mock-llm.mjs` in tests.
3. **Original material only.** Apache-2.0-compatible code or official connected-product logos must go in `NOTICE`.
4. **Never hand-edit generated bundles.** `ds-bot/` `npm run build` outputs 5 committed files (`client.js`, `assets/deep-view-rich.js`, `office.js`, `src/shared/release-notes-generated.js`, `link.js`); edit source, rebuild, commit both.
5. **Never touch user DSH data.** Isolate test state in `.dsh-test-<name>/`; never point at `~/.dsh`, `~/.ds-bot`, or a running DSH.
6. **Canonical UI carriers only (`ds-bot/src/client/ui/index.js`, [ui-standard.md](docs/design/ui-standard.md)).** One card: `DeepView` (inline pending cards via `RequestTail`). One status surface: `DynamicIsland`. Nothing new above the composer. Reuse `ui/index.js` primitives (`z-index < 45`, no raw `<select>`/`<input type="range">`/`role="switch"`/custom modals in `ds-bot/src/client/` or `app/ui/src/`). Never widen composer allowlists, style-debt baselines, or UI guard enforcement files without maintainer `ui-slot-approved`.
7. **Architecture & i18n guards.** Zero ESM cycles in `ds-bot/index.js` + `src/host/`; sync `rt` types (`node scripts/rt-contract.mjs --write-types`). No `--dsh-*` or DSH-private selectors in `app/ui/src/` outside `*-dsh.js`. Translate every `t('...')` in `ds-bot/src/{client,shared}/` across `locales/{zh,ja,ko,es,fr,de}.js`.

## Checks

Setup, browser tests, and smoke bench: [CONTRIBUTING.md#set-up](CONTRIBUTING.md#set-up) · [CONTRIBUTING.md#test-a-change](CONTRIBUTING.md#test-a-change).

```sh
# ds-bot/ (low-RAM: `npm run test:windows`)
npm run build && npm test && npm run lint
# app/: build, test, node ../scripts/check-desktop-selectors.mjs
# link/ & mobile/: typecheck, test   |   cloud-auth/ & telemetry/: test
# Repo-wide leak scan (CI-enforced on every PR, from repo root):
t=$(mktemp -d) && git archive HEAD | tar -x -C "$t" && node scripts/scan.mjs "$t"; rm -rf "$t"
```

Run checks for every touched package; add smoke bench for `ds-bot/index.js` or `src/host/`, and `test:browser` for `src/host/browser/`.

## Git, PRs & reviews

Policy: [CONTRIBUTING.md#how-we-work](CONTRIBUTING.md#how-we-work) · Credit: [CONTRIBUTING.md#issue-co-author-credit](CONTRIBUTING.md#issue-co-author-credit).

- **Branches:** From `origin/dev` (`fix/`, `feat/`, `docs/`, `chore/`; never `dev/*`), targeting `dev`. Sync with `scripts/merge-dev.sh`; never rebase or force-push pushed branches.
- **PRs:** Fill `.github/pull_request_template.md`, link `Fixes #<n>`, add user-visible **Changelog** line (never edit `CHANGELOG.md`), include `Agent: <Agent> (<Model>)` + `agent/*` label. Human requester is git author/committer; never add AI as author or `Co-authored-by`.
- **Reviews:** Start with `Review: approved | changes-requested | needs-decision` and `Reviewer: <Agent> (<Model>) @ <short-sha>`, plus `review/*` and `reviewed-by/<agent>` labels.
- **Scope & style:** Check `docs/plans/` and `docs/vision.md`; skip `maintainer`/assigned issues; comment **why**, write English imperative commits, keep EN/ZH docs in sync. Skills: [issue-triage](.agents/skills/issue-triage/SKILL.md) · [ui-interaction-audit](.agents/skills/ui-interaction-audit/SKILL.md) · [record-browser-gif](.agents/skills/record-browser-gif/SKILL.md).
