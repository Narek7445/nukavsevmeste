# Current-state technical audit

**Audit date:** 2026-12-06  
**Repository:** `Narek7445/nukavsevmeste`  
**Audited branch:** `main` at `f0d902bb82ab8076c20aabfc35b26a185c9b4622`  
**V2 working branch:** `v2/rebuild` (created from the audited main commit)

> This is a repository-level audit. It does not claim to have inspected production D1 rows, Cloudflare Access policies, Worker secrets, DNS settings, or live analytics. Those require separate authenticated checks. Production must remain unchanged during the rebuild.

## 1. Current architecture

| Area | Current implementation | Audit finding |
|---|---|---|
| Public frontend | Static HTML pages with large inline CSS/JavaScript | No framework, TypeScript, package manifest, lockfile, or build pipeline |
| Hosting | GitHub Pages with custom domain in `CNAME` | Current production path; keep it intact until v2 passes parity checks |
| API | Cloudflare Worker, `worker/src/index.js` | One JavaScript file, approximately 61 KB / 842 lines, with route handling and SQL inline |
| Database | Cloudflare D1 | Main performance archive stored as JSON in `app_state`; articles and voting data use separate tables |
| Images/files | Cloudflare R2 binding `IMAGES` | Worker upload and public file-serving paths are present |
| SEO generation | Node.js script `scripts/generate-seo-pages.mjs` | Generates static contestant and article pages from the API |
| Automation | GitHub Actions | Separate Worker deployment and SEO generation workflows |
| Tests | No tracked test directory or test files found | Regression coverage must be introduced before moving functionality |

The repository contains 279 tracked paths, 133 HTML files, 112 generated contestant profile pages and 2 generated article pages at the audited commit. The 112/2 counts describe committed generated HTML, not a verified count of current production database records.

## 2. Existing page and feature surface

The repository has pages/directories for:

- Homepage and 404/maintenance pages
- Contestant directory and generated contestant profiles
- Seasons and performance archive
- Winners, experts, statistics and audience rating
- Articles and generated article pages
- Games
- Admin panel and admin route
- Shared theme/profile assets

The feature set to preserve includes participant/performance management, photos and galleries, video embeds, performance voting, audience polls (including multi-select), articles with attachments and article polls, events/countdown, experts and tags, maintenance mode, changelog/version management, feedback and admin analytics.

The audit is not a replacement for a full click-through acceptance test. We will turn this list into a route-by-route and workflow-by-workflow parity checklist before rebuilding each area.

## 3. Static generation and SEO findings

Current generator: `scripts/generate-seo-pages.mjs`.

What it already does well:

- Fetches participants, published articles and events from the API.
- Groups performances into contestant profiles and renders complete HTML at build time.
- Includes canonical URLs, Open Graph/Twitter metadata and JSON-LD.
- Reuses the existing directory/article page styles to keep generated pages visually consistent.
- Creates a sitemap containing fixed sections plus generated contestant/article URLs.
- Filters hidden performances out of generated public profiles.

Issues to address in v2:

1. **Stale generated pages are not removed.** The script writes current pages but does not reconcile the generated directories against the current published/visible dataset. A deleted or hidden entity can leave an old HTML file available.
2. **Participant `lastmod` is not entity-specific.** Every contestant URL currently uses the top-level `participants.updatedAt` value. This can make unrelated profile pages appear updated together.
3. **Slug identity is derived from the display name.** The generator does not maintain an explicit stable ID-to-slug registry. Renames and transliteration collisions need a deterministic redirect/alias strategy.
4. **Optional data failures are silently tolerated.** Event and poll fetch failures can produce a successful-looking build with incomplete profile/event/poll content.
5. **The workflow can race.** The SEO workflow commits generated output back to `main`; retries exist, but there is no workflow-level concurrency group or build deduplication.
6. **Generation is a custom HTML templating system.** This works, but the next implementation should move page templates, content models, metadata and sitemap generation into a typed build pipeline.

Current sitemap snapshot: 9 fixed section URLs, 112 contestant URLs and 2 article URLs. All contestant entries currently carry the same date in the committed sitemap.

## 4. API and database findings

The Worker currently exposes public endpoints for participants, articles, events, experts, polls, poll results, site status and performance-vote results. Admin endpoints cover participant and image management, articles and uploads, events, experts/tags, polls, maintenance status, versions, feedback and analytics.

Important implementation details:

- The main performance archive is read from `app_state` as one JSON value rather than normalized performance/participant tables.
- Article data is stored in an `articles` table, with separate article reactions and article-poll tables.
- Performance votes, site poll votes, events, experts, maintenance state, versions and other settings are also stored in D1.
- Several tables are created lazily by `CREATE TABLE IF NOT EXISTS` calls at runtime.
- `worker/schema.sql` currently declares only the `app_state` table and seed row. It is not a complete description of the runtime schema.
- The Worker includes public cache helpers and invalidation logic; caching behavior and query counts need dedicated tests before refactoring.
- The Worker issues a signed admin bearer token with a 12-hour TTL. The admin frontend stores it in `sessionStorage`.

V2 must introduce explicit, versioned migrations and typed data access. Do not normalize or rewrite the production archive until a verified D1 export and rollback plan exist. The current JSON archive can remain the compatibility boundary initially; normalization should be a separate, tested migration rather than an incidental part of the frontend rebuild.

## 5. Data-source discrepancy — migration blocker

The checked-in `participants.json` is approximately 1.47 MB and currently contains only **11 performance records across 9 names**. All 11 records contain Base64 photo data. In contrast, the audited Git tree contains 112 generated contestant profile pages, and the SEO generator fetches the live API rather than reading this JSON file.

Therefore:

- Do **not** assume the checked-in `participants.json` is the current production archive.
- Do **not** import this file into a new database or overwrite D1 with it.
- The production D1 archive must be exported and reconciled with the current public API output before any data migration.
- The legacy JSON file should be treated as a potentially stale backup until verified.

This discrepancy also means the repository README's historical description of `participants.json` as the shared public source is out of date relative to the current API-backed implementation.

## 6. Security and deployment observations

- The admin UI is a public static asset; `robots.txt` disallows crawling of `/admin/`, but robots directives are not access control.
- API admin routes verify a signed bearer token. The repository does not prove that Cloudflare Access is configured for the admin page or API.
- V2 should use Cloudflare Access for the admin surface **and** retain server-side authorization on every privileged API endpoint. CORS and hidden navigation are not security boundaries.
- The Worker deployment workflow deploys on changes under `worker/**` or `wrangler.toml`.
- The SEO workflow runs on selected pushes, schedule, manual dispatch and a repository-dispatch event.
- The current repository has no package manifest or automated test suite, so dependency management, formatting, static analysis and regression testing need to be established.

## 7. Recommended v2 direction

- **Public site and static generation:** Astro + TypeScript, with static prerendering for content pages and minimal client-side JavaScript for interactive features.
- **API:** Hono + TypeScript on Cloudflare Workers, split into domain modules.
- **Database:** Existing D1 retained; Drizzle ORM and SQL migrations introduced carefully, initially mapping the current schema without destructive changes.
- **Validation:** Zod schemas shared between API and admin forms.
- **Complex admin interactions:** React only where it materially helps (for example, the article editor); use Astro/native components for ordinary pages.
- **Storage:** Keep the existing R2 bucket and immutable asset URLs.
- **Testing:** Vitest for unit/API logic and Playwright for public/admin end-to-end flows.
- **CI/CD:** GitHub Actions with separate checks, preview builds and explicit production deployment approval.
- **Hosting:** Target Cloudflare Workers Static Assets for the new Astro static output. This is compatible with Astro's static build model; the current Cloudflare/Astro guidance recommends Workers for new projects. Keep GitHub Pages live until the v2 preview is verified.

Official deployment reference: [Astro on Cloudflare Workers](https://developers.cloudflare.com/workers/framework-guides/web-apps/astro/).

## 8. Immediate next steps

1. Export and verify the live D1 data; confirm the API's current participant/article/event counts.
2. Inventory every current route and the interactive behavior of each page.
3. Document the full runtime D1 schema, indexes, cache keys and API request/response contracts.
4. Create the Astro/TypeScript workspace on `v2/rebuild`, with CI checks but no production deployment.
5. Port one vertical slice first: contestant directory + one static profile + API read path + SEO assertions. Use it to validate the architecture before migrating the rest.
6. Rebuild the remaining features in small, reviewable slices and run parity tests continuously.
7. Switch production only after data reconciliation, URL checks, security checks, and user acceptance.

## 9. Safety rules for the rebuild

- Never modify `main` as part of v2 development.
- Never run destructive D1 migrations against production during the rebuild.
- Never rotate/delete current Worker secrets or change Cloudflare DNS/domain bindings as part of setup.
- Preserve existing public URLs; add redirects only when necessary and verify them.
- Keep backups of D1 and R2 metadata before any production data operation.
- Deploy only to an isolated preview environment until explicitly approved.
