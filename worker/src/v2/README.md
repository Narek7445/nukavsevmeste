# Worker API v2

This is an isolated v2 API implementation. It is not wired into the production Worker.

## Safety

- The production entry point `worker/src/index.js` is unchanged.
- The production `wrangler.toml` is unchanged.
- Existing static HTML pages are unchanged.
- The test configuration `wrangler.v2-test.toml` binds only to D1 database `nukavsevmeste-v2-test`.
- Do not deploy this Worker as a production replacement until the API and frontend migration are fully tested.

## Entry point

`worker/src/v2/index.js`

## Public GET endpoints

- `/api/v2/health`
- `/api/v2/seasons`
- `/api/v2/episodes?seasonId=<id>`
- `/api/v2/contestants`
- `/api/v2/contestants/<id>`
- `/api/v2/performances?seasonId=<id>&episodeId=<id>&contestantId=<id>&score=<0-100>&onlyHundred=1`
- `/api/v2/performances/<id>/photos`
- `/api/v2/experts`
- `/api/v2/winners`
- `/api/v2/events`
- `/api/v2/articles`
- `/api/v2/articles/<slug>`
- `/api/v2/polls?scope=site`
- `/api/v2/polls?scope=article&articleSlug=<slug>`
- `/api/v2/polls/<id>/results`
- `/api/v2/versions`
- `/api/v2/site-status`

Only public, read-only GET routes are implemented in this first layer. Admin routes and write operations are deliberately not exposed yet.

## Known next work

1. Run syntax checks and integration tests against the isolated test D1.
2. Add validated vote/feedback write endpoints.
3. Port admin/auth/media workflows to normalized tables.
4. Adapt frontend API calls without modifying existing static contestant HTML until the agreed later stage.
5. Add dynamic SEO HTML generation only after the v2 architecture is verified.
