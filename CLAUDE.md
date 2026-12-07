# CLAUDE.md: instructions for the coding agent

## Sources of truth
- `docs/spec.md` defines the behaviour. If the code and the spec disagree, ask; don't guess.
- `docs/szabalyzat.md` holds the user-facing rules. The rules engine must follow it exactly.
- Record new decisions in the decision log, `docs/decisions.md`.

## Language
- Everything the user sees is **Hungarian**: UI, emails, error messages, validation messages, page titles.
- Code, identifiers, commits and comments are in English.
- URL paths and query parameters are English too (`/login`, `/admin/clubs`, `?returnTo=`); everything shown on the page is Hungarian.
- Hungarian formats:
  - Dates: `2026. 10. 01.` and `okt. 1., csütörtök`.
  - Time: 24-hour.
  - Decimal comma.
- Time zone: `Europe/Budapest`. Store UTC and display local time.
- The tone is informal ("tegező") and short.

## Quality rules
- The **rules engine** (standings, tiebreakers, walkovers, promotion and relegation, Elo, fixture generation) is a separate project or module made of pure functions, with **unit tests for every rule**. The UI may be rough; this part can't be.
- Every rule in the spec has at least one test. Edge cases: three-way ties, pairs dropping out mid-season, unplayed matches.
- Auth, emails and personal data: always flag them for human review in the PR or summary.
- Before a UI PR merges, call the `e2e-tester` agent (`.claude/agents/e2e-tester.md`, see `docs/e2e-tests.md`) on it and link its report in the PR.
- Never expose another player's email or phone number on a public page.
- Review findings, low ones included, are fixed in the PR where they were found. Don't open a new issue for a low finding. If one really is outside the PR's scope, add it as a checklist line to the open issue titled "Small follow-ups from PR reviews" (open a new one with that title only when none is open). New issues are only for work that is not a low review finding.

## Stack
- TypeScript everywhere, npm workspaces.
- `app/`: React Router v8 (framework mode, server-rendered) on **Cloudflare Workers**.
- UI: Tailwind CSS v4 + **shadcn/ui** (`app/app/components/ui`). Prefer an existing shadcn component over custom markup: `npx shadcn@latest add <name>` in `app/`.
- Pages behind login live in the app shell (`app/app/routes/app.tsx`, sidebar) and wrap their content in `AppPage` (`app/app/components/app-page.tsx`: full width, one header with title, description and actions). No own container or `<h1>` on those pages.
- Player pages are built from the building blocks in `app/app/components/blocks/` (gallery at `/dev/ui` in local dev) and follow `docs/ui-guidelines.md` (D181); a new pattern needs a mockup Peter approved first.
- Data: **Cloudflare D1** (SQLite) + **Drizzle ORM**. Schema in `app/app/db/schema.ts`, migrations in `app/drizzle/`. Access the DB only from `*.server.ts` modules.
- Auth: **Better Auth** (email + password, Google, Facebook). Not installed yet.
- Email: **Resend** (EU), called with plain `fetch`, no SDK. All mail goes through the outbox in `app/app/lib/email/outbox.server.ts`; templates are pure functions in `templates.ts`. Secrets: `RESEND_API_KEY`, `EMAIL_SECRET` (local: `app/.dev.vars`; without a key, dev logs emails to the console).
- Scheduled jobs (deadlines, reminders, auto-confirm): Cloudflare **Cron Triggers**.
- `watchdog/`: a separate Worker that opens `/health` every minute and logs the result (D169); own `wrangler.jsonc`, no bindings, deployed by CI after the app.
- `packages/rules/`: the rules engine. Pure TypeScript, no I/O and no Cloudflare imports, tested with **Vitest**.

## Commands (from the repo root)
- `npm run dev`: local dev server with a local D1.
- `npm test`: rules engine tests.
- `npm run e2e`: end-to-end browser suite (Playwright, own local D1); needs `npx playwright install chromium` once. Runs in CI as the `e2e` job, but only on release PRs (into `main`) or a PR labelled `e2e` (D149); on other PRs the job passes without running. Each run takes a free port (or `E2E_PORT`), so worktrees can run it at the same time; a busy `E2E_PORT` stops the run at once.
- `npm run typecheck`, `npm run build`.
- `npm run db:generate -w app -- --name <name>` after a schema change, then `npm run db:migrate:local -w app`.
- `npm run db:read -w app -- "<SELECT ...>" [--local]`: one read-only query, production by default. The script refuses writes. Treat the output as personal data: don't paste emails or names into PRs or public places.
- `npm run logs:read -w app -- [--since 1h] [--level error|warn|info] [--event "<event>"] [--request <id>] [--user <account id>] [--search "<text>"] [--limit 100] [--json]`: production logs (Cloudflare Workers Logs, kept 3 days), read-only. Needs `CF_LOGS_TOKEN` (Workers Observability token, KeePass group `PadelParbaj`, via the `core:secrets` script so the value stays out of the transcript) and `CF_ACCOUNT_ID`. Lines come from `app/app/lib/log.ts`: structured, no personal data; write new ones with `logInfo`/`logWarn`/`logError`, never with bare `console.*`.
- Branches: `develop` is the default branch. Branch from `develop` and open PRs against `develop`. Merging into `develop` does not deploy; once CI is green and no review comment is open, agents may merge there. "CI green" means all three PR checks: `check` (typecheck, tests, build), `e2e` (browser suite, `npm run e2e`) and `commitlint`, passed or skipped (on a docs-only PR `check` and `e2e` pass in seconds without running their steps, D125; on a PR into `develop` `e2e` runs only with the `e2e` label, D149). Add the `e2e` label to a develop PR that changes a flow the browser suite covers (match steps, results, scheduling, groups), or run `npm run e2e` locally before merging it. Merging is possible while one is still pending or red, so wait for all of them.
- **`main` and `develop` are protected** (D118, rulesets, no bypass): changes only through a pull request with merge commits, and GitHub refuses the merge until `check`, `e2e` and `commitlint` pass or are skipped. No force push, no branch deletion. The repo is public: never commit a secret or real player data (secret scanning with push protection is on).
- **Actions minutes are limited; don't waste them** (D117). A draft PR runs no CI; "Ready for review" starts it, and a newer push cancels the older run. Keep a PR in draft while you fix, run the local checks first, and push once per fix round, not per commit. Bring `develop` into your branch only when the PR has a conflict or GitHub won't merge it, not after every sibling merge. Re-run a CI job only after reading why it failed. A red `e2e` has a downloadable `playwright-report` artifact (traces, screenshots) on the run.
- Releases: `main` is production. A release is a merge of `develop` into `main` with a merge commit, done or approved by Peter only. Never push or merge to `main` yourself. Preparing a release PR includes: (1) bumping `"version"` in root `package.json` (`feat:` in the release -> minor, e.g. `1.0.0` -> `1.1.0`; only fixes/chores/other -> patch; major only when Peter decides), and (2) adding the top Hungarian entry in `CHANGELOG.md` (grouped by Újdonságok / Javítások / Változások linking the release's issues; reusable as the release PR description). CI's `deploy` job automatically creates and pushes a git tag matching `"version"` onto the `main` merge commit.
- `npm run db:seed:local -w app`: fake data in the local D1 for the milestone 1 walkthrough (`docs/walkthrough.md`). Local only: it takes no options and refuses remote. Running it again resets its own rows.
- `npm run db:seed:season:local -w app`: the same seed plus a running round 1 (accounts, 3 published groups, today in week 2, matches in every state), for trying the match pages (D127). Same guard: no options, refuses remote, CI and `NODE_ENV=production`; the wrangler call is always `--local`.
- Deploys are automatic: every push to `main` (so, only a release) runs GitHub Actions (`.github/workflows/ci.yml`): typecheck, tests, build, then remote D1 migrations, then deploy. PR checks (`check`, `e2e`, `commitlint`) run for every base branch; the browser suite itself only on release PRs or with the `e2e` label (D149). Migrations must be additive and safe on live data.
- `npm run deploy`: manual fallback only (CI down). Ask first.
- Accounts: `npm run auth:invite -w app -- <email> [--remote]` (optional since #113: anyone can sign up), `npm run auth:superadmin -w app -- <email> [--remote] [--revoke]` (the only way to grant Admin).

## Commits
- Conventional Commits (`feat:`, `fix:`, `docs:`, `ci:`, `chore:`, `refactor:`, `test:`), lowercase subject, e.g. `fix: accept the Access cookie on admin data requests`. CI runs commitlint on every PR's commits; check locally with `echo "<msg>" | npx commitlint`.
- Never force-push. If your branch falls behind `develop`, merge `origin/develop` into it (no rebase) and push normally.
