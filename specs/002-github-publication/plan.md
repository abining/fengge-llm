# Implementation Plan

## Technical context and research

Current project is React/Vite + Express 5, PostgreSQL/SQLite adapter with dynamically scoped interactive transactions, a process-wide PostgreSQL advisory lock, process-local request cancellation, local filesystem audio, Nodemailer SMTP and Stripe. These mechanisms do not map directly to stateless Workers.

Official Cloudflare materials and local architecture review support: use the official Express Workers adapter (`httpServerHandler`) as a compatibility bridge where feasible; Vite/React assets via Workers Static Assets; D1 for Cloudflare-native relational persistence; R2 for private generated audio. D1 rejects interactive BEGIN/COMMIT/SAVEPOINT and offers atomic `batch()`, so account/balance/ledger reservation and settlement must be redesigned around conditional statements/batches and concurrency tests. Do not use Hyperdrive for this deployment because it still requires PostgreSQL and the current lifetime advisory lock conflicts with the intended Worker lifecycle. Do not default to Durable Objects unless implementation demonstrates a necessary per-user serialization need and documents cost/limits.

Sources reviewed: Cloudflare Workers Express tutorial, Workers Node.js compatibility, Static Assets docs, D1 database/limits/pricing docs, R2 Workers API/pricing docs, Hyperdrive pooling/query caching/pricing docs, and GitHub Actions deployment guidance. Existing reusable artifacts: React/Vite UI, provider interfaces, pricing concepts and API contracts. No new general-purpose framework or database abstraction should be invented.

## Architecture

- Reference repo: existing Node/Docker/PostgreSQL app, sanitized prior to publishing.
- Cloudflare repo: independent Spec Kit project and GitHub history; copy only audited UI/product semantics and rebuild server integration at the Worker boundary.
- Runtime: Cloudflare Workers + Static Assets with official Express adapter if compatibility is validated. Keep Worker entry point thin and adapt dependency injection instead of bundling native SQLite.
- Data: D1 migrations; D1 batch/conditional SQL and durable idempotency keys for billing. Explicitly model generations as persistent leased operations so isolate restarts cannot settle active work.
- Audio: R2 private bucket; persist object key in D1. Handle object-write/database-write split failures with compensating deletes and orphan cleanup.
- Email/payment/model/TTS: provider interfaces; configure public-safe examples only. Use network APIs compatible with Workers. Stripe webhook preserves raw body/signature verification.
- CI/CD: GitHub Actions PR CI; deploy preview on PR when configured; production deploy only from main using `CLOUDFLARE_API_TOKEN` and account ID secrets with least privilege. No deployment to existing VPS.

## Migration constraints

Do not copy `.env`, database, generated audio, browser traces, user/admin data, production configuration, production hostname, private operator docs or unlicensed identity assets. No legacy PostgreSQL import in MVP; new Cloudflare environment starts empty. Keep original production untouched.

## Validation

Run current project unit tests and build after sanitization. In Cloudflare repo run Worker unit tests/miniflare or `wrangler dev` against local D1/R2 bindings, migration tests, concurrency/idempotency tests, and production-compatible Worker build. Audit git history and built assets for forbidden patterns before public push. Verify preview deployment before production route activation.
