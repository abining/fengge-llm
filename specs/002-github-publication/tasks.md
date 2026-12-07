# Tasks

## Public reference repository
- [x] T001 Add public-safe ignore rules and sanitize source/docs/assets; establish licensed placeholder persona/assets (spec AC1, AC3).
- [x] T002 Add LICENSE, contribution/security/configuration docs; validate source provenance (AC1, AC3).
- [x] T003 Add GitHub Actions CI for locked install, unit tests, build, dependency audit (AC2, AC7).
- [ ] T004 Scan staged tree and Git history for private data, traces, secrets and prohibited identity material; initialize Git and push public source repo (AC1, AC8).

## Cloudflare implementation
- [ ] T005 Scaffold independent Spec Kit/Wrangler project and CI; pin Worker toolchain (AC4, AC7).
- [ ] T006 Port SPA and minimal health/config/auth routes using supported Worker entry and bindings (AC5).
- [ ] T007 Implement D1 schema and transaction-safe authentication/account/ledger operations; test concurrency/idempotency (AC5, AC6).
- [ ] T008 Implement chat/provider interfaces and private R2 audio access/cleanup (AC5, AC6).
- [ ] T009 Port admin controls and disable unsupported payment/live billing until configured; validate signed webhook if enabled (AC6).
- [ ] T010 Add D1/R2 local integration tests and Worker preview checks (AC7).
- [ ] T011 Create private/new Cloudflare repository, configure GitHub secrets and CI; deploy preview, verify core flow, then enable intended production route (AC8, AC9).

## Review and closeout
- [ ] T012 Independent security/licensing review, repair findings, verify both repos and deployment evidence (AC1–AC9).
