# CyberXmas infrastructure

How the application is built, configured, deployed and operated, and how it grows through the
release phases in [ROADMAP.md](ROADMAP.md). Everything runs as **one Cloudflare Worker**: SvelteKit
serves pages and the JSON API, and the same Worker runs the Cron Trigger jobs.

```mermaid
flowchart LR
  subgraph Edge["Cloudflare edge"]
    Access["Access<br/>(editors)"] --> Worker
    Turnstile["Turnstile<br/>(tip form)"] -.-> Worker
    Worker["Worker: SvelteKit fetch + scheduled"]
    Assets["Static Assets"] --- Worker
  end
  Worker --> D1[("D1<br/>source of truth")]
  Worker --> AI["Workers AI"]
  Worker --> RL["Rate Limiting"]
  Worker --> AE["Analytics Engine"]
  Cron["Cron Triggers"] --> Worker
  Worker --> Feeds["CISA KEV and advisories · GitHub advisories<br/>news RSS · CVE Services · GitHub OAuth"]
```

## Source layout

The project follows the [SvelteKit project structure](https://svelte.dev/docs/kit/project-structure).
Library code lives in `src/lib` and is imported through the `#lib/*` alias declared in
`package.json` `imports`. That alias resolves the same way in Vite, Node.js (tests and scripts),
esbuild (the cron bundle) and TypeScript.

```
src/
├ routes/                    pages and API endpoints (file-based routing)
│ ├ (public)/                public pages; +layout.server.ts loads their data on the server
│ └ api/**/+server.ts        one file per endpoint; re-exports handlers from #lib/server/api
├ hooks.server.ts            builds the request Context into event.locals; handleError
├ params.ts                  route param matchers ([id=id] parses to a number)
├ app.d.ts                   App.Locals, Turnstile window type
└ lib/
  ├ config/                  defaults.ts (every tunable) + index.ts (validated variable loader)
  ├ domain/                  rules and API types shared by server and UI
  │                          (incidents, edition dates, reports, tip sources, community, editorial)
  ├ util/                    pure helpers: encoding, crypto, bounded streams, validation, time zones
  ├ content/                 static UI content: demo stories, source list, door animation text
  ├ components/              Svelte components
  └ server/                  server-only (SvelteKit refuses to bundle it into browser code)
    ├ context.ts             Context, ApiEvent, feature detection
    ├ env.ts                 typed bindings, secrets and variables
    ├ api/                   endpoint logic (public, editorial, tips, community)
    ├ auth/                  editor auth (token / Access) and community sessions
    ├ db/                    every SQL statement, grouped by table
    ├ jobs/                  cron dispatcher, source collection, AI review and auto-publishing
    ├ http/                  JSON responses, bounded body parsing, cookies
    └ clients/               outbound APIs
      ├ http.ts              timeout, no redirects, User-Agent, bounded bodies
      ├ github.ts · cve.ts · cisa-kev.ts · github-advisories.ts · rss.ts
      └ cloudflare/          access.ts · turnstile.ts · workers-ai.ts · rate-limit.ts · analytics.ts
scripts/cloudflare-entry.ts  adds the cron handler to the adapter's Worker (see Build)
migrations/                  D1 schema, applied in order
```

**Dependency rules.** `util` imports nothing else. `config` imports `util`. `domain` imports
`config` and `util`. `components` and `content` may import `domain`, `config` and `util`, never
`server`. Inside `server`: `api` and `jobs` orchestrate; `db` and `clients` never import `api`
or `jobs`. SQL appears only in `server/db`, and a test enforces it (see Security).

**Why there is a build step for cron.** `@sveltejs/adapter-cloudflare` generates only a `fetch`
handler and uploads its output with `no_bundle`. `scripts/cloudflare-entry.ts` uses esbuild to
bundle `src/lib/server/jobs/index.ts` into `cyberxmas-jobs.js` beside the adapter output, then
points `main` at a small entry that exports `{ ...kit, scheduled }`. Durable Object or Workflow
classes would be exported the same way.

## Request flow

1. SvelteKit matches the route. Unknown paths get a 404, and an unsupported method gets a 405
   with an `Allow` header.
2. `hooks.server.ts` `handle` defines `event.locals.ctx` lazily. On first use it builds a
   `Context`: validated config (parsed once per isolate), feature flags derived from bindings and
   secrets, D1, the outbound HTTP client, metrics, and the **edition clock** (now, today and year
   in `EDITION_TIMEZONE`).
3. For a public page, the `(public)` layout's server `load` calls `loadPublicPage`, which reads
   the edition, feed, report or tip board through the same API handlers (and their edge cache),
   so the HTML arrives with its content and nothing moves after load. `hooks.server.ts` also
   preloads the Latin font files so text does not reflow when they arrive.
4. An API request runs its `+server.ts` export: a handler from `#lib/server/api`, which authenticates if needed,
   validates input with `#lib/domain`, and calls `#lib/server/db` and `#lib/server/clients`.
5. Unexpected errors reach `handleError`, which logs them (Workers Logs), counts a
   `request_error` event (Analytics Engine) and returns a generic message.

Scheduled runs build the same `Context` from `controller.scheduledTime`. The cron expression
selects the job from `config.schedule`, and an unknown cron fails loudly rather than defaulting
to a job.

## Cloudflare resources

| Product | Binding / setting | Status | Used for |
|---|---|---|---|
| Workers + Static Assets | `ASSETS` (adapter) | live | SvelteKit pages, API, built assets |
| D1 | `DB` | live | All state: incidents, doors, candidates, tips, sessions, digests, audit |
| Cron Triggers | `triggers.crons` | live | `CRON_COLLECT` source collection, `CRON_AI_REVIEW` ranking and auto-publishing |
| Workers AI | `AI` | live (off by default) | Ranks leads and, with `AI_AUTO_PUBLISH`, writes and publishes door stories. JSON-schema constrained |
| Rate Limiting | `TIP_LIMIT`, `REVIEW_LIMIT` | live | Tip submissions per account/IP, votes per account |
| Turnstile | `TURNSTILE_SITE_KEY` + secret | live | Bot check on tip submission (siteverify with `remoteip`) |
| Access | `EDITORIAL_AUTH`, `ACCESS_*` | **new** | Per-editor identity for `/editorial` and `/api/editorial` |
| Analytics Engine | `METRICS` → `cyberxmas_events` | **new** | Job runs, per-source failures, request errors |
| Workers Logs | `observability.enabled` | **new** | `console.*` output and exceptions |
| Custom Domain | `routes` (`custom_domain`) | live | `cyberxmas.com`, production only; the zone must be on Cloudflare |
| Cache API or KV | `CACHE` (KV) | phase 2 | Cache public reads keyed by edition day; purge on publish |
| Queues | `COLLECT_QUEUE` | phase 2 | One message per source: retries, backoff, dead-letter queue |
| Workflows | `SELECTION` | phase 2 | Durable daily selection: rank, fallback, schedule, alert |
| Email Service | `send_email` | phase 2 | Alert editors about failing sources, empty doors, AI failures |
| R2 | `MEDIA` | phase 4 | Approved images and generated share graphics |
| Secrets Store | none yet | optional | Share `GITHUB_CLIENT_SECRET` and similar across environments |

Each planned resource is added only when its feature lands, because each needs an account
resource ID and a change in behaviour. The adoption rules:

- **Cache (in use).** `server/http/cache.ts` keeps the public GET endpoints (edition, feed,
  report) in the Cache API for `PUBLIC_CACHE_SECONDS` (60) and in browsers for 30 seconds, never
  past the edition's next midnight, so a newly opened door is never hidden behind a cached
  response. Each handler builds its cache key from the parameters it reads, so unknown query
  strings share one entry instead of forcing a D1 read. The tip board is cached the same way for
  signed-out visitors only, and never in browsers. An editorial write clears this year's edition,
  the first feed page, the first tip page and the report itself in the data centre the editor
  reached; elsewhere a published, withdrawn or dismissed item changes within a minute. Only 200
  responses are stored; sign-in and the desk stay `no-store`. The Cache API works on the custom
  domain only, so on workers.dev every request reaches D1. D1 stays the source of truth.
- **Rate limiting at the edge.** The Worker limits tip submissions and likes itself. Reads are
  not limited in code: add a WAF rate limiting rule for `/api/*` on the zone (for example 120
  requests per minute per IP) so one client cannot run up D1 reads with unique searches.
- **Queues (phase 2).** Add them when collectors exceed what one cron invocation can do (more
  sources, NVD paging). `jobs/collect.ts` already isolates each source, so each becomes one
  message.
- **Workflows (phase 2).** Use them for automatic daily selection with the quiet-day fallback
  chain. Each step is idempotent and writes an audit event. Today the hourly AI review does the
  selection in one invocation (see Automatic publishing).
- **Email (phase 2).** Send alerts only to verified editor addresses. Alerts carry no tip
  bodies or user identities.

## Configuration

Configuration has four kinds, kept apart on purpose:

1. **Code defaults.** `src/lib/config/defaults.ts` holds every tunable: limits, sizes, timeouts,
   page sizes, AI model and caps, cron schedule. Change these by code review.
2. **Variables.** Plain-text `vars` in `wrangler.jsonc`, parsed and validated by
   `src/lib/config/index.ts`. An invalid value keeps its default and logs a warning once per
   isolate. `pnpm test` checks that `wrangler.jsonc` is valid, that its crons match the jobs,
   and that every variable is documented below.
3. **Secrets.** `wrangler secret put` in production, the ignored `.dev.vars` locally. They are
   never part of `Config`, so config can be logged safely.
4. **Bindings.** Declared in `wrangler.jsonc` and typed in `src/lib/server/env.ts`. A missing
   optional binding turns its feature off instead of failing requests.

### Variables

| Variable | Default | Purpose |
|---|---|---|
| `EDITION_TIMEZONE` | `UTC` | IANA zone in which each door opens at midnight. It drives the API embargo, scheduling, and the UI countdown and labels. Choose it before the first December edition; changing it mid-edition moves unopened doors. |
| `EDITORIAL_AUTH` | `token` | `token` uses the shared `EDITOR_TOKEN`. `access` uses a Cloudflare Access JWT. `access_and_token` requires both. |
| `ACCESS_TEAM_DOMAIN` | unset | `<team>.cloudflareaccess.com`, used to fetch signing keys and check `iss`. |
| `ACCESS_AUD` | unset | The Access application's Audience tag, checked against `aud`. |
| `COLLECTOR_SOURCES` | all eight | Collectors run by `CRON_COLLECT` (see Sources). `wrangler.jsonc` sets all but `bleepingcomputer`. Empty runs none. |
| `COLLECTOR_MAX_CANDIDATES` | `50` | Newest candidates stored per source per run. |
| `AI_REVIEW_ENABLED` | `false` | Runs the AI review when the `AI` binding is present. |
| `AI_AUTO_PUBLISH` | `false` | `true` lets the review write reports from its top picks and publish them to open, empty doors with no editor (see Automatic publishing). `false` keeps it to suggestions. |
| `AI_REVIEW_MODEL` | `@cf/meta/llama-3.3-70b-instruct-fp8-fast` | Workers AI model; it must support JSON-schema output. |
| `AI_REVIEW_MAX_TIPS` | `40` | Public tips per review (most liked first). `0` keeps community tips out of the review, so none is auto-published. |
| `AI_REVIEW_MAX_CANDIDATES` | `60` | Imported leads per review (newest first). |
| `AI_REVIEW_LOOKBACK_DAYS` | `14` | Age limit for imported leads in the review. |
| `EDITION_DATE_SHIFT_DAYS` | `0` | Preview only: run the edition clock this many days ahead. Leave unset in production. |
| `EDITION_TIME_TRAVEL` | `false` | Preview only: `true` adds a time machine to the preview banner, so each visitor can pick the edition date. Turns caching off. Never set it in production. |
| `SEARCH_INDEXING` | `true` | `false` serves a disallow-all `robots.txt` and `X-Robots-Tag: noindex`. Set on the preview. |
| `PUBLIC_CACHE_SECONDS` | `60` | Edge cache lifetime for public API responses (custom domain only). `0` turns it off. |
| `COMMUNITY_SESSION_DAYS` | `7` | GitHub sign-in session lifetime. |
| `CRON_COLLECT` | `0 * * * *` | Must also appear in `triggers.crons`. |
| `CRON_AI_REVIEW` | `5 * * * *` | Must also appear in `triggers.crons`. Five past the hour, after collection. |
| `GITHUB_CLIENT_ID` | unset | Public OAuth client ID. Sign-in is off until it and the secret are set. |
| `TURNSTILE_SITE_KEY` | unset | Public widget key. Tip submission is off until it, the secret and `TIP_LIMIT` exist. |

### Secrets

| Secret | Enables |
|---|---|
| `EDITOR_TOKEN` | Editorial API in `token` modes. At least 32 random characters. |
| `GITHUB_CLIENT_SECRET` | GitHub sign-in (with `GITHUB_CLIENT_ID`). |
| `TURNSTILE_SECRET` | Tip submission (with `TURNSTILE_SITE_KEY` and `TIP_LIMIT`). |
| `GITHUB_API_TOKEN` | The `ghsa` collector on a deployed Worker. Optional: a fine-grained GitHub token with no permissions. Without it GitHub answers most requests from Cloudflare's shared addresses with HTTP 403. |

### Features and what turns them on

| Feature | Requires |
|---|---|
| Public calendar, feed, reports | `DB` |
| Community sign-in | `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` |
| Tip submission | sign-in + `TIP_LIMIT` + `TURNSTILE_SITE_KEY` + `TURNSTILE_SECRET` |
| Tip likes | sign-in + `REVIEW_LIMIT` |
| Editorial desk | `EDITOR_TOKEN` and/or `ACCESS_TEAM_DOMAIN` + `ACCESS_AUD`, per `EDITORIAL_AUTH` |
| AI shortlist | `AI_REVIEW_ENABLED=true` + `AI` |
| AI auto-publishing | AI shortlist + `AI_AUTO_PUBLISH=true` |
| Metrics | `METRICS` |

### Moving editors to Cloudflare Access

1. In Zero Trust, create a self-hosted Access application for `cyberxmas.com/editorial*` and
   `cyberxmas.com/api/editorial*`, with a policy for the editors' identities.
2. Copy its Audience tag. Set `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD` and
   `EDITORIAL_AUTH=access_and_token`. Deploy, then confirm the desk opens with the key.
3. Switch to `EDITORIAL_AUTH=access` and delete `EDITOR_TOKEN`. The desk now shows each
   editor's email, and the shared key is gone.

The Worker verifies the `Cf-Access-Jwt-Assertion` signature, issuer, audience and expiry itself,
so requests that bypass Access (for example a `workers.dev` URL) are still rejected.
`wrangler.jsonc` also turns `workers_dev` and `preview_urls` off for production.

Until then the desk relies on one shared `EDITOR_TOKEN`. The audit trail records the editor on
every desk action (`editorial_events.actor`), but with the shared key that is always
"shared editor key"; Access is what makes it a name.

## Sources

`CRON_COLLECT` reads these fixed origins hourly. Each source fails on its own, and a lead is kept
for 14 days (`collection.maxAgeDays`), which is what lets empty doors be backfilled. Provider
status pages are no longer polled.

| ID | Source | Kept per lead |
|---|---|---|
| `cisa` | CISA Known Exploited Vulnerabilities catalog (JSON) | CVE ID and name, CISA's short description and required action; links to the CVE record |
| `ghsa` | GitHub Advisory Database, reviewed and rated critical (REST API; set `GITHUB_API_TOKEN` when deployed) | Summary line, affected packages, CVSS score. The long description is not kept: it can hold reproduction detail |
| `cisa_advisories` | CISA advisories and alerts (RSS) | Headline, link, date, description text |
| `hackernews` | The Hacker News (RSS) | Headline, link, date, teaser |
| `krebs` | KrebsOnSecurity (RSS) | Headline, link, date, teaser |
| `helpnetsecurity` | Help Net Security (RSS) | Headline, link, date, teaser |
| `therecord` | The Record (RSS) | Headline, link, date, teaser |
| `bleepingcomputer` | BleepingComputer, security stories only (RSS). Off in `wrangler.jsonc`: it answers a deployed Worker with HTTP 403 | Headline, link, date, teaser |

Only the feed is read, never the article, and an item is dropped unless its link is an HTTPS story
page on the publisher's own host. Feed text is stored as plain text with markup removed.

## Automatic publishing

With `AI_AUTO_PUBLISH=true` the calendar runs without an editor. At five past every hour the AI
review looks for doors of this edition that have opened and hold no report, past ones included.
When there are none it does nothing beyond the day's first shortlist. Otherwise:

1. **Rank, per door.** Each empty door (at most five per run, newest first) is offered only the
   pending leads from its own date in the edition time zone. If there are none, it is offered the
   leads from the day before, which is the news a door opens with. With neither it stays empty
   and is tried again every hour. The model sees bounded metadata for those leads (headline,
   category, source domain, date, likes) and ranks them; the top pick takes the door. A tip is
   dated by when it was sent. On the preview, whose edition clock runs ahead, a door is matched
   to the real day it stands for.
2. **Write.** For each pick the model gets that lead's headline and the source's own description
   and writes the summary and the defensive summary. It is told to use only those facts and never
   to include exploit code, commands or reproduction steps. For a news story it also picks the
   category.
3. **Fill in the rest from the source, not the model.** The headline and original source URL are
   the lead's. The incident date is the source's publication date (none for a community tip). The
   CVSS score is the advisory's own, or the base score in the CVE record when the lead names a
   CVE, and only on vulnerabilities.
4. **Publish.** The report goes through the same validation as an editor's, the lead is marked
   reviewed, and the door is assigned with `published_at` at the door's opening instant, so a
   backfilled door shows at once. The audit trail gets an `ai_publish` row by `AI editor`.

The desk's **Auto-publish now** button runs the same steps at once, also when `AI_AUTO_PUBLISH`
is off, and reports how many reports it published.

A story whose text fails validation leaves its door empty and its lead pending, and the next hour
retries. Nothing reviews these reports before readers see them: the desk can edit or withdraw
them afterwards, and `AI_AUTO_PUBLISH=false` goes back to suggestions only. Community tips are
candidates too, so an unreviewed tip can become a door; set `AI_REVIEW_MAX_TIPS=0` to prevent
that. Leads are collected for the last 14 days only, and news feeds hold just their latest
items, so a door further back than a source reaches may have nothing to be backfilled from.

## Environments

| | Local | Preview | Production |
|---|---|---|---|
| Run | `pnpm dev` (UI, demo data) · `pnpm preview` (full Worker) | `pnpm deploy:preview` | `pnpm deploy` |
| Worker | local | `cyberxmas-preview` (workers.dev) | `cyberxmas` |
| D1 | `.wrangler/state` via `pnpm db:local` | separate `cyberxmas-preview` database | `cyberxmas` |
| Secrets | `.dev.vars` | `wrangler secret put EDITOR_TOKEN --name cyberxmas-preview` | `wrangler secret put` |
| Editorial sign-in | `EDITORIAL_AUTH=token` | `EDITORIAL_AUTH=token` | token, later Access |
| GitHub sign-in | local callback app | off (no `GITHUB_CLIENT_ID`) | `cyberxmas.com` callback |
| Edition clock | real | 11 days ahead, or any date from the time machine | real |

The preview is `env.preview` in `wrangler.jsonc`. It collects the real sources hourly into its own
database and runs the edition clock ahead, so doors can be drafted, auto-published and checked before
December without touching production. Only the edition clock moves: collection, sessions and
audit timestamps use real time. With `EDITION_TIME_TRAVEL=true` the banner has a time machine: it
sets the `cyberxmas-date` cookie, and the server then runs that visitor's edition clock on the chosen
date, so doors, embargo, countdowns and the desk's scheduling rules all behave as on that day.
Public responses are not cached while time travel is on.

**The preview is public.** It runs on a guessable workers.dev name, and the time machine lets any
visitor set the date and read every scheduled door. Treat everything drafted there as published,
or put a Cloudflare Access application in front of the preview hostname before drafting real
December stories on it.

`scripts/deploy-preview.ts` builds with `CLOUDFLARE_ENV=preview`
(the adapter then writes the preview's bindings into its generated config), applies the preview's
migrations and deploys. After it runs, the build output belongs to the preview, so always deploy
production with `pnpm deploy`, which rebuilds.

## Build, CI and deployment

- `pnpm check` runs `svelte-kit sync` and `svelte-check` (strict TypeScript, including
  components).
- `pnpm test` runs Node's test runner directly on TypeScript (Node 22.18 and later strip types
  natively). D1 is replaced by `node:sqlite` with every migration applied.
- `pnpm build` runs `vite build` and then `scripts/cloudflare-entry.ts`.
- CI (`.github/workflows/ci.yml`) runs check, test and build on Node 22/24/26. On Node 26 it
  also smoke-tests the packaged Worker against an empty local D1 and runs
  `wrangler deploy --dry-run`. CI holds no Cloudflare credentials and never deploys.
- Release order: apply migrations (`wrangler d1 migrations apply DB --remote`), then deploy.
  Migrations must stay backwards compatible with the version already running.
- Rollback: `wrangler rollback` for code, and D1 Time Travel (`wrangler d1 time-travel restore`)
  for data within its retention window.

## Data roadmap

Current tables: `incidents`, `calendar_entries`, `editorial_events` (filled by triggers),
`editorial_candidates`, `editorial_source_state`, `community_tips`, `community_tip_likes`,
`community_sessions`, `community_blocks`, `editorial_ai_digests`.

Next migrations, in order:

1. `evidence` (incident_id, url, kind, verification) and `sources`: one canonical incident with
   many evidence records, as ROADMAP.md describes, plus a `verification` column on `incidents`.
2. Expiry of `community_sessions` and old digests, by a cleanup step in the hourly job.
3. Votes by type, the reputation ledger and roles (phases 3 and 4).

## Security model

- **SQL injection.** Every value is passed with `.bind()`. Template literals splice in only
  fixed SQL fragments that are module constants (column lists, the publication predicate,
  ordering). Search uses `instr()` on a bound value, so there are no `LIKE` wildcards. `ORDER BY`
  is never caller-chosen text, and `LIMIT`/`OFFSET` are bound integers.
  `db/sql-safety.test.ts` fails the build if `.prepare(` appears outside `src/lib/server/db`, or
  if a db module interpolates anything but a constant fragment.
- **Embargo.** Visibility is decided in SQL for every public read (calendar, feed, detail),
  never in Svelte. Scheduled doors get `published_at` set to the door's opening instant in the
  edition time zone.
- **Authentication.** Editors use an Access JWT verified in the Worker, a constant-time bearer
  token comparison, or both. Community members use a GitHub OAuth flow with PKCE and state, and
  a random session token stored hashed in a `__Host-` cookie. State-changing community requests
  require a same-origin `Origin` header.
- **Outbound requests (SSRF).** The Worker never fetches a user-supplied URL. Collectors use
  fixed origins, and every request goes through `clients/http.ts`: no redirects, a timeout, and
  size-bounded bodies. CVE IDs are validated before they are placed in URLs.
- **Untrusted text.** Svelte renders all feed and user text as text. Source links must be HTTPS
  and free of credentials. The AI prompts treat input as data. Ranking output is limited to
  supplied IDs and a fixed list of reasons. Written output is two bounded plain-text fields and a
  category from the fixed list; links, dates, scores and headlines never come from the model.
  Feed and tip text can still steer what the model writes, which is the accepted risk of
  `AI_AUTO_PUBLISH`.
- **Transport.** Every response sends HSTS for a year (pages from `hooks.server.ts`,
  static files from `_headers`). The HTTP to HTTPS redirect is the zone's Always Use HTTPS
  setting, which must stay on.
- **Abuse.** Rate limits per account and IP, a cap of 10 tips per account per 24 hours,
  Turnstile bound to hostname and action, canonical-source deduplication, and no IP addresses
  stored in D1. Tips are public as soon as they are sent, so the desk shows who sent each one
  and can block the account: that dismisses its pending tips, ends its sessions, removes its
  likes and refuses its next sign-in. A dismissed tip frees its source for another submission;
  a source that became a report stays taken.
- **Audit.** Database triggers log every change to reports, doors, candidates and tips, and the
  desk API adds a `desk_*` row with the editor's name for each action.
- **Content Security Policy.** Scripts need a per-request nonce or one of two fixed Cloudflare
  origins. Stylesheets must come from the site itself; only `style` attributes may be inline.

## Observability

- **Workers Logs** (`observability.enabled`) capture `console.error` from `handleError`, job
  failures and invalid-variable warnings.
- **Analytics Engine** dataset `cyberxmas_events`: `index1` is the event, `blob1` the event,
  `blob2` the label, `blob3` the status, and `double1` onwards the values. Events:
  - `collection` (label: source, status: `ok`/`error`, double1: candidates)
  - `ai_review` (status, double1: rows considered, double2: suggestions, double3: reports published)
  - `request_error` (label: route ID)

  Example query (SQL API):

  ```sql
  SELECT blob2 AS source, blob3 AS status, SUM(_sample_interval) AS runs
  FROM cyberxmas_events
  WHERE blob1 = 'collection' AND timestamp > NOW() - INTERVAL '1' DAY
  GROUP BY source, status
  ```
- **Alerting (phase 2).** A scheduled check emails editors when a source has failed for 6
  consecutive hours, when tomorrow's door is empty after 18:00 edition time, or when the AI
  review fails.

## Next steps

1. **Remote functions.** Public pages now get their data in a server `load`
   (`routes/(public)/+layout.server.ts`, which calls `server/api/pages.ts`), so they render
   complete on the server. Move the tip form and editorial actions to remote functions
   (`form` / `command` in `*.remote.ts`). Keep the JSON endpoints as the public API.
2. Phase 2 resources (Queues, Workflows, Email) as their features are built.
