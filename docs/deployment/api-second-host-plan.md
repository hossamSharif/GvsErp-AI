# Plan: run a second copy of the API on a free host (keep Fly.io live)

Status: **plan only, nothing deployed or changed yet** (2026-11-29).

## Goal

- Keep `gvs-erp-api.fly.dev` running exactly as it is today.
- Run a second, identical API on a free host.
- Be able to move the live web app (Vercel) from Fly to the new host and back,
  with a rollback measured in seconds and no downtime for real users.

## What exists today (from the repo)

| Piece | Where | Notes |
|---|---|---|
| Web | Vercel, `apps/web` | Reads `NEXT_PUBLIC_API_URL` **at build time** |
| API | Fly.io `gvs-erp-api`, `fra`, 256 MB, scale-to-zero | Built from root `Dockerfile`; deployed by hand with `fly deploy` (no CI, no `.github/`) |
| DB / auth / storage | Supabase | Shared by any API copy — the API itself holds no state |

Existing plans found in the repo:

- `DEPLOY.md` — the original Vercel (web) + Fly.io (api) runbook. No second host.
- `specs/001-modular-erp-saas/research.md` — "Deployment target (Vercel, Railway, etc.) not yet decided".
- `docs/genAiAppPlan.md` — "Fly.io or Railway" for the Python AI app only, not the API.

Nothing in the repo plans a second API host or a switch between hosts.

### Facts that shape the plan

1. **The browser calls the API directly.** `apps/web/src/lib/api-client.ts` uses
   `NEXT_PUBLIC_API_URL` as an absolute URL. It is also used by the share-link
   route `apps/web/src/app/s/[token]/route.ts` and the rewrite in
   `apps/web/next.config.mjs`. Because it is `NEXT_PUBLIC_*`, changing it needs
   a **Vercel redeploy**. A runtime switch isn't possible without code changes.
2. **The API holds no state.** Both copies use the same Supabase project.
   Idempotency keys are stored in the DB (`idempotency_keys`), and PDFs/logos are in
   Supabase Storage. So both copies can serve traffic at the same time safely.
3. **CORS takes one origin only.** `apps/api/src/index.ts`:
   `origin: process.env.CORS_ORIGIN`. One value, so it can't allow the production
   URL *and* a preview URL.
4. **The rate limiter is in memory and keyed on `req.ip` with no `trust proxy`.**
   Behind a host's proxy, `req.ip` can be the proxy's address, so all users
   can share one 100 req/min bucket. This is an existing risk on Fly too. It
   matters more on a new host whose proxy setup we haven't checked.
5. **Normal online writes send no `Idempotency-Key`.** Only the offline sync
   replay does (`apps/web/src/lib/offline/sync.ts`). So **automatic client
   failover for writes is unsafe**: a request that timed out on host A but
   committed, retried on host B, would create a duplicate invoice or payment.
6. **The PWA service worker caches JS bundles for 30 days** (`apps/web/src/app/sw.ts`).
   After a switch, installed or open clients can keep the old bundle, which has the
   old API URL baked in, until they reload or the SW updates. **Both APIs must stay
   up for a while after every switch.**
7. `JWT_SECRET` in `DEPLOY.md` is not read anywhere in the code. It is not needed on the new host.
8. Invoice share uploads are up to 8 MB of PDF sent as base64 JSON (~10.7 MB), and
   `express.json({ limit: '10mb' })` is set.

## Host choice

| Host | Free tier (verify on pricing page before signup) | Fit for this API |
|---|---|---|
| **Koyeb (recommended)** | 1 free instance, 512 MB / 0.1 vCPU, **Frankfurt** region, sleeps after **1 h** idle, wake ~1–5 s | Same Dockerfile, same region as Fly, no code restructure. Risk: Koyeb is joining Mistral AI, so the free tier could change |
| Render (backup choice) | 750 instance-hours/month, 512 MB, Frankfurt available, sleeps after **15 min** idle, cold start often 30–60 s | Same Dockerfile. Long cold starts would hurt users the most |
| Google Cloud Run | Generous always-free quota, cold start ~1–3 s | Best technically, but needs a billing account and card |
| Railway | No ongoing free tier (trial credit only) | Not free |
| Vercel (functions) | Hobby plan is free | Not recommended — see below |

### Vercel for the API — analysis

Possible, but the worst fit of the free options:

- **4.5 MB request body limit** on Vercel Functions (`413 FUNCTION_PAYLOAD_TOO_LARGE`).
  Invoice-share PDFs are allowed up to 8 MB (~10.7 MB as base64). Large invoices,
  e.g. with logos or images, would fail on Vercel and work on Fly. You'd need to
  rework uploads to go straight from the browser to Supabase Storage.
- **Serverless model:** the in-memory rate limiter and its `setInterval` cleanup
  become per-instance and mostly useless. `app.listen()` has to become
  `export default app`, and `@erp/*` workspace packages must build inside Vercel's
  function bundler. That's a refactor, not just a new deployment.
- **Region:** functions default to US East. They must be pinned to `fra1` (or
  your Supabase region), or every DB query crosses the Atlantic.
- **Terms:** Vercel Hobby is for personal, non-commercial use. An ERP with real
  paying tenants doesn't fit Hobby, and that already applies to the **web app**
  on Hobby today. Putting the API there too puts both halves on one account at
  the same terms risk, which defeats the point of a second, independent host.
- Upside: no cold-start "sleep", and the same dashboard as the web.

Verdict: skip Vercel for the API. If you pay for Vercel Pro later for the web,
reconsider it then.

## Phases

### Phase 0 — Prep (no production impact)

- [ ] Note the current Fly image/release (`fly releases`), so you know what "old" is.
- [ ] Find Vercel's **production branch** (Settings → Git). Only merges to that
      branch redeploy production web.
- [ ] Find the Supabase project region (Settings → General). Put the new API in the
      same region, or the nearest (Koyeb `fra`).
- [ ] Create a **test tenant/company** for testing. Both APIs write to the
      same real database, so all test data is real data.

### Phase 1 — Small, backward-compatible API changes (branch only)

Each change keeps today's behaviour when its env var is missing, so Fly doesn't change even if it is redeployed later.

1. `CORS_ORIGIN` accepts a comma-separated list
   (`https://app.vercel.app,https://*-preview.vercel.app` → array/regex for `cors`).
2. `TRUST_PROXY` env (e.g. `1`) → `app.set('trust proxy', …)` so `req.ip` is the
   real client IP behind the host's proxy. Leave it unset on Fly at first.
3. `HOST_LABEL` env included in `/health` output (`{"status":"ok","host":"koyeb"}`),
   so you can see which API answered.

Fly redeploys only by hand, so pushing this code doesn't touch the live API.
If the branch is merged into Vercel's production branch, Vercel rebuilds the web
with no change to its output. To avoid even that, add an "Ignored Build Step" for
API-only commits.

### Phase 2 — Deploy the second API (Koyeb)

- New Web Service → GitHub repo → **Dockerfile** builder, root `Dockerfile`.
- Region `fra`, instance **Free**, port `3001`, health check HTTP `GET /health`.
- Env/secrets (same values as Fly; read them from the Supabase dashboard, because `fly secrets` can't show values):
  - `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`
  - `CORS_ORIGIN` = production Vercel URL + preview URL pattern
  - `NODE_ENV=production`, `PORT=3001`, `TRUST_PROXY=1`, `HOST_LABEL=koyeb`
- Turn **auto-deploy off**, or point it at a dedicated `api-koyeb` branch, so the
  new API changes only when you choose.

### Phase 3 — Test without touching production web

1. `curl https://<new-api>/health` → expect `{"status":"ok","host":"koyeb"}`.
2. Vercel → Settings → Environment Variables → `NEXT_PUBLIC_API_URL`
   = `https://<new-api>/api/v1`, scoped to **Preview** (optionally to one branch).
   **Do not edit the Production value.**
3. Push that branch → a preview URL is built against the new API.
4. On the preview URL, using the test tenant: log in, list pages, create/finalize/cancel an
   invoice, payment, logo upload, WhatsApp share link, offline → online sync.
5. Check the host's logs for 5xx, CORS errors and 429s.
6. Measure the cold start: leave it idle > 1 h, then time the first request.

### Phase 4 — Switch production (see the runbook below)

Do it at a low-traffic hour. Keep Fly running.

### Phase 5 — Soak

- Keep **both** APIs up for at least 2 weeks after any switch (stale PWA bundles, open tabs).
- Watch Koyeb usage/limits and errors every day for the first week.
- Optional: a free uptime monitor (e.g. UptimeRobot) on both `/health` endpoints.
  This also shows when a free instance is asleep. Don't ping just to keep it awake;
  that can break free-tier rules.

### Later (optional, not free) — custom domain

A domain (~$10/yr) with Cloudflare DNS gives `api.<yourdomain>` → CNAME to
Fly or Koyeb. A switch is then a DNS change with **no Vercel rebuild**, and old cached
bundles follow too. Both hosts need the custom domain/cert added (`fly certs add`,
Koyeb → Domains). This is the cleanest long-term setup.

---

## Switch runbook

### A. Fly → new host

1. `curl https://<new-api>/health` → 200. Also wake it so the first user doesn't
   take the cold start.
2. Confirm the new API's `CORS_ORIGIN` includes the exact production web origin
   (https, no trailing slash).
3. Vercel → Settings → Environment Variables → `NEXT_PUBLIC_API_URL` (**Production**)
   → `https://<new-api>/api/v1` → Save.
4. Vercel → Deployments → latest production → **Redeploy** (env vars only apply
   to new builds). Wait about 2–3 minutes.
5. Open production in a private window → DevTools → Network: requests now go to the
   new host. `/health` shows `host: koyeb`.
6. Smoke test: log in, dashboard, create a draft invoice, open a share link.
7. **Leave Fly running.** Open tabs and installed PWAs keep using Fly until they
   reload or update.

### B. New host → Fly (rollback)

Fastest (seconds): Vercel → Deployments → the previous production deployment
(built with the Fly URL) → **Instant Rollback / Promote to Production**.

Then make it permanent: set the Production `NEXT_PUBLIC_API_URL` back to
`https://gvs-erp-api.fly.dev/api/v1`. Otherwise the next deploy goes back to the new host.

### Rules

- Never shut down the API you are moving away from right after a switch.
- Never add automatic client-side failover for writes until every write sends an
  `Idempotency-Key` (see fact 5). Duplicate invoices are worse than a short outage.
- Deploy the same git commit to both hosts so behaviour matches. Record
  which commit each host runs.
- Supabase migrations apply to both hosts at once (shared DB). Ship API code that
  needs a new migration to **both** hosts before switching.
