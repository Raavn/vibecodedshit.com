# outbound

Lead finder. Searches GitHub for public repos built with Lovable, v0 and Bolt, keeps the ones with a live product, skips any repo already in the lead queue, scans the rest with the health scanner inside the `health:1.0` image and posts each repo with an outreach-worthy finding to the app's lead queue (`/api/ai/leads`, reviewed at `/admin/leads`). Nothing is sent to anyone: Peter approves every message.

What counts as a lead:

- **Live product.** The homepage is on a custom domain (not `*.github.io`, `*.vercel.app`, `*.lovable.app`, `*.netlify.app`, `*.pages.dev` and the other free hosts in `src/filter.ts`) and answers with HTML. Template and boilerplate repos are skipped. The repo was pushed in the last 30 days, has more than 20 commits and shows payments or auth.
- **Outreach-worthy top finding**, in rank order: a committed Supabase `service_role` key, another committed secret (5.4), a critical or high advisory in a production dependency (5.1), a secret still in git history (5.4), a failing install or build of the default branch (6.1). A dependency counts as production only when the root `package-lock.json` or `bun.lock` (read through the GitHub API) reaches it from `dependencies`; advisories in test runners and build tools never make a lead. Anything else is skipped, and every skip reason is counted in the run summary.
- **Users signal** (`hasUsersSignal`, `usersSignals`): a login or signup link, a pricing page or payments (Stripe, Paddle, Lemon Squeezy) in the homepage HTML or its same-origin scripts. Sent with the lead. The static layer runs first; the full run (install, build, typecheck, lint, tests) follows when the static layer has an outreach-worthy finding or the homepage has a users signal.
- **Contact** (`contactEmail`, `contactSource`), first found wins: the owner's public GitHub profile email (`github_profile`), a `mailto:` on the homepage (`homepage`), on its `/contact` page (`contact_page`), then `/.well-known/security.txt` or `/security.txt` (`security_txt`).

```
npm --prefix health ci
npm --prefix outbound ci
npm --prefix outbound run find -- --limit 10
```

Flags: `--limit` (default 10), `--signals lovable,v0,bolt,replit`, `--max-scans` (default 60), `--dry-run` (scan, post nothing).

The script imports the scanner from `../health/src`, so `health/` needs its own dependencies installed first. Needs `gh` logged in, Docker with `health:1.0` built (`npm --prefix health run image:build`), and `AIMEKO_TOKEN` in the environment or `~/ServerRoot/.env.agents`. `LEADS_API_BASE` overrides `https://app.vibecodedshit.com`.

Rules:

- Public repos only. No code from a scanned repo runs on the host: every scan step runs in the container, and git clone runs no hooks.
- Install steps use their own package cache (`~/.cache/health/outbound-packages`), never the one your own scans share. `HEALTH_PACKAGE_CACHE` overrides it.
- Without `AIMEKO_TOKEN` (a `--dry-run` only) the queue is not checked, so queued repos are scanned again.
- Contact comes from the owner's public GitHub profile and the live site. Commit emails are never read.
- Homepages are read as text only (nothing from them runs), with a timeout and a size cap, and every request and redirect must stay on a public host: no IP literals, `localhost` or private-use TLDs.
- A found secret is never tested against its provider, and its value is never stored (gitleaks runs redacted).
- This repo is public: no lead data, repo names or findings are committed. They live only in the app database.

## Requalify the queue

```
npm --prefix outbound run requalify -- --dry-run
npm --prefix outbound run requalify
```

Re-applies the rules above to leads already in the queue (`GET /api/ai/leads`, `--status NEW` by default): the stored top finding (for 5.1 the worst advisory's package is checked against the lockfiles and its severity against the public OSV API, by name and version only), the live-product checks and contact enrichment. A lead that fails gets `status: SKIPPED` and a `skipReason` through `PATCH /api/ai/leads/<id>`; a kept one gets `hasUsersSignal`, `usersSignals` and any new `contactEmail` with its `contactSource`. Nothing is deleted, and an email a lead already has is never replaced. Until the app has a PATCH route, new emails go through the existing POST upsert (which never touches status) and the skips are printed for Peter to set by hand. `--dry-run` prints the decisions and writes nothing.

## Own repos to the leaderboard

```
npm --prefix outbound run own -- --email <addr>
```

Full-scans every git clone under `~/ServerRoot` (`--root` to change): each folder at depth 1, and depth 2 inside folders that are not clones. Linked worktrees, `node_modules` and folders with "archive" in the name are skipped, and a remote is scanned once even with several clones. Each comparable run is submitted to the leaderboard with `--email` (or `VCS_SUBMIT_EMAIL`) and the repo hash only, never the repo name. `--dry-run` scans and submits nothing. The email is passed at run time: this repo is public.
