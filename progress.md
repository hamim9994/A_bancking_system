# Project Progress & Current Status

Last updated: **2026-12-19**

## 1. Project summary

This repository contains an idempotent payment system with:

- **Backend:** Node.js, Express, TypeScript, Prisma, PostgreSQL, Vitest.
- **Frontend:** React, Vite, Firebase Web SDK.
- **Authentication:** Firebase email/password ID tokens verified by `firebase-admin`.
- **Payment architecture:** atomic idempotency-key claim, transactional outbox, asynchronous gateway worker, reconciler, and retention cleanup.
- **Order workflow:** authenticated users can dynamically create their own orders and pay them.

The application is currently working locally:

- Frontend: `http://localhost:5173`
- Backend API: `http://localhost:3000`
- Health check: `GET http://localhost:3000/health`

The payment provider is currently a **mock gateway**, not a real card/bank provider.

## 2. Main user workflow

### Create an order

1. User signs in with Firebase email/password.
2. Frontend obtains a Firebase ID token.
3. Frontend sends `POST /api/orders` with amount, currency, and optional description.
4. Backend verifies the token, resolves the local user, and inserts a `PENDING` order owned by that user.
5. Backend returns the generated `order_id`; the frontend fills it into the payment form automatically.

### Pay an order

1. Frontend sends `POST /api/payment` with:
   - `Authorization: Bearer <firebase-id-token>`
   - `Idempotency-Key: <internally generated key>`
   - `order_id`, `payment_method`, `amount_minor`, `currency`
2. Backend validates the token and strict request body.
3. Backend checks the idempotency scope `(user_id, endpoint, key)`.
4. If the key is new, one database transaction:
   - claims the key with `INSERT ... ON CONFLICT DO NOTHING`;
   - locks and revalidates the order;
   - creates the `PENDING` payment;
   - creates the outbox row with deterministic `provider_key = sha256(payment.public_id)`;
   - links the key and payment.
5. First accepted response is `201 PENDING`.
6. The outbox worker calls the payment gateway outside any DB transaction.
7. Finalization is atomic:
   - payment becomes `SUCCEEDED` or `FAILED`;
   - outbox becomes `CONFIRMED` or `FAILED`;
   - key stores the terminal HTTP status/body;
   - on success, order becomes `PAID`.
8. Repeating the same key and payload returns the stored result with `Idempotent-Replayed: true`; it does not create another payment or gateway charge.

## 3. Repository structure

```text
backend/
  prisma/
    schema.prisma
    migrations/
    seed.ts
  src/
    app.ts
    server.ts
    routes/
      orders.ts              # POST /api/orders
      payment.ts             # POST /api/payment
    services/
      idempotency.ts         # atomic claim/replay/conflict logic
      payment.ts             # validation and payment initiation
      outbox.ts              # worker, reconciler, fencing, cleanup
      gateway.ts             # PaymentGateway interface + MockGateway
    workers/
      reconcile.ts           # worker loop entrypoint
    lib/
      auth.ts                # Firebase verification + user provisioning
      validation.ts          # strict body schemas + order checks
      errors.ts              # stable error envelope/codes
      hash.ts                # canonical request hash
      clock.ts               # injectable test clock
      env.ts                 # .env loading
      prisma.ts
      stateMachine.ts
  tests/
    unit/
    integration/
    concurrency/
    fault/
    helpers/
frontend/
  src/
    App.tsx                  # auth + create order + payment UI
    lib/
      firebase.ts            # public Firebase web config
      paymentApi.ts          # order/payment API client
      paymentApi.test.ts
docs/
  api.md
  schema.md
.github/workflows/ci.yml
plan.md
progress.md
README.md
```

## 4. API endpoints

| Method | Path | Auth | Purpose |
|---|---|---|---|
| GET | `/health` | None | Returns `200 {"ok":true}` |
| POST | `/api/orders` | Firebase ID token | Creates a `PENDING` order owned by the authenticated user |
| POST | `/api/payment` | Firebase ID token + `Idempotency-Key` | Starts or replays an idempotent payment |

### `POST /api/orders` body

```json
{
  "amount_minor": 150000,
  "currency": "USD",
  "description": "Optional description"
}
```

Successful response is `201` with `order_id`, amount, currency, description, and `status: "PENDING"`.

### `POST /api/payment` body

```json
{
  "order_id": 2,
  "payment_method": "card",
  "amount_minor": 150000,
  "currency": "USD"
}
```

Important response codes:

- `201 PENDING`: new payment accepted.
- `201 SUCCEEDED` with `Idempotent-Replayed: true`: replay of a completed successful payment.
- `409 PAYMENT_IN_PROGRESS`: matching payment is still active.
- `409 RECONCILIATION_PENDING`: provider outcome is uncertain; includes `Retry-After: 5`.
- `422 IDEMPOTENCY_KEY_REUSED`: same key was used with a different payload.
- `422 ORDER_NOT_PAYABLE`: order is already `PAID` or otherwise not payable.
- `404 ORDER_NOT_FOUND`: supplied order ID does not exist.
- `404 ORDER_FORBIDDEN`: order exists but belongs to another user; details are intentionally hidden.
- `502 PROVIDER_FAILURE`: definite provider failure, stored and replayed for that key.
- `401 UNAUTHORIZED`: missing/invalid Firebase token or invalid identity linking.
- `400 INVALID_BODY`: malformed JSON or schema mismatch.
- `413 INVALID_BODY`: JSON body exceeds 100 KB.

Full API documentation is in `docs/api.md`; schema details are in `docs/schema.md`.

## 5. Database and invariants

Tables:

- `"User"`: local user identity, normalized email, optional Firebase UID.
- `orders`: user-owned orders with integer minor-unit amount, currency, description, and status.
- `payments`: payment attempts with public IDs and provider transaction IDs.
- `idempotency_keys`: scoped key, request hash, stored response, lease, attempts, and retention.
- `payment_outbox`: provider payload, deterministic provider key, status, attempts/fencing token, lease, and backoff.

Implemented guarantees:

- **INV1:** at most one active payment per order, enforced by a partial unique index and order closure after success.
- **INV2:** one key per `(user_id, endpoint, key)` and one payment per key.
- **INV3:** terminal same-key/same-payload requests replay exact stored HTTP status/body.
- **INV4:** same key with a different hash returns `422` without side effects.
- **INV5:** invalid/unauthorized requests create no payment-related rows.
- **INV6:** timeouts never mark a payment `FAILED` and never create a new provider key.
- **INV7:** cleanup never deletes unresolved keys.
- **INV8:** provider key is deterministic and reused for every charge/retry/lookup.
- **INV9:** payment + outbox + key finalization is atomic.
- **INV10:** cross-user access does not reveal order/payment details.

## 6. Work completed

### Backend and data layer

- pnpm workspace with backend/frontend packages and lockfile version 9.
- Prisma models, SQL migrations, constraints, partial unique index, and seed.
- Atomic idempotency-key claim and exact response replay.
- Strict payment/order body validation and safe-integer limits.
- Deterministic provider keys and transactional outbox.
- Outbox worker with lease-based claiming.
- Reconciler for `UNKNOWN` keys and stale `SENT` rows.
- Cleanup sweep for expired terminal keys while retaining unresolved work.
- Dynamic `POST /api/orders` endpoint.

### Concurrency/security hardening

- Successful payments atomically mark orders `PAID`, preventing a second payment with a new key.
- Order ownership/status/amount/currency/method are revalidated under `SELECT ... FOR UPDATE` inside the claim transaction.
- Outbox `attempts` acts as a fencing token for worker and reconciler leases.
- Stale workers cannot clear newer leases; stale reconciler lookups cannot overwrite fresh charges.
- Finalization lock order was reviewed to avoid deadlocks.
- Reconciler deduplicates rows per pass and respects retry backoff.
- After 10 unresolved outbox attempts, charging stops and an alert is logged for manual reconciliation.
- Firebase `user_id` comes only from verified tokens.
- Existing unlinked accounts require `email_verified: true` before email-based linking.
- Email matching is normalized and case-insensitive.
- UID linking is conditional on `firebase_uid IS NULL`; concurrent first-login conflicts return `401`, not `500` or silent overwrites.
- Authentication runs before JSON parsing.
- Service-account filename patterns are excluded through `.gitignore`.

### Frontend

- Firebase email/password sign-in and account creation.
- Verification email is sent during sign-up; user signs in again after verification.
- Dynamic Create Order form.
- Payment form automatically receives the created order's ID/amount/currency.
- Idempotency keys are managed internally rather than shown to the user.
- Repeated clicks with unchanged payment details reuse the key.
- Changing payment details generates a fresh key.
- A definite provider failure automatically uses a fresh key on the next attempt.
- Idempotent replays display a clear notice that no new payment or gateway charge was created.

### Documentation and CI

- `README.md`, `docs/api.md`, and `docs/schema.md` describe the current implementation.
- CI includes frozen installs, lint, typecheck, backend/frontend tests, migrations/seed, backend/worker/frontend startup, readiness polling, and logs.
- This `progress.md` records project state, completed work, issues, and remaining work.

## 7. Tests and verification

Current local results:

| Check | Result |
|---|---|
| Backend tests | **123 passed** across 7 files |
| Frontend tests | **3 passed** |
| Backend/frontend lint | Passed |
| Backend/frontend typecheck | Passed |
| Frontend production build | Passed |
| Prisma generate/migrate/seed | Passed |
| Post-seed sequence insert check | Passed |
| Firebase Admin initialization with service-account file | Passed |
| Backend health check | `200 {"ok":true}` |
| Frontend browser load | Sign-in page rendered successfully |
| Unauthenticated payment/order requests | Correctly return `401` |
| Worker startup | Running with 5-second reconciliation interval |

The backend tests include unit, integration, real-PostgreSQL concurrency, fault injection, reconciler, cleanup, order-creation, and dynamic create-order → pay → replay flows.

## 8. Problems found and fixed

| Problem | Resolution |
|---|---|
| Successful payment left the order payable, allowing another charge with a new key | Finalization now marks the order `PAID` atomically |
| Stale worker timeout could clear a newer worker's lease | Lease fencing through conditional `attempts` updates |
| Stale reconciler lookup could overwrite a fresh charge | Reconciler claims/fencing added |
| Order validation occurred only before the claim transaction | Order is locked and revalidated inside the claim transaction |
| Unverified Firebase email could link an existing account | `email_verified` required for linking existing local accounts |
| Concurrent first-login/email-UID conflicts could return `500` or overwrite UID | Conditional linking and conflict-to-`401` handling |
| Mixed-case/blank/missing emails caused inconsistent identities | Normalized case-insensitive lookup and blank-email rejection |
| Huge integers or oversized bodies could produce `500` | Safe-integer schema limits and `413 INVALID_BODY` handling |
| Seed did not advance BIGSERIAL sequences | Seed now realigns sequences with `setval` |
| Inline multiline Firebase service-account JSON was invalid | Switched to validated `GOOGLE_APPLICATION_CREDENTIALS` file-path configuration |
| Only static seeded order existed | Added dynamic `POST /api/orders` and Create Order UI |
| Idempotency key and New key button confused users | Keys are now hidden and managed automatically |
| Users could not tell a new success from an idempotent replay | Replay header is parsed and a clear replay notice is shown |

## 9. Analysis of the reported "clicked Pay five times" behavior

The reported response was:

```json
{
  "status": "SUCCEEDED",
  "message": "Payment initiated successfully",
  "success": true,
  "payment_id": "PAY-10810"
}
```

Database inspection showed this was **not a duplicate-charge bug**:

- Only two payments existed in total: `PAY-10810` and `PAY-10811`.
- They belonged to two different orders (order IDs 2 and 3).
- Each payment had exactly one idempotency key and one outbox row.
- Both outbox rows were `CONFIRMED` with `attempts = 1`.
- Both orders were `PAID`.
- Repeated clicks reused the relevant key and replayed the stored `SUCCEEDED` result.

Why the body still says `Payment initiated successfully`: the idempotency contract replays the **exact stored HTTP status and body**. The UI now adds a separate notice when `Idempotent-Replayed: true` is present:

> This payment was already processed. Showing the saved response; no new payment or gateway charge was created.

Expected first-click/replay behavior:

1. First accepted request: `201 PENDING`.
2. Worker finalizes the payment asynchronously.
3. Same key + same payload after finalization: `201 SUCCEEDED` with replay notice.
4. Same key while still processing: `409 PAYMENT_IN_PROGRESS`.
5. Different key after success: `422 ORDER_NOT_PAYABLE`, because the order is `PAID`.

## 10. Remaining limitations and known gaps

- **Mock payment provider:** no real money is charged. A real provider adapter is still required for production.
- **Browser E2E is a placeholder:** `frontend test:e2e` does not yet run a real browser workflow.
- **Order creation is not idempotent:** `POST /api/orders` is a direct insert. The UI disables the button during submission, but repeated completed submissions create separate orders. Add order-creation idempotency if required later.
- **No order-history UI yet:** the newly created order is filled into the payment form, but there is no `GET /api/orders` list or account order-history page.
- **No automatic UI polling:** users click Pay again with unchanged details to fetch the stored final result. Automatic polling could be added later.
- **No refunds, provider webhooks, FX, or real admin dashboard:** these were outside the current plan.
- **CI not executed on GitHub-hosted runners here:** CI-parity commands were run locally. Local verification used PostgreSQL 18/Node 26; the workflow targets PostgreSQL 16/Node 22.
- **Repository changes are not committed:** no commit or push was performed.
- **Service-account file location:** the key filename is gitignored, but moving the JSON file outside the repository is still recommended.
- **Existing local accounts need verified Firebase email before linking:** new users are provisioned by Firebase UID; pre-existing rows such as the seeded demo account require `email_verified: true`.

## 11. How to run

From `D:\Hamim\project\A_bancking_system`:

### First-time setup

```powershell
pnpm install
pnpm --filter backend db:generate
pnpm --filter backend db:migrate
pnpm --filter backend db:seed
```

Ensure `backend/.env` contains the local database URL, Firebase project ID, and `GOOGLE_APPLICATION_CREDENTIALS` pointing to the service-account JSON file. Do not commit `.env` or service-account keys.

### Start three processes

Terminal 1:

```powershell
pnpm --filter backend dev
```

Terminal 2:

```powershell
pnpm --filter backend worker:reconcile
```

Terminal 3:

```powershell
pnpm --filter frontend dev
```

Open `http://localhost:5173`.

If `backend/.env` changes, restart the backend and worker. TypeScript source changes hot-reload in dev mode.

## 12. Recommended next steps

1. Add a real payment-provider adapter behind the existing `PaymentGateway` interface.
2. Add browser-based E2E tests for sign-up/sign-in, create order, payment, and replay.
3. Add `GET /api/orders` and an order-history/payment-status page.
4. Optionally add automatic UI polling for payment completion.
5. Decide whether order creation also needs idempotency keys.
6. Move the Firebase service-account JSON outside the repository.
7. Review and commit the current work, then run the GitHub Actions workflow.
8. Add production deployment configuration, logging/metrics, and alerting for reconciliation-cap events.
