# Idempotent Banking / Payment System

A full-stack payment application built with **React + Firebase Authentication + Express + Prisma + PostgreSQL**. Its main purpose is to let authenticated users create orders and pay them **without duplicate charges**, even when requests are repeated, browsers are refreshed, workers crash, or a payment provider times out.

> **Current provider:** the payment gateway is a deterministic mock behind the `PaymentGateway` interface. No real money is charged. A real provider adapter can be added without changing the idempotency/outbox design.

## Table of contents

1. [What the project does](#what-the-project-does)
2. [Technology stack](#technology-stack)
3. [Architecture diagram](#architecture-diagram)
4. [End-to-end data flow](#end-to-end-data-flow)
5. [Idempotency explained](#idempotency-explained)
6. [Outbox, reconciliation, and cleanup](#outbox-reconciliation-and-cleanup)
7. [API overview](#api-overview)
8. [Database model](#database-model)
9. [Firebase authentication and identity](#firebase-authentication-and-identity)
10. [Project structure](#project-structure)
11. [How to run the project](#how-to-run-the-project)
12. [Using the application](#using-the-application)
13. [Testing and verification](#testing-and-verification)
14. [Troubleshooting](#troubleshooting)
15. [Design decisions and invariants](#design-decisions-and-invariants)
16. [Current limitations](#current-limitations)
17. [Further documentation](#further-documentation)

## What the project does

- Users sign in with **Firebase email/password**.
- Authenticated users create their own orders through `POST /api/orders`.
- Users pay an order through `POST /api/payment`.
- Every payment request carries an **`Idempotency-Key`**.
- Repeating the same key with the same payload returns the stored result instead of charging again.
- A successful payment marks its order **`PAID`**, so another key cannot charge that order again.
- Provider calls happen asynchronously through a **transactional outbox**.
- Timeouts become **`UNKNOWN`**, never an assumed failure; a reconciler checks the provider using the same deterministic provider key.
- Expired terminal idempotency keys are cleaned up safely; unresolved keys are retained.

## Technology stack

| Layer | Technology |
|---|---|
| Frontend | React, Vite, TypeScript, Firebase Web SDK |
| Backend | Node.js, Express, TypeScript |
| Authentication | Firebase email/password + `firebase-admin` ID-token verification |
| Database | PostgreSQL |
| ORM/migrations | Prisma |
| Tests | Vitest, Supertest, real PostgreSQL integration/concurrency tests |
| Package management | pnpm workspace |
| CI | GitHub Actions |

## Architecture diagram

```text
                         ┌──────────────────────────┐
                         │       Firebase Auth       │
                         │   Email / Password users  │
                         └─────────────┬────────────┘
                                       │
                       sign-in / sign-up │ ID token
                                       ▼
┌──────────────────────────────────────────────────────────────────┐
│                         React + Vite UI                          │
│  Sign in → Create order → Pay → Show pending/replay/final result │
└──────────────────────────────┬───────────────────────────────────┘
                               │
             Authorization: Bearer <Firebase ID token>
             Idempotency-Key: <key>              (payment only)
                               ▼
┌──────────────────────────────────────────────────────────────────┐
│                       Express API backend                        │
│                                                                  │
│  1. requireFirebaseAuth                                          │
│       └─ verify token → resolve/link/create local User           │
│  2. Strict JSON/schema validation                                │
│  3. POST /api/orders                                             │
│       └─ INSERT PENDING order owned by verified user             │
│  4. POST /api/payment                                            │
│       └─ validate → hash request → idempotency service           │
└──────────────────────────────┬───────────────────────────────────┘
                               │
                               ▼
┌──────────────────────────────────────────────────────────────────┐
│                 Tx A: Atomic payment claim (PostgreSQL)          │
│                                                                  │
│  INSERT idempotency_keys ... ON CONFLICT DO NOTHING              │
│       │                                                          │
│       ├─ existing key → replay / 409 / 422, no new payment       │
│       │                                                          │
│       └─ new key                                                 │
│            ├─ SELECT order FOR UPDATE + revalidate               │
│            ├─ INSERT payments       (PENDING)                    │
│            ├─ INSERT payment_outbox (PENDING)                    │
│            └─ LINK key ↔ payment                                 │
│                         COMMIT → HTTP 201 PENDING                │
└──────────────────────────────┬───────────────────────────────────┘
                               │
                               ▼
┌──────────────────────────────────────────────────────────────────┐
│               Outbox worker: processOutboxOnce()                 │
│                                                                  │
│  Claim PENDING outbox row (attempts = lease/fencing token)       │
│       → payment PENDING → PROCESSING                             │
│       → gateway.charge(provider_key, payload)  [outside DB tx]   │
│       → atomic finalize                                          │
│                                                                  │
│  Success: payment SUCCEEDED + outbox CONFIRMED                   │
│           key SUCCEEDED + order PAID                             │
│                                                                  │
│  Definite failure: payment FAILED + outbox/key FAILED            │
│                                                                  │
│  Timeout: payment PROCESSING + outbox SENT + key UNKNOWN         │
│           (never assume failure; same provider key retained)     │
└──────────────────────────────┬───────────────────────────────────┘
                               │
                               ▼
┌──────────────────────────────────────────────────────────────────┐
│                Reconciler: reconcileOnce()                       │
│  UNKNOWN keys / stale SENT leases                                │
│       → gateway.getTransaction(provider_key)                     │
│       → confirmed result? finalize atomically                    │
│       → no record? retry later with SAME provider key            │
│       → repeated unresolved attempts? stop + alert               │
│                                                                  │
│  Cleanup: sweepExpired()                                         │
│       → delete expired terminal keys only when safe              │
│       → retain unresolved keys and extend expiry                 │
└──────────────────────────────────────────────────────────────────┘
```

## End-to-end data flow

### A. Sign-in and identity

1. The frontend signs the user in through Firebase.
2. Firebase returns an ID token.
3. The backend verifies that token with `firebase-admin`.
4. `user_id` is derived only from the verified token/local user mapping. The API does **not** accept user identity from `X-User-Id`, request bodies, or custom headers.
5. Existing local accounts are linked by normalized email only when Firebase reports `email_verified: true`. New users are provisioned by Firebase UID.

### B. Create an order

1. The UI sends `POST /api/orders` with `amount_minor`, `currency`, and optional `description`.
2. The backend creates a `PENDING` order owned by the authenticated user.
3. The response contains the generated `order_id`; the UI places it in the payment form.

### C. Start a payment

1. The UI sends `POST /api/payment` with the ID token and an internally managed idempotency key.
2. The backend computes a SHA-256 hash of the normalized request fields.
3. It checks the existing key first, so a completed request can be replayed even if the order later becomes `PAID`.
4. For a new key, the backend validates the order and starts the atomic claim transaction.
5. The first accepted response is **`201 PENDING`**; no provider network call is made while holding the claim transaction open.

### D. Complete a payment

1. The outbox worker claims the due row and advances the payment to `PROCESSING`.
2. It calls the gateway with the deterministic provider key.
3. Success/failure is written atomically to payment, outbox, and key; success also marks the order `PAID`.
4. A later request with the same key and payload returns the stored terminal result with `Idempotent-Replayed: true`.

### E. Repeated UI clicks

The frontend manages keys internally:

- Same order/payment details → same key is reused.
- Changed payment details → a fresh key is generated.
- A definite provider failure → the next attempt automatically uses a fresh key.
- A replay displays a notice that no new payment or gateway charge was created.

## Idempotency explained

An idempotency key is scoped by **`(user_id, endpoint, key)`**. The request hash covers exactly the normalized payment fields:

```json
{"amount_minor":150000,"currency":"USD","order_id":101,"payment_method":"card"}
```

For this exact example, the SHA-256 hash is:

```text
8500bf6d1cac6d9295aee39ca7956c1643c5c11c07145a60d8d435c9513b87e9
```

### Same key versus new key

| Situation | Result |
|---|---|
| Same key + same payload, payment still active | `409 PAYMENT_IN_PROGRESS` |
| Same key + same payload, provider outcome unknown | `409 RECONCILIATION_PENDING` + `Retry-After: 5` |
| Same key + same payload after success | Stored `201 SUCCEEDED` response, replayed without charging again |
| Same key + same payload after definite failure | Stored `502 PROVIDER_FAILURE` response, replayed |
| Same key + different payload | `422 IDEMPOTENCY_KEY_REUSED` |
| New key while another payment for the order is active | `409 PAYMENT_IN_PROGRESS` |
| New key after success | `422 ORDER_NOT_PAYABLE`, because the order is `PAID` |
| New key after definite failure | A new attempt is allowed because the order remains `PENDING`; the provider decides the new outcome |

**Important:** the implementation returns **`502 PROVIDER_FAILURE`**, not `402`. The number `402` appears only as an example in `plan.md`. See [`VIVA_GUIDE.md`](VIVA_GUIDE.md) for a detailed same-key/new-key walkthrough.

## Outbox, reconciliation, and cleanup

### Why an outbox?

A database transaction cannot safely remain open while calling an external payment provider: the provider might charge successfully and then the database commit could fail, or the request could time out after the charge. The outbox makes the database state durable first, then performs provider I/O separately.

### Deterministic provider key

```text
provider_key = sha256(payment.public_id)
```

Every charge, retry, and reconciliation lookup for a payment uses this same key. Provider-side idempotency can therefore recognize a retry as the same operation.

### Leases and fencing

`payment_outbox.attempts` is both an attempt counter and a fencing token. Worker/reconciler claims increment it atomically. Later writes must match the claimed token, preventing stale workers or stale provider lookups from overwriting newer outcomes.

### Timeout semantics

A timeout is not proof that the provider did not charge. Therefore:

- Payment stays `PROCESSING`.
- Key becomes `UNKNOWN`.
- Outbox remains retryable.
- Reconciler calls `getTransaction(provider_key)`.
- A timeout never directly produces `FAILED` or a new provider key.

After 10 unresolved outbox attempts, the reconciler stops re-queuing the row for charging, keeps the payment/key unresolved, and logs an alert for manual reconciliation.

### Cleanup

Terminal keys can be deleted after `expires_at` only when their linked payment is terminal or missing. `IN_PROGRESS`, `UNKNOWN`, or otherwise unresolved keys are retained and their expiry is extended.

## API overview

### `POST /api/orders`

Headers:

```http
Authorization: Bearer <firebase-id-token>
Content-Type: application/json
```

Body:

```json
{
  "amount_minor": 150000,
  "currency": "USD",
  "description": "Optional description"
}
```

Response `201`:

```json
{
  "success": true,
  "message": "Order created successfully",
  "order_id": 2,
  "amount_minor": 150000,
  "currency": "USD",
  "status": "PENDING",
  "description": "Optional description"
}
```

### `POST /api/payment`

Headers:

```http
Authorization: Bearer <firebase-id-token>
Idempotency-Key: <1-255 printable ASCII characters>
Content-Type: application/json
```

Body:

```json
{
  "order_id": 2,
  "payment_method": "card",
  "amount_minor": 150000,
  "currency": "USD"
}
```

First accepted response:

```json
{
  "success": true,
  "message": "Payment initiated successfully",
  "payment_id": "PAY-10001",
  "status": "PENDING"
}
```

### Status/error codes

| HTTP | Code | Meaning |
|---:|---|---|
| 201 | — | New payment `PENDING`, or replayed `SUCCEEDED` with `Idempotent-Replayed: true` |
| 400 | `IDEMPOTENCY_KEY_REQUIRED` | Missing/invalid idempotency key |
| 400 | `INVALID_BODY` | Malformed JSON or strict schema failure |
| 401 | `UNAUTHORIZED` | Missing/invalid token or identity-linking failure |
| 404 | `ORDER_NOT_FOUND` | Supplied order ID does not exist |
| 404 | `ORDER_FORBIDDEN` | Order belongs to another user; details hidden |
| 409 | `PAYMENT_IN_PROGRESS` | Matching key/payment is active |
| 409 | `RECONCILIATION_PENDING` | Provider result unknown; includes `Retry-After: 5` |
| 413 | `INVALID_BODY` | JSON body exceeds 100 KB |
| 422 | `AMOUNT_MISMATCH` | Amount differs from order |
| 422 | `CURRENCY_MISMATCH` | Currency differs from order |
| 422 | `ORDER_NOT_PAYABLE` | Order is not `PENDING` (for example, already `PAID`) |
| 422 | `UNSUPPORTED_PAYMENT_METHOD` | Method is not `card`, `bank`, or `wallet` |
| 422 | `IDEMPOTENCY_KEY_REUSED` | Same key with a different normalized payload |
| 502 | `PROVIDER_FAILURE` | Definite provider failure, stored and replayed |
| 500 | `INTERNAL_ERROR` | Unexpected server error |

`PROVIDER_TIMEOUT` exists as a `504` error factory but is not returned by the asynchronous route; timeouts become `UNKNOWN` and subsequent requests return `409 RECONCILIATION_PENDING`.

## Database model

| Table | Purpose |
|---|---|
| `"User"` | Local user, unique normalized email, optional unique Firebase UID |
| `orders` | User-owned orders with `BIGINT amount_minor`, `CHAR(3)` currency, description, and status |
| `payments` | Payment attempts with public ID, order/user linkage, status, and provider transaction ID |
| `idempotency_keys` | Scoped key, request hash, stored response/status, lease, attempts, and expiry |
| `payment_outbox` | Gateway payload, deterministic provider key, status, attempts/fencing token, lease, and backoff |

Money is always stored as integer minor units (`BIGINT`), never floating-point major units. The partial unique index `payments_one_active_per_order` enforces one active (`PENDING`/`PROCESSING`) payment per order.

## Firebase authentication and identity

`backend/src/lib/auth.ts`:

1. Requires `Authorization: Bearer <token>`.
2. Verifies the token using `firebase-admin/auth`.
3. Rejects tokens without a non-blank email.
4. Resolves users in this order:
   - existing `firebase_uid`;
   - case-insensitive normalized email, linking only an unlinked row with `email_verified: true`;
   - new local user keyed by Firebase UID.
5. Rejects UID/email conflicts and concurrent first-login conflicts with `401`.

Credential options (choose one):

- `GOOGLE_APPLICATION_CREDENTIALS` pointing to a service-account JSON file.
- `FIREBASE_SERVICE_ACCOUNT_JSON` containing valid one-line service-account JSON.
- `FIREBASE_AUTH_EMULATOR_HOST` when running the Firebase Auth Emulator.
- Project ID only for public-certificate ID-token verification.

Never commit `.env` or service-account keys. `backend/.env` and `*firebase-adminsdk*.json` are gitignored.

## Project structure

```text
backend/
  prisma/
    schema.prisma
    migrations/
    seed.ts
  src/
    app.ts, server.ts
    routes/orders.ts, routes/payment.ts
    services/idempotency.ts, payment.ts, outbox.ts, gateway.ts
    workers/reconcile.ts
    lib/auth.ts, validation.ts, errors.ts, hash.ts, clock.ts, env.ts, prisma.ts
  tests/unit, integration, concurrency, fault, helpers
frontend/
  src/App.tsx
  src/lib/firebase.ts, paymentApi.ts, paymentApi.test.ts
docs/api.md, docs/schema.md
.github/workflows/ci.yml
plan.md
progress.md
VIVA_GUIDE.md
```

## How to run the project

### Prerequisites

- Node.js 22+
- pnpm 9.15 (`npm install -g pnpm@9.15.0`, or replace `pnpm` with `npx -y pnpm@9.15.0`)
- PostgreSQL 16+ running locally
- Firebase project with Email/Password sign-in enabled

All commands below run from the repository root:

```powershell
cd D:\Hamim\project\A_bancking_system
```

### 1. Configure environment

```powershell
Copy-Item backend/.env.example backend/.env
```

Edit `backend/.env`:

```ini
DATABASE_URL=postgresql://postgres:postgres@localhost:5432/oms
PORT=3000
FIREBASE_PROJECT_ID=bankingsystem-bda4b
GOOGLE_APPLICATION_CREDENTIALS=D:\path\to\firebase-service-account.json
RECONCILE_INTERVAL_MS=5000
```

Create the database if necessary:

```powershell
& "C:\Program Files\PostgreSQL\18\bin\psql.exe" -U postgres -c "CREATE DATABASE oms;"
```

Adjust the PostgreSQL path and credentials for your machine.

### 2. Install and initialize

```powershell
pnpm install
pnpm --filter backend db:generate
pnpm --filter backend db:migrate
pnpm --filter backend db:seed
```

The seed creates `demo@example.com` and order `1` (`150000 USD` minor units) and realigns the ID sequences.

### 3. Start the backend, worker, and frontend

Open **three separate terminals**.

Terminal 1 — API:

```powershell
cd D:\Hamim\project\A_bancking_system
pnpm --filter backend dev
```

Terminal 2 — outbox/reconciliation worker:

```powershell
cd D:\Hamim\project\A_bancking_system
pnpm --filter backend worker:reconcile
```

Terminal 3 — frontend:

```powershell
cd D:\Hamim\project\A_bancking_system
pnpm --filter frontend dev
```

Open:

- UI: **http://localhost:5173**
- Health check: **http://localhost:3000/health**

TypeScript changes hot-reload in dev mode. **Restart the backend and worker after changing `.env`.**

## Using the application

1. Sign in, or create an account.
2. Sign-up sends a Firebase verification email and signs you out. Verify the email and sign in again—especially for the pre-existing seeded `demo@example.com` account.
3. Use **Create order** with amount, currency, and optional description.
4. The returned order ID and amount are filled into **Make a payment**.
5. Click **Pay**:
   - first accepted response: `201 PENDING`;
   - worker completion: payment/outbox/key finalize and order becomes `PAID`;
   - repeated click with unchanged details: stored result is replayed with an explicit no-duplicate-charge notice.
6. To make another payment, create another order or use another `PENDING` order you own.

## Testing and verification

```powershell
$env:DATABASE_URL='postgresql://postgres:postgres@localhost:5432/oms'

pnpm --filter backend db:generate
pnpm --filter backend db:migrate
pnpm --filter backend test
pnpm --filter frontend test
pnpm lint
pnpm typecheck
pnpm --filter frontend build
pnpm --filter frontend test:e2e
```

Current local results:

- **123 backend tests passing** across 7 files.
- **3 frontend tests passing.**
- Backend/frontend lint and typecheck passing.
- Frontend production build passing.
- Backend health, Firebase initialization, frontend browser load, and worker startup verified.

`frontend test:e2e` is currently a documented placeholder, not a browser automation suite. Backend tests inject a fake Firebase verifier, so they do not need a live Firebase emulator.

## Troubleshooting

| Symptom | Cause / fix |
|---|---|
| `ORDER_NOT_FOUND` | The supplied order ID does not exist. Use the ID returned by Create order; seeded demo order is `1`, not `101`. |
| `ORDER_FORBIDDEN` | The order belongs to another user. Create an order with the account you are using. |
| Payment stays `PENDING` | Ensure `pnpm --filter backend worker:reconcile` is running. |
| Repeated clicks show `SUCCEEDED` | This is an idempotent replay of one completed payment, not repeated charging. The UI shows a replay notice. |
| New key after success fails | Expected: order is `PAID`, so a new key receives `422 ORDER_NOT_PAYABLE`. |
| Same key after failure repeats failure | Expected: definite failures are stored and replayed. The frontend automatically uses a fresh key on the next attempt. |
| `402` mentioned in planning docs | Current implementation uses **`502 PROVIDER_FAILURE`**, not `402`. |
| Firebase JSON parse error | Prefer `GOOGLE_APPLICATION_CREDENTIALS` with a file path; inline JSON must be valid one-line JSON. |
| `.env` changes do not appear | Restart backend and worker; environment changes are not reliable hot-reload inputs. |
| Real browser E2E expected | Not implemented yet; `test:e2e` is a placeholder. |

## Design decisions and invariants

- **Atomic claim, not read-then-insert:** the unique constraint arbitrates concurrent requests.
- **No provider I/O inside DB transactions:** avoids durable-state/provider-charge ambiguity.
- **One active payment per order:** enforced by a partial unique index and order closure after success.
- **Timeout is unknown, not failure:** reconciler checks the provider before any retry.
- **Deterministic provider key:** all retries use `sha256(payment.public_id)`.
- **Lease fencing:** stale workers/reconcilers cannot overwrite newer work.
- **Exact replay:** stored HTTP status/body are returned for terminal keys.
- **Failed-key policy:** failures replay for the same key; retries use a new key while the order remains payable.
- **Safe cleanup:** unresolved keys are never deleted.
- **Cross-user privacy:** another user's order returns the same `Order not found` message with `ORDER_FORBIDDEN`.
- **Verified identity:** user identity comes only from Firebase verification; existing-account email links require verified email.

## Current limitations

- Mock payment provider only.
- No real browser E2E suite yet.
- Order creation is not idempotent; repeated completed submissions create separate orders.
- No order-history/payment-history page or automatic payment-status polling yet.
- No refunds, provider webhooks, FX, or production admin dashboard.
- CI-parity checks were run locally; the GitHub-hosted workflow still needs to be run after committing/pushing.
- Repository changes have not been committed or pushed.

## Further documentation

- [`VIVA_GUIDE.md`](VIVA_GUIDE.md) — senior-developer explanation, same-key/new-key behavior, design tradeoffs, and viva Q&A.
- [`progress.md`](progress.md) — completed work, issues encountered, current status, and next steps.
- [`docs/api.md`](docs/api.md) — detailed API contract and curl examples.
- [`docs/schema.md`](docs/schema.md) — database schema, constraints, leases, and retention.
- [`plan.md`](plan.md) — original revised design plan and invariants.
