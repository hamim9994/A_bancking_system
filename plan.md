# Revised Implementation Plan: Idempotent Payment Endpoint

## 0. What changed from v1 and why

| v1 weakness | v2 decision |
|---|---|
| Read-then-insert key check (race window) | Atomic claim: `INSERT ... ON CONFLICT DO NOTHING RETURNING *`; the unique constraint is the arbiter |
| `IN_PROGRESS` can be stuck forever after a crash | Add `locked_until` lease + `attempt_count`; stale claims are swept by a reconciler, never deleted |
| Gateway call mixed with DB transaction | **Transactional outbox**: DB commits payment + outbox row; a worker calls the gateway with a deterministic provider key; no open DB tx during network I/O |
| "Timeout = UNKNOWN, retry later" underspecified | Explicit state machine + reconciler that queries provider by deterministic key before any retry |
| Trusts client `amount` | Amount and currency are derived from the order; request `amount` must match exactly, else `422 AMOUNT_MISMATCH` |
| `1500.00` float/JSONB ambiguity | Money stored as `BIGINT` minor units (`amount_minor`) + `currency CHAR(3)`; JSON uses integer minor units |
| Response stored as JSONB only | Store `response_status` (INT) too so replays return the exact original HTTP code |
| `UNIQUE(user_id, endpoint, key)` blocks key expiry reuse? No, but cleanup can delete unresolved | Partial cleanup only for terminal states (`SUCCEEDED`/`FAILED`) past `expires_at`; index and delete guard enforce it |
| No DB-level guard against two active payments per order | Partial unique index on `payments(order_id)` where status in active set |
| Concurrency tests hand-wavy | Deterministic tests: two real connections, barrier-synchronized, plus fault-injection gateway + injectable clock |
| Repo has no app code despite CI | Phase 0 scaffolds the monorepo to match `.github/workflows/ci.yml` |
| Single-agent execution | Workstreams owned by codex / agy / copilot with freebuff as integrator, isolated git worktrees, contract-first merge order |

## 1. Scope, assumptions, non-goals

**In scope**: `POST /api/payment`, `payments` + `idempotency_keys` (+ `payment_outbox`), reconciliation worker, migrations, tests, API docs.

**Assumptions** (from `README.md` + CI):
- pnpm workspace monorepo: `backend/` (Node 22, TypeScript, Fastify or Express, Prisma + PostgreSQL 16, Vitest) and `frontend/` (existing CI expects `pnpm test` + `pnpm test:e2e`).
- Auth is Firebase ID token, trusted `user_id` comes only from verified token (`FIREBASE_AUTH_EMULATOR_HOST=localhost:9099` in CI).
- Payment provider sits behind a `PaymentGateway` interface; a `MockGateway` is the default, a real provider adapter is a plug-in.

**Non-goals**: frontend checkout UI beyond an optional smoke page, multi-currency FX, refunds API, provider webhooks (design leaves a hook), distributed tracing stack.

## 2. Target repo layout (Phase 0)

```
pnpm-workspace.yaml
package.json                      # scripts: lint, typecheck, test
backend/
  prisma/schema.prisma            # models: User, Order, Payment, IdempotencyKey, PaymentOutbox
  prisma/migrations/...
  prisma/seed.ts
  src/
    app.ts                        # composition root
    routes/payment.ts
    services/idempotency.ts       # claim / replay / finalize / sweep
    services/payment.ts           # payment state machine
    services/gateway.ts           # Gateway interface + MockGateway
    services/outbox.ts            # outbox processor + reconciler
    lib/auth.ts, lib/hash.ts, lib/errors.ts, lib/validation.ts, lib/clock.ts
    workers/reconcile.ts          # cron/loop entrypoint
  tests/
    unit/  integration/  concurrency/  helpers/
frontend/                         # minimal placeholder matching CI scripts
docs/api.md  docs/schema.md       # generated/updated by docs workstream
```

## 3. Data model

### 3.1 `orders` (minimal, owned by this feature)
`id BIGSERIAL PK, user_id BIGINT NOT NULL FK, amount_minor BIGINT NOT NULL CHECK (>0), currency CHAR(3) NOT NULL, status VARCHAR(20) NOT NULL`.

### 3.2 `payments`
```sql
CREATE TABLE payments (
  id                       BIGSERIAL PRIMARY KEY,
  public_id                VARCHAR(32) NOT NULL UNIQUE,       -- "PAY-10001"
  order_id                 BIGINT NOT NULL REFERENCES orders(id),
  user_id                  BIGINT NOT NULL,
  amount_minor             BIGINT NOT NULL CHECK (amount_minor > 0),
  currency                 CHAR(3) NOT NULL,
  payment_method           VARCHAR(20) NOT NULL,
  status                   VARCHAR(20) NOT NULL,
  provider_transaction_id  VARCHAR(255),
  idempotency_key_id       BIGINT REFERENCES idempotency_keys(id),
  created_at               TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at               TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT payments_status_chk CHECK (status IN
    ('PENDING','PROCESSING','SUCCEEDED','FAILED','REFUNDED'))
);
CREATE UNIQUE INDEX payments_one_active_per_order
  ON payments(order_id) WHERE status IN ('PENDING','PROCESSING');
CREATE INDEX payments_user_id_idx ON payments(user_id);
```
Note: `idempotency_key_id` FK is added after both tables exist (or omit FK to avoid circular dependency; keep as plain column + index).

### 3.3 `idempotency_keys` (v2)
```sql
CREATE TABLE idempotency_keys (
  id                   BIGSERIAL PRIMARY KEY,
  user_id              BIGINT NOT NULL,
  endpoint             VARCHAR(100) NOT NULL,        -- 'POST /api/payment'
  key                  VARCHAR(255) NOT NULL,
  request_hash         CHAR(64) NOT NULL,           -- lowercase hex SHA-256
  status               VARCHAR(20) NOT NULL,        -- IN_PROGRESS | SUCCEEDED | FAILED | UNKNOWN
  payment_id           BIGINT,
  response_status      INT,                         -- original HTTP status for replay
  response             JSONB,                       -- original response body for replay
  attempt_count        INT NOT NULL DEFAULT 0,
  locked_until         TIMESTAMPTZ,                 -- lease while IN_PROGRESS/UNKNOWN
  created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at           TIMESTAMPTZ NOT NULL,        -- created_at + 24h
  CONSTRAINT idempotency_scope_uq UNIQUE (user_id, endpoint, key),
  CONSTRAINT idempotency_status_chk CHECK (status IN
    ('IN_PROGRESS','SUCCEEDED','FAILED','UNKNOWN'))
);
CREATE INDEX idempotency_expiry_idx ON idempotency_keys(expires_at)
  WHERE status IN ('SUCCEEDED','FAILED');
```
Cleanup rule (also enforced by test): `DELETE ... WHERE expires_at < NOW() AND status IN ('SUCCEEDED','FAILED')`. Unresolved rows (`IN_PROGRESS`, `UNKNOWN`, or with non-terminal payment) are never deleted; retention is extended while the linked payment is unresolved.

### 3.4 `payment_outbox`
```sql
CREATE TABLE payment_outbox (
  id              BIGSERIAL PRIMARY KEY,
  payment_id      BIGINT NOT NULL REFERENCES payments(id),
  provider_key    VARCHAR(255) NOT NULL UNIQUE,     -- deterministic: sha256(payment.public_id)
  payload         JSONB NOT NULL,
  status          VARCHAR(20) NOT NULL DEFAULT 'PENDING', -- PENDING|SENT|CONFIRMED|FAILED
  attempts        INT NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  locked_until    TIMESTAMPTZ,
  last_error      TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
```

## 4. API contract

`POST /api/payment`, headers: `Authorization: Bearer <firebase-id-token>`, `Idempotency-Key` (1..255 chars, printable ASCII, required), `Content-Type: application/json`.

Request body: `{ "order_id": 101, "payment_method": "card", "amount_minor": 150000, "currency": "USD" }`
(If a legacy client sends decimal `amount`, reject with `400 INVALID_BODY`; document minor units.)

Success (first request): `201`, body `{ success: true, message, payment_id: "PAY-...", status: "PENDING" }`.
Replay: same body, same HTTP status as originally stored, header `Idempotent-Replayed: true`.
In-flight: `409 { success:false, code:"PAYMENT_IN_PROGRESS" }`.
Hash mismatch: `422 { success:false, code:"IDEMPOTENCY_KEY_REUSED" }`.
Missing key: `400 { success:false, code:"IDEMPOTENCY_KEY_REQUIRED" }`.
Error envelope everywhere: `{ success:false, code, message }` with stable machine codes:
`UNAUTHORIZED`, `INVALID_BODY`, `IDEMPOTENCY_KEY_REQUIRED`, `ORDER_NOT_FOUND`, `ORDER_FORBIDDEN` (404 to avoid enumeration, or 403 for own resource only — choose 404), `AMOUNT_MISMATCH`, `CURRENCY_MISMATCH`, `ORDER_NOT_PAYABLE`, `UNSUPPORTED_PAYMENT_METHOD`, `IDEMPOTENCY_KEY_REUSED`, `PAYMENT_IN_PROGRESS`, `PROVIDER_TIMEOUT`, `PROVIDER_FAILURE`, `RECONCILIATION_PENDING`, `INTERNAL_ERROR`.

Request hash: SHA-256 over canonical JSON of exactly `{order_id, amount_minor, currency, payment_method}` with sorted keys, lowercase method/currency, integer amount; never includes headers, timestamps, user_id (user_id is in the key scope). Documented in `docs/api.md`.

## 5. Core algorithm

### 5.1 Request path (no network I/O inside DB tx)
1. Verify token → `user_id`. Validate headers/body schema. Load order; check ownership, payable status, exact amount/currency, allowed method.
2. Compute `request_hash`.
3. **Tx A (claim)**: `INSERT INTO idempotency_keys (user_id, endpoint, key, request_hash, status, locked_until) VALUES (..., 'IN_PROGRESS', NOW() + interval '30 seconds') ON CONFLICT (user_id, endpoint, key) DO NOTHING RETURNING *`.
   - If inserted: in the same tx create `payments` row `PENDING` + `payment_outbox` row `PENDING` with deterministic `provider_key`; update key with `payment_id`; commit. (Unique partial index failure on `payments_one_active_per_order` rolls back and maps to `409 PAYMENT_IN_PROGRESS` or returns existing active payment's flow per §5.3.)
   - If conflict: select existing row `FOR UPDATE` (short) and branch:
     - `request_hash != stored` → `422`.
     - `status = SUCCEEDED` → replay stored `response_status`/`response` (+ `Idempotent-Replayed: true`).
     - `status = FAILED` → policy: replay stored failure (default) unless caller sends `Idempotency-Key` unchanged and `X-Retry-Failed: true` not supported → simplest v2: replay failure; client must use a NEW key to retry a failed payment. Document this; test #12 asserts that behavior.
     - `status = IN_PROGRESS` and `locked_until > NOW()` → `409 PAYMENT_IN_PROGRESS`.
     - `status = IN_PROGRESS` and lease expired → re-claim lease (`attempt_count+1`), do NOT create a second payment; hand off to outbox/reconciler because payment/outbox row already exists.
     - `status = UNKNOWN` → `409 RECONCILIATION_PENDING` with `Retry-After: 5`.
4. Respond `201` from claim tx (`PENDING`), or run inline processing if configured (default: outbox worker processes asynchronously; tests can invoke `processOutboxOnce()` deterministically).

### 5.2 Outbox worker / provider call
- `SELECT ... FROM payment_outbox WHERE status IN ('PENDING','SENT') AND (locked_until IS NULL OR locked_until < NOW()) AND next_attempt_at <= NOW() FOR UPDATE SKIP LOCKED LIMIT 10`.
- Mark `SENT`, set lease, move payment `PENDING → PROCESSING`, call gateway with `provider_key` AND provider-side idempotency header. Commit status; on success set payment `SUCCEEDED`, store `provider_transaction_id`, finalize idempotency key `SUCCEEDED` with response + status 201 in **one tx**.
- Provider definite failure → payment `FAILED`, outbox `FAILED`, key `FAILED` with response (e.g. 402) in one tx.
- Timeout/transport error → payment stays `PROCESSING`, outbox `SENT` with backoff, key `UNKNOWN`, response 202/409 `RECONCILIATION_PENDING`. **Never** mark FAILED on timeout.

### 5.3 Reconciler (timeout / crash recovery)
- For rows `UNKNOWN` or outbox `SENT` past lease: query gateway `getTransaction(provider_key)`.
- Found terminal → finalize as success/failure atomically.
- Provider says no record → safe to resend with same `provider_key` (provider idempotency) after confirming payment still active.
- Still unknown after N attempts → keep `UNKNOWN`, alert, never re-claim with a new provider key.
- Expired `IN_PROGRESS` lease with no outbox row (crash between inserts is impossible: claim+payment+outbox are one tx) → finalize from payment state.
- Cleanup job also runs in reconciler: terminal rows expired → delete; unresolved → push `expires_at` forward.

### 5.4 State transitions
- Payment: `PENDING→PROCESSING→{SUCCEEDED,FAILED}`, `SUCCEEDED→REFUNDED`. All updates guarded by `WHERE status = expected` and affected-row check.
- Key: `IN_PROGRESS→{SUCCEEDED,FAILED,UNKNOWN}`, `UNKNOWN→{SUCCEEDED,FAILED}`, `UNKNOWN→IN_PROGRESS` only via lease re-claim with same payment.

## 6. Invariants (each maps to a test)
- INV1: At most one `payments` row per `(order_id)` in active states.
- INV2: At most one `idempotency_keys` row per `(user_id, endpoint, key)`; at most one payment per key.
- INV3: Same key + same hash + terminal → identical status/body, no new payment/outbox row, no gateway call.
- INV4: Same key + different hash → 422, no side effects.
- INV5: Invalid/unauthorized/amount-mismatch request creates no key, payment, or outbox row.
- INV6: Gateway timeout never transitions payment to FAILED and never triggers a second provider key.
- INV7: Cleanup never deletes unresolved keys/payments.
- INV8: Provider key is deterministic from `payment.public_id` and reused across all retries.
- INV9: All finalize operations (payment + key + outbox) are atomic per transaction.
- INV10: Cross-user access never reveals payment/order existence.

## 7. Test plan (owner: agy)
- Unit: canonical hash (key order, unicode, integers), validation, state-machine guard table.
- Integration (real Postgres 16 service, migrations applied): all error codes, replay exact status+body+header, same key diff payload, failed-then-new-key, expiry cleanup, ownership isolation, reconciler paths with `MockGateway` scripted outcomes.
- Concurrency (two independent `pg` connections + `pg_advisory_xact_lock`-free barrier): 20 parallel identical requests → exactly 1 payment/outbox, 1 gateway call, all responses consistent; parallel same-key-different-payload → exactly one 201, rest 422; parallel same order different keys → one active payment.
- Fault injection: gateway hangs past lease then reconciler confirms; crash-after-commit simulated by running worker twice; clock injection for expiry.
- CI alignment: tests run via `pnpm test` in `backend/` against `DATABASE_URL` from CI; add `prisma migrate deploy`/seed compatibility.

## 8. Multi-agent execution plan

Agents available on this machine (verified):
- `codex` — `codex exec "<prompt>"` (non-interactive), `codex review` / `codex exec review` for PR-style review, `codex exec resume --last`.
- `agy` — `agy -p "<prompt>" --mode accept-edits --dangerously-skip-permissions --effort high --print-timeout 0` (print mode; `--mode plan` for read-only design checks).
- `copilot` — `copilot -p "<prompt>" --allow-all-tools --allow-all-paths` (non-interactive scripting).
- `freebuff` — interactive only in this CLI (no `-p` flag); used as the **lead/integrator** in this session, with `freebuff --continue` for follow-up turns.

### 8.1 Workstream ownership (avoid file collisions)
| Workstream | Owner | Files (exclusive write scope) | Depends on |
|---|---|---|---|
| W0 Contract + scaffolding | **freebuff** (lead) | root `package.json`, `pnpm-workspace.yaml`, `docs/contract.md` (OpenAPI snippet + schema + error codes + hash spec), `backend/prisma/schema.prisma` + baseline migration, seed, `frontend/` stub | — |
| W1 Data layer + idempotency core | **codex** | `backend/src/services/idempotency.ts`, `payment.ts`, `lib/hash.ts`, `lib/errors.ts`, `lib/clock.ts`, `lib/validation.ts`, migrations for payments/idempotency/outbox after W0 baseline | W0 merged |
| W2 Outbox + gateway + reconciler worker | **agy** | `backend/src/services/gateway.ts`, `outbox.ts`, `workers/reconcile.ts`, `lib/auth.ts` | W1 interfaces (can start after W0 with contract stubs; rebase on W1) |
| W3 API route + wiring + API/schema docs | **copilot** | `backend/src/routes/payment.ts`, `app.ts`, `docs/api.md`, `docs/schema.md` | W1/W2 exports (stub against contract) |
| W4 Test suite + concurrency/fault tests | **agy** (second pass) then **copilot** review | `backend/tests/**`, test helpers | W1+W2 |
| W5 Adversarial review + fixes | **codex** review then **freebuff** fixes | review findings only; fixes land on integration branch by freebuff or file owner | W1-W4 |
| W6 Final verification + CI parity | **freebuff** (lead) | CI workflow tweaks if needed, run lint/typecheck/tests | all |

### 8.2 Isolation & merge protocol
1. W0 merged to `main` first; contracts frozen (any change requires lead approval).
2. Each agent works in its own `git worktree` off `main`:
   - `git worktree add ../wt-codex -b feat/idempotency-core`
   - `git worktree add ../wt-agy -b feat/outbox-reconciler`
   - `git worktree add ../wt-copilot -b feat/payment-api-docs`
3. Run agents non-interactively from their worktree:
   ```bash
   # codex
   (cd ../wt-codex && codex exec --sandbox workspace-write \
     "Read docs/contract.md and implement W1 only. Follow plan.md §3-§6. Do not touch files outside W1 scope. Add no new deps without listing them in the final message.")

   # agy
   (cd ../wt-agy && agy -p "Read docs/contract.md and implement W2 only ..." \
     --mode accept-edits --dangerously-skip-permissions --effort high --print-timeout 0)

   # copilot
   (cd ../wt-copilot && copilot -p "Read docs/contract.md and implement W3 only ..." \
     --allow-all-tools --allow-all-paths)
   ```
4. Lead (freebuff) integrates in order W1 → W2 → W3 → W4: cherry-pick/merge, resolve conflicts, run `pnpm lint && pnpm typecheck` and backend tests after each merge on `main`.
5. Cross-review gate before merge to `main`:
   - `codex exec review` (or `codex review --base main`) on the integrated branch.
   - `copilot -p "Review the diff against plan.md §6 invariants and list concrete bugs with file:line. Do not edit." --allow-all-tools` (read-only prompt).
   - `agy -p "Attempt to break the implementation: run tests, write throwaway probes in /tmp only, report failures." --mode plan` (or `accept-edits` in a scratch worktree).
6. Only freebuff merges to `main`; agents never push or merge.

### 8.3 Execution phases (each ends with a gate)
- **P0 (freebuff)**: scaffold monorepo matching CI; write `docs/contract.md` (OpenAPI path, error codes, hash spec, DDL); commit + push branch. Gate: `pnpm install && pnpm typecheck` passes on empty stubs; `prisma migrate dev` creates tables on local Postgres 16.
- **P1 (codex)**: W1 claim/replay/finalize + unit tests for hash/validation/state machine. Gate: W1 unit tests pass; INV2/INV3/INV4 proven by integration stubs.
- **P2 (agy)**: W2 gateway mock + outbox worker + reconciler. Gate: reconciler tests for timeout/crash/unknown pass via `processOutboxOnce`.
- **P3 (copilot)**: W3 route + auth + docs. Gate: API integration tests pass for every error code.
- **P4 (agy)**: W4 concurrency + fault + expiry tests. Gate: 20-way concurrency test run 5x in CI without flakes; all INV1-INV10 covered.
- **P5 (codex review + copilot review + agy probe)**: adversarial review, then freebuff fixes and rerun affected checks.
- **P6 (freebuff)**: CI parity run (`pnpm lint`, `pnpm typecheck`, backend `pnpm db:generate && pnpm db:migrate && pnpm test`, frontend `pnpm test`), update `docs/`, final report mapping INV→test.

### 8.4 Agent prompt rules (all prompts must include)
- Scope: only listed files; anything else needs lead sign-off.
- Read `plan.md` and `docs/contract.md` first.
- No new runtime dependencies unless justified in final message; reuse existing stack (Prisma, Fastify/Express, Vitest, Zod).
- Run the smallest relevant check before finishing and report exact command + exit status.
- Never commit secrets; never modify CI secrets or deploy.

## 9. Risks & decisions to confirm
- **Async vs sync provider call**: v2 defaults to outbox worker with deterministic `processOutboxOnce()`; first response is `201 PENDING`, final state via retry/reconciliation. If product requires synchronous `SUCCEEDED` on first call, wrap outbox in a bounded inline attempt that still persists before calling the provider.
- **Failed-key retry policy**: v2 replays stored failure; retries need a new key. Confirm if `X-Retry-Failed` semantics are wanted.
- **Payment provider**: mock only in this repo; real adapter choice is open.
- **404 vs 403 for other users' orders**: v2 uses 404.

## 10. Definition of done
- [ ] `POST /api/payment` behaves per §4 with all error codes.
- [ ] `payments`, `idempotency_keys`, `payment_outbox` migrated with constraints/indexes of §3.
- [ ] Outbox + reconciler worker implemented and tested for timeout/crash/unknown.
- [ ] All INV1-INV10 have passing automated tests including real-Postgres concurrency tests.
- [ ] CI workflow green locally (lint, typecheck, backend tests, frontend test stub).
- [ ] `docs/api.md`, `docs/schema.md` accurate and include curl examples.
- [ ] Adversarial reviews from codex/copilot/agy addressed or explicitly deferred in final report.
