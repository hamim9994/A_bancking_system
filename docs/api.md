# Payment API

## Create an order

`POST /api/orders`

Requires `Authorization: Bearer <Firebase ID token>` and `Content-Type: application/json`. Authentication runs before JSON parsing. The local order owner is taken only from the verified token; no `user_id` is accepted in the body.

```json
{
  "amount_minor": 150000,
  "currency": "USD",
  "description": "Optional order description"
}
```

`amount_minor` must be a positive integer no larger than `Number.MAX_SAFE_INTEGER`; `currency` must be three ASCII letters and is stored uppercase. `description` is optional, trimmed, limited to 255 characters, and stored as null when blank. The body is strict: unknown fields return `400 INVALID_BODY`, and bodies over 100 KB return `413 INVALID_BODY`.

Example:

```sh
curl -i -X POST http://localhost:3000/api/orders \
  -H "Authorization: Bearer ${ID_TOKEN}" \
  -H "Content-Type: application/json" \
  -d '{"amount_minor":150000,"currency":"USD","description":"Order for checkout"}'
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
  "description": "Order for checkout"
}
```

Use the returned `order_id`, amount, and currency in `POST /api/payment`. Only the owning user can pay that order. Order creation is a direct insert (the UI disables the button while submitting); the idempotency/replay guarantees documented below apply to `POST /api/payment`.

## Payment endpoint

`POST /api/payment`

Required headers:

| Header | Requirement |
|---|---|
| `Authorization` | `Bearer <Firebase ID token>` |
| `Idempotency-Key` | Required; 1–255 printable ASCII characters (`0x20`–`0x7e`), and not all whitespace |
| `Content-Type` | `application/json` |

The raw idempotency key is used in the scope, so leading/trailing spaces are permitted (if the value is not blank) and make a different key.

Request body:

```json
{
  "order_id": 101,
  "payment_method": "card",
  "amount_minor": 150000,
  "currency": "USD"
}
```

`order_id` and `amount_minor` must be positive integers no larger than `Number.MAX_SAFE_INTEGER` (`9007199254740991`). Money is expressed as integer minor units, never as a floating-point major-unit amount. `currency` must be three ASCII letters. Supported methods are `card`, `bank`, and `wallet`; method and currency matching is case-insensitive and normalized to lowercase and uppercase respectively. The body is strict: additional fields are rejected. In particular, legacy decimal `amount` is rejected with `400 INVALID_BODY`. JSON bodies are limited to 100 KB; a larger body returns `413 INVALID_BODY`.

Authentication runs before JSON parsing, so a request without a valid bearer token gets `401 UNAUTHORIZED` even if its body is malformed or oversized. With a valid token, malformed JSON returns `400 INVALID_BODY`.

## Firebase authentication

The frontend uses the Firebase web SDK for email/password sign-in and account creation. Its public web configuration in `frontend/src/lib/firebase.ts` targets project `bankingsystem-bda4b`; the Firebase web `apiKey` is public by design. Never put a Firebase service-account private key or other server credential in frontend code.

Enable the Email/Password sign-in provider for this Firebase project. To get an ID token through Firebase Identity Toolkit, substitute an account's credentials and the web API key (or set `FIREBASE_API_KEY` to the public web key):

```sh
curl -sS -X POST \
  "https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${FIREBASE_API_KEY}" \
  -H "Content-Type: application/json" \
  -d '{"email":"user@example.com","password":"your-password","returnSecureToken":true}'
```

The response contains `idToken`. Use that value as the bearer token:

```sh
ID_TOKEN='paste-the-idToken-here'
curl -i -X POST http://localhost:3000/api/payment \
  -H "Authorization: Bearer ${ID_TOKEN}" \
  -H "Idempotency-Key: pay-order-101-try-1" \
  -H "Content-Type: application/json" \
  -d '{"order_id":101,"payment_method":"card","amount_minor":150000,"currency":"USD"}'
```

The backend verifies the token with `firebase-admin`. Configure verification with one of:

- `FIREBASE_AUTH_EMULATOR_HOST` for the local Auth Emulator (no service-account credential needed).
- `FIREBASE_SERVICE_ACCOUNT_JSON` containing the service-account JSON on the backend.
- `GOOGLE_APPLICATION_CREDENTIALS` pointing to a service-account JSON file.
- No explicit credential: verification uses the configured Firebase project ID and Google's public signing certificates.

`FIREBASE_PROJECT_ID` defaults in code to `bankingsystem-bda4b`. After verification, the backend resolves the local `User` as follows:

- A token without a non-blank email is rejected with `401 UNAUTHORIZED`.
- An existing row with the same `firebase_uid` wins and is returned.
- Otherwise the backend looks up the trimmed/lowercased email case-insensitively. An email already linked to a **different** Firebase UID is rejected with `401`.
- Linking an existing local row whose `firebase_uid` is still null requires `email_verified: true` in the Firebase token. The link is a conditional update (`firebase_uid IS NULL`), so concurrent first logins cannot overwrite each other's UID; a losing/conflicting identity gets `401`, not a `500`.
- A brand-new email creates a new local user keyed by the Firebase UID. This provisioning is allowed even before email verification because it creates no link to a pre-existing account.

The frontend sign-up flow sends a Firebase verification email and signs the user out; after clicking the link, signing in again yields a token with `email_verified: true`, which can link the seeded `demo@example.com` account. Identity is derived only from the verified token; it is never accepted from request headers other than `Authorization` or from the body.

## Responses and idempotency

A newly claimed payment returns HTTP `201` immediately, before the asynchronous provider call:

```json
{
  "success": true,
  "message": "Payment initiated successfully",
  "payment_id": "PAY-10001",
  "status": "PENDING"
}
```

The outbox worker later finalizes the payment and stores the terminal response. On success the same transaction also moves the order from `PENDING` to `PAID`. A new `Idempotency-Key` for that order is then rejected with `422 ORDER_NOT_PAYABLE` (no new payment/outbox row and no gateway call), while the original key still replays its stored success. Repeating the same request with the same scoped key and payload replays that stored response, with the original HTTP status and body, and adds `Idempotent-Replayed: true`. A final success replays HTTP `201` with `status: "SUCCEEDED"`. A definite provider failure is stored as HTTP `502`, code `PROVIDER_FAILURE`; its body also includes `payment_id` and `status: "FAILED"`. The failure is replayed for that key. To try again after a definite failure, the client must use a **new** `Idempotency-Key` (the order remains payable after a failure).

Terminal keys are deleted by the cleanup sweep only after `expires_at`. Reuse after a failed key is swept starts a fresh attempt because the order is still `PENDING`; reuse after a succeeded key is swept returns `422 ORDER_NOT_PAYABLE` because the order is `PAID`, so it cannot produce a second charge.

An existing key with a different request hash returns `422 IDEMPOTENCY_KEY_REUSED`. An active claim returns `409 PAYMENT_IN_PROGRESS`; an uncertain provider outcome returns `409 RECONCILIATION_PENDING` with `Retry-After: 5`. For `IN_PROGRESS` and `UNKNOWN` keys, the outcome is not yet replayable as a terminal result.

Idempotency keys are scoped by the unique tuple `(user_id, endpoint, key)`, where the endpoint is `POST /api/payment`. The request hash is lowercase SHA-256 hex of canonical JSON with sorted object keys. It hashes exactly these normalized fields:

```json
{"amount_minor":150000,"currency":"USD","order_id":101,"payment_method":"card"}
```

For that exact example the SHA-256 hash is:

```text
8500bf6d1cac6d9295aee39ca7956c1643c5c11c07145a60d8d435c9513b87e9
```

The hash excludes headers, user ID, and timestamps. User ID is already part of the idempotency-key scope.

## Errors

Every API error has the base envelope `{ "success": false, "code": "...", "message": "..." }`. The stored provider-failure response additionally includes `payment_id` and `status`.

| HTTP | Code | When |
|---:|---|---|
| 401 | `UNAUTHORIZED` | Missing/invalid bearer token, failed Firebase verification, token without a non-blank email, an email linked to a different Firebase UID, or an unverified email trying to link an existing unlinked account |
| 400 | `INVALID_BODY` | Body does not match the strict schema (including integer fields above `Number.MAX_SAFE_INTEGER`), contains unsupported fields (including legacy `amount`), or JSON is malformed |
| 413 | `INVALID_BODY` | JSON body exceeds the 100 KB limit (`Request body too large`) |
| 400 | `IDEMPOTENCY_KEY_REQUIRED` | Missing or invalid idempotency key |
| 404 | `ORDER_NOT_FOUND` | No order exists for the supplied ID |
| 404 | `ORDER_FORBIDDEN` | The order belongs to another user; message is also `Order not found` to avoid revealing its existence |
| 422 | `AMOUNT_MISMATCH` | `amount_minor` does not equal the order amount |
| 422 | `CURRENCY_MISMATCH` | Normalized currency does not equal the order currency |
| 422 | `ORDER_NOT_PAYABLE` | Order status is not `PENDING` (for example, it became `PAID` after a successful payment) |
| 422 | `UNSUPPORTED_PAYMENT_METHOD` | Method is not `card`, `bank`, or `wallet` |
| 422 | `IDEMPOTENCY_KEY_REUSED` | Same user, endpoint, and key used for a different normalized request |
| 409 | `PAYMENT_IN_PROGRESS` | A matching key is still in progress, or another active payment already exists for the order |
| 409 | `RECONCILIATION_PENDING` | Provider result is unknown; response includes `Retry-After: 5` |
| 502 | `PROVIDER_FAILURE` | Stored/replayed result of a definite provider failure |
| 504 | `PROVIDER_TIMEOUT` | Defined in the shared error catalog, but not returned by the asynchronous payment route |
| 500 | `INTERNAL_ERROR` | Unhandled server error |

Although `PROVIDER_TIMEOUT` exists as a `504` error factory, the asynchronous outbox flow records a timeout/transport error as key status `UNKNOWN` and the payment as `PROCESSING`. A subsequent POST returns `409 RECONCILIATION_PENDING` rather than `504`.

## Request examples

The examples below assume `ID_TOKEN` is a valid Firebase token and the order belongs to that account, is `PENDING`, and has amount `150000 USD`.

**First request:**

```sh
curl -i -X POST http://localhost:3000/api/payment \
  -H "Authorization: Bearer ${ID_TOKEN}" \
  -H "Idempotency-Key: order-101-attempt-1" \
  -H "Content-Type: application/json" \
  -d '{"order_id":101,"payment_method":"card","amount_minor":150000,"currency":"USD"}'
```

**Replay:** send the identical request with the same key. Once finalized, the response has the stored final status/body and `Idempotent-Replayed: true`.

```sh
curl -i -X POST http://localhost:3000/api/payment \
  -H "Authorization: Bearer ${ID_TOKEN}" \
  -H "Idempotency-Key: order-101-attempt-1" \
  -H "Content-Type: application/json" \
  -d '{"order_id":101,"payment_method":"card","amount_minor":150000,"currency":"USD"}'
```

**Same key, different payload** (example changes the amount; returns `422 IDEMPOTENCY_KEY_REUSED`):

```sh
curl -i -X POST http://localhost:3000/api/payment \
  -H "Authorization: Bearer ${ID_TOKEN}" \
  -H "Idempotency-Key: order-101-attempt-1" \
  -H "Content-Type: application/json" \
  -d '{"order_id":101,"payment_method":"card","amount_minor":160000,"currency":"USD"}'
```

**Missing key** (returns `400 IDEMPOTENCY_KEY_REQUIRED`):

```sh
curl -i -X POST http://localhost:3000/api/payment \
  -H "Authorization: Bearer ${ID_TOKEN}" \
  -H "Content-Type: application/json" \
  -d '{"order_id":101,"payment_method":"card","amount_minor":150000,"currency":"USD"}'
```

**Bad token** (returns `401 UNAUTHORIZED`):

```sh
curl -i -X POST http://localhost:3000/api/payment \
  -H "Authorization: Bearer not-a-valid-token" \
  -H "Idempotency-Key: bad-token-example" \
  -H "Content-Type: application/json" \
  -d '{"order_id":101,"payment_method":"card","amount_minor":150000,"currency":"USD"}'
```

**Amount mismatch** (returns `422 AMOUNT_MISMATCH`):

```sh
curl -i -X POST http://localhost:3000/api/payment \
  -H "Authorization: Bearer ${ID_TOKEN}" \
  -H "Idempotency-Key: amount-mismatch-example" \
  -H "Content-Type: application/json" \
  -d '{"order_id":101,"payment_method":"card","amount_minor":1,"currency":"USD"}'
```

**Another user's order** (substitute an existing order ID owned by a different user; returns `404 ORDER_FORBIDDEN`):

```sh
curl -i -X POST http://localhost:3000/api/payment \
  -H "Authorization: Bearer ${ID_TOKEN}" \
  -H "Idempotency-Key: other-user-order-example" \
  -H "Content-Type: application/json" \
  -d '{"order_id":202,"payment_method":"card","amount_minor":150000,"currency":"USD"}'
```

**Reconciliation pending:** after a provider timeout/unknown outcome, retry the same request and key. It returns `409 RECONCILIATION_PENDING` and `Retry-After: 5` while the reconciler checks the provider.

```sh
curl -i -X POST http://localhost:3000/api/payment \
  -H "Authorization: Bearer ${ID_TOKEN}" \
  -H "Idempotency-Key: order-101-timeout-attempt" \
  -H "Content-Type: application/json" \
  -d '{"order_id":101,"payment_method":"card","amount_minor":150000,"currency":"USD"}'
```

Run one reconciler process locally (it drains due outbox work, reconciles uncertain/stale work, and sweeps expired keys):

```sh
pnpm --filter backend run worker:reconcile
```

## Processing behavior

1. Firebase authentication verifies the bearer token and resolves the local user **before** JSON body parsing. The route then validates the idempotency key and strict JSON body.
2. The service hashes the normalized body. For an existing key it checks hash/replay/in-progress status first, so terminal outcomes remain replayable even if the order later changes. For a new key it verifies order existence and ownership, `PENDING` status, exact amount/currency, and allowed method.
3. A database transaction atomically claims the `(user_id, endpoint, key)` with `INSERT ... ON CONFLICT DO NOTHING`. The order is then locked with `SELECT ... FOR UPDATE` and re-validated inside the same transaction, so a concurrent `PAID` transition wins and rolls back the key insert. The same transaction creates the `PENDING` payment, links the key, and creates a `PENDING` outbox row. A unique-index conflict on the one-active-payment-per-order index is returned as `409 PAYMENT_IN_PROGRESS`.
4. The first HTTP response is `201 PENDING`; provider I/O is asynchronous. The provider key is `sha256(payment.public_id)` and is reused for every provider call.
5. `processOutboxOnce()` conditionally leases due outbox rows (`PENDING → SENT`, incrementing `attempts`, which is the lease/fencing token), advances the payment to `PROCESSING`, and calls the gateway outside a database transaction. A definite result atomically finalizes payment, outbox, stored key response, and (on success) the order (`PENDING → PAID`). A timeout/transport error leaves the payment `PROCESSING`, the outbox `SENT` for a later retry, and the key `UNKNOWN`; it never marks a payment failed because of a timeout. Every post-gateway write is conditional on the lease token, so a stale worker cannot clear a newer worker's lease.
6. `reconcileOnce()` claims each stale `SENT` row once per pass by incrementing `attempts` again and queries the gateway by the same deterministic provider key. A confirmed provider result is finalized with the same fencing checks; if the provider has no confirmed record, work is reset to `PENDING` with backoff and retried using the same key. It does not create a new provider key. After `MAX_OUTBOX_ATTEMPTS` (10) without a confirmed record it stops re-queuing for charge, keeps the payment/key unresolved, and logs an alert for manual reconciliation. `sweepExpired()` deletes only expired terminal keys whose linked payment is terminal or missing; unresolved keys are retained and their expiry is extended.

The payment states are `PENDING`, `PROCESSING`, `SUCCEEDED`, `FAILED`, and `REFUNDED`; the normal worker path is `PENDING → PROCESSING → SUCCEEDED|FAILED`, and `SUCCEEDED → REFUNDED` is allowed by the transition guard. Key states are `IN_PROGRESS`, `SUCCEEDED`, `FAILED`, and `UNKNOWN`; an unknown key remains pending reconciliation and is not deleted. The outbox states are `PENDING`, `SENT`, `CONFIRMED`, and `FAILED`. A 30-second key/outbox lease and attempt counters support worker recovery; a key's initial retention is 24 hours.

## Local setup

From the repository root, with PostgreSQL available at the `DATABASE_URL` in the example:

```sh
cp backend/.env.example backend/.env
pnpm install
pnpm --filter backend db:generate
pnpm --filter backend db:migrate
pnpm --filter backend db:seed
pnpm --filter backend run dev
```

Set `DATABASE_URL` and a Firebase verification option in `backend/.env` as needed. The seed creates a demo user (`demo@example.com`) and pending order `id=1` (and realigns the `BIGSERIAL` sequences). To pay that order through the UI, sign up/sign in with `demo@example.com`; because this local row pre-exists, its Firebase email must be verified (`email_verified: true`) before it can be linked. The frontend sign-up flow sends the verification email automatically. Alternatively, start with `pnpm --filter backend run start`. The health check is `GET /health`:

```sh
curl -i http://localhost:3000/health
```

It returns `200 {"ok":true}`.
