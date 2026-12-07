# NukaVseVmeste v3 — Architecture

## Goals

- Preserve existing functionality, visual identity, and public URLs.
- Prioritize engineering quality, SEO, performance, security, scalability, and maintainability.
- Keep production untouched until v3 passes acceptance checks.
- Reuse the existing Cloudflare D1 database and R2 bucket; do not repeat the completed data migration.

## Technology decisions

| Area | Technology | Responsibility |
|---|---|---|
| Frontend | Astro 6 + TypeScript | Semantic HTML, reusable components, SEO-first rendering |
| Interactivity | Native browser APIs; React islands only when justified | Filters, voting, admin interactions, and client-side behavior |
| API | Hono + TypeScript on Cloudflare Workers | Versioned, modular HTTP API |
| Database | Cloudflare D1 + Drizzle ORM | Typed access to the existing SQLite-compatible datastore |
| Files | Cloudflare R2 | Photos, galleries, and article attachments |
| Validation | Zod | Request and data validation at trust boundaries |
| Unit/integration tests | Vitest | Business logic and API behavior |
| Browser tests | Playwright | Critical user journeys and responsive behavior |
| CI/CD | GitHub Actions + Wrangler | Type checks, tests, builds, and controlled deployments |

## Deployment topology

- `https://nukavsevmeste.org`: Astro frontend on Cloudflare Workers.
- `https://api.nukavsevmeste.org`: independent Hono API Worker.
- Existing D1 binding `DB` and R2 binding `IMAGES` are reused.
- The v3 API Worker has a separate Worker name so it cannot overwrite the current API deployment.

## Rendering strategy

Use a hybrid approach: pre-render stable pages where practical and server-render data-dependent routes when static generation would add unnecessary build coupling. Profile, season, episode, performance, article, event, and expert pages must retain their established canonical URLs. Add caching only where invalidation rules are explicit.

## Code organization

- `apps/web`: Astro routes, layouts, components, styles, and SEO helpers.
- `apps/api`: Hono routes, middleware, schemas, services, repositories, and database access.
- `packages/shared` (when shared contracts are needed): shared types and validation contracts.
- Existing SQL migration history remains authoritative during initial integration. Drizzle schema definitions must match the deployed schema; do not recreate or re-import production data.

## Security baseline

- No secrets in source control or browser bundles.
- Validate all writes with Zod and enforce authorization on the server.
- Restrict CORS to production and approved development origins.
- Use Cloudflare Access for the admin surface and server-side authorization for every privileged API operation.
- Keep admin routes out of public navigation and search indexing.

## Quality gates

- TypeScript checks and linting pass.
- Unit and API integration tests pass against a local D1 test database.
- Playwright covers navigation, profiles, filters, voting, admin access, and mobile layouts.
- Preserve canonical URLs, redirects, sitemap, structured data, and noindex rules.
- Verify Core Web Vitals, accessibility, and security headers before production cutover.

## Explicit non-goals

No Kubernetes, Docker-based deployment, PostgreSQL migration, GraphQL, or microservices. Do not replace the existing datastore or production domain during development.
