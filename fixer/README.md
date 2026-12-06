# fixer

Tier 1 fix runner. For every paid lead (`paidAt` set in `GET /api/ai/leads`) that has no fixer pull request yet, it clones the repository, runs a full health scan, lets a headless Claude agent fix each AI-solvable parameter scoring under 100, gates every change on a rescan, and opens the changes that pass as pull requests. It never merges, never touches a deploy and never uses, tests or rotates a secret.

```
npm --prefix health ci
npm --prefix fixer ci
npm --prefix fixer run fix -- --dry-run --lead <id>
npm --prefix fixer run fix -- --open <dry-run folder>
npm --prefix fixer run fix
```

Flags: `--dry-run` writes the diffs, PR bodies and a report to `FIXER_DRY_RUN_DIR` (default `~/.cache/vcs-fixer/dry-run`), opens no pull request and writes nothing back. `--lead <id>` runs one lead.

## Step by step

1. `--dry-run --lead <id>` prints the folder it wrote: one `.diff` and one `.md` per change that passed the gate, plus `report.json` and `report.md`.
2. Review the folder. Delete a `.diff` file to reject that change. Edit a `.md` file to change the pull request: its first `# ` line is the title, the rest is the body.
3. `--open <folder>` opens the pull requests of the changes you kept. It runs no agent and no scan, needs only `AIMEKO_TOKEN` and `GH_TOKEN`, and applies the same skips as a full run (existing fixer pull request, private repository without access). Each diff is applied to the current default branch; one that no longer applies is dropped and named in the summary. Then it writes back and sends the Telegram summary.

## Per lead

1. **Skip** a lead whose repository already has a pull request (any state) from the bot on a `vcs-tier1/` branch, a private repository where the bot is not a collaborator, and a repository with a tracked symlink that points outside it.
2. **Baseline**: a full scan (`health:1.0`: install, build, typecheck, lint, tests and every parameter) of the default branch.
3. **Targets**: parameters marked `aiSolvable` by `GET /api/ai/methodology/fixability?version=1.0`, measured or failed, under 100.
4. **Agent**, once for the foundation and once per target, each from a clean checkout of the default branch. The prompt is built from the parameter's rubric in `health/methodology/v1.0/dimensions/` (definition, scoring, how it is measured for the repository's languages, rationale) and its lowest-scoring units. The agent has Read, Edit, Write, Glob and Grep inside the clone only, plus a `rescan` tool that runs the full scan on its working tree (`FIXER_MAX_RESCANS` times at most).
5. **Gate**: the rescan is valid; install, build, typecheck and tests that passed still pass and no new one fails; the target scores higher; no other measured parameter drops or stops being measured. A failing change is dropped and recorded in the report and the Telegram summary, never pushed. A change containing the value of any of the fixer's own secrets is dropped too.
6. **Pull requests**: from the bot's fork for a public repository, from a branch in the repository for a private one (the bot is a collaborator). One foundation pull request (`vcs-tier1/foundation`: `AGENTS.md`, or a section in the repository's existing `CLAUDE.md`, `.github/copilot-instructions.md` or `.cursorrules`, with red-green TDD and keep-checks-passing rules, plus backfilled tests that pin current behaviour) and one per parameter (`vcs-tier1/<id>-<key>`). Each body has before/after scores and health, what changed, and why it is grouped this way. For 5.4 the secret is only removed from the tree and the body tells the owner to rotate it.
7. **Writeback**: `PATCH /api/ai/leads/<id>` with the fields the route has. It has no `fixStatus`, `fixPrUrls` or `fixedAt` yet, so nothing is sent today and each PR body says so. Then one Telegram summary through `POST /api/ai/notify`.

## Environment

| Variable | Default | |
| --- | --- | --- |
| `AIMEKO_TOKEN` | `~/ServerRoot/.env.agents` | `x-ai-token` for the leads, fixability and notify routes |
| `ANTHROPIC_API_KEY` | | the agent |
| `GH_TOKEN` | | the bot account; optional in a dry run (public repositories only, cloned anonymously) |
| `FIXER_MODEL` | `claude-sonnet-5-5` | |
| `FIXER_MAX_BUDGET_USD` | `20` | per lead, over all its agent runs |
| `FIXER_MAX_TURNS` | `40` | per agent run |
| `FIXER_MAX_RESCANS` | `3` | per agent run |
| `FIXER_GIT_NAME`, `FIXER_GIT_EMAIL` | `vibecodedshit fixer` | commit author |
| `LEADS_API_BASE` | `https://app.vibecodedshit.com` | |
| `X_BASE_URL` | `https://x.aimeko.com` | notify route |

## Isolation

- **Locally** every scan step runs in the `health:1.0` container, as in `outbound/`: build it with `npm --prefix health run image:build`. git clone runs no hooks.
- **In Cloud Run** there is no Docker, so the fixer image is built on `health:1.0` and runs each step as a subprocess of the unprivileged `sandbox` user, with a scrubbed environment (no token, key or cloud credential). Steps cannot read the fixer's own process. Network is not cut per step; what keeps a malicious repository from reaching anything is that the job's service account can touch only the lock bucket.
- **Secrets**: `deploy.sh` reads them from Secret Manager at deploy time and sets them as job environment variables, instead of `--set-secrets`. With `--set-secrets` the job's service account needs `secretAccessor`, and scanned code that reaches the metadata server could use its token to read them. The trade-off: anyone with Cloud Run viewer on the project can see the values, and a rotated secret needs a redeploy.
- **The agent** has no shell and no web tools, may read and write only inside the clone (never `.git`), and loads no settings, hooks, `CLAUDE.md` or MCP config from the repository.
- This repo is public: no lead data, repo names or findings are committed. Dry-run output stays outside the repository.

## Cloud Run Job

`deploy.sh` (run by hand, never by CI) enables the APIs, creates the Artifact Registry repository, the `fixer-runner` and `fixer-invoker` service accounts and the lock bucket, builds both images with `cloudbuild.yaml`, deploys the `fixer` job (gen2, 4 CPU, 16 GiB, 24 h task timeout, no retries) and a Cloud Scheduler job that starts it every 15 minutes. Each execution takes `fixer.lock` in the bucket first and exits when another holds it; a lock older than 25 hours is broken.

Before the first deploy, create the bot GitHub account and three Secret Manager secrets in `ovai-501913`: `fixer-anthropic-api-key`, `fixer-gh-token` (the bot's token, `public_repo` + `repo` scope for private repositories it is invited to) and `fixer-aimeko-token`.
