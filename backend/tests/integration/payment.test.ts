import request from "supertest";
import { createApp } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { clock } from "../../src/lib/clock";
import { sha256Hex } from "../../src/lib/hash";
import { RETENTION_MS } from "../../src/services/idempotency";
import { processOutboxOnce, reconcileOnce, sweepExpired } from "../../src/services/outbox";
import { setGateway } from "../../src/services/gateway";
import {
  TEST_FIREBASE_UID,
  authHeader,
  authHeaderNoEmail,
  authHeaderUnverified,
} from "../helpers/setup";
import { CountingGateway, ScriptedGateway } from "../helpers/gateways";

const app = createApp();

const PAYMENT = { order_id: 1, payment_method: "card", amount_minor: 150000, currency: "USD" };

async function expectNoRowsCreated() {
  const [payments, outboxes, keys] = await Promise.all([
    prisma.payment.count(),
    prisma.paymentOutbox.count(),
    prisma.idempotencyKey.count(),
  ]);
  expect(payments).toBe(0);
  expect(outboxes).toBe(0);
  expect(keys).toBe(0);
}

describe("POST /api/payment", () => {
  it("first request returns 201 PENDING and links payment, outbox, and key (INV2/INV8)", async () => {
    const res = await request(app)
      .post("/api/payment")
      .set("Authorization", authHeader())
      .set("Idempotency-Key", "k1")
      .send(PAYMENT);

    expect(res.status).toBe(201);
    expect(res.body).toEqual({
      success: true,
      message: "Payment initiated successfully",
      payment_id: expect.stringMatching(/^PAY-\d+$/),
      status: "PENDING",
    });

    const key = await prisma.idempotencyKey.findFirstOrThrow({ where: { key: "k1" } });
    const payment = await prisma.payment.findFirstOrThrow({ where: { publicId: res.body.payment_id } });
    const outbox = await prisma.paymentOutbox.findFirstOrThrow({ where: { paymentId: payment.id } });

    expect(key.status).toBe("IN_PROGRESS");
    expect(key.paymentId).toBe(payment.id);
    expect(payment.idempotencyKeyId).toBe(key.id);
    expect(payment.status).toBe("PENDING");
    expect(payment.amountMinor).toBe(BigInt(150000));
    expect(payment.currency).toBe("USD");
    expect(payment.paymentMethod).toBe("card");
    expect(outbox.status).toBe("PENDING");
    expect(outbox.providerKey).toBe(sha256Hex(payment.publicId));
  });

  it("same key same payload replays exact stored success without extra rows or gateway call (INV3)", async () => {
    const gw = new CountingGateway();
    setGateway(gw);

    const first = await request(app)
      .post("/api/payment")
      .set("Authorization", authHeader())
      .set("Idempotency-Key", "k2")
      .send(PAYMENT);
    expect(first.status).toBe(201);

    await processOutboxOnce();
    expect(gw.chargeCount).toBe(1);

    const paidOrder = await prisma.order.findUniqueOrThrow({ where: { id: BigInt(1) } });
    expect(paidOrder.status).toBe("PAID");

    const storedKey = await prisma.idempotencyKey.findFirstOrThrow({ where: { key: "k2" } });
    expect(storedKey.status).toBe("SUCCEEDED");
    expect(storedKey.responseStatus).toBe(201);

    const replay = await request(app)
      .post("/api/payment")
      .set("Authorization", authHeader())
      .set("Idempotency-Key", "k2")
      .send(PAYMENT);

    expect(replay.status).toBe(201);
    expect(replay.headers["idempotent-replayed"]).toBe("true");
    expect(replay.body).toEqual(storedKey.response);
    expect(replay.body.status).toBe("SUCCEEDED");
    expect(replay.body.payment_id).toBe(first.body.payment_id);
    expect(gw.chargeCount).toBe(1);
    expect(await prisma.payment.count()).toBe(1);
    expect(await prisma.paymentOutbox.count()).toBe(1);
    expect(await prisma.idempotencyKey.count()).toBe(1);
  });

  it("a successful payment marks the order PAID; a new key gets 422 ORDER_NOT_PAYABLE and cannot charge again", async () => {
    const gw = new CountingGateway();
    setGateway(gw);

    const first = await request(app)
      .post("/api/payment")
      .set("Authorization", authHeader())
      .set("Idempotency-Key", "k-order-paid-1")
      .send(PAYMENT);
    expect(first.status).toBe(201);

    await processOutboxOnce();
    expect(gw.chargeCount).toBe(1);
    const order = await prisma.order.findUniqueOrThrow({ where: { id: BigInt(1) } });
    expect(order.status).toBe("PAID");

    const second = await request(app)
      .post("/api/payment")
      .set("Authorization", authHeader())
      .set("Idempotency-Key", "k-order-paid-2")
      .send(PAYMENT);
    expect(second.status).toBe(422);
    expect(second.body.code).toBe("ORDER_NOT_PAYABLE");
    expect(await prisma.payment.count()).toBe(1);
    expect(await prisma.paymentOutbox.count()).toBe(1);
    expect(await prisma.idempotencyKey.count()).toBe(1);
    expect(gw.chargeCount).toBe(1);

    // The original key still replays its stored success.
    const replay = await request(app)
      .post("/api/payment")
      .set("Authorization", authHeader())
      .set("Idempotency-Key", "k-order-paid-1")
      .send(PAYMENT);
    expect(replay.status).toBe(201);
    expect(replay.headers["idempotent-replayed"]).toBe("true");
    expect(replay.body.status).toBe("SUCCEEDED");
    expect(replay.body.payment_id).toBe(first.body.payment_id);
  });

  it("an expired, swept SUCCEEDED key cannot be reused to charge a PAID order again", async () => {
    const t0 = new Date("2026-03-01T10:00:00.000Z");
    clock.setNow(t0);
    const gw = new CountingGateway();
    setGateway(gw);

    const first = await request(app)
      .post("/api/payment")
      .set("Authorization", authHeader())
      .set("Idempotency-Key", "k-swept-paid")
      .send(PAYMENT);
    expect(first.status).toBe(201);
    await processOutboxOnce();
    expect(gw.chargeCount).toBe(1);
    expect((await prisma.order.findUniqueOrThrow({ where: { id: BigInt(1) } })).status).toBe("PAID");

    clock.setNow(new Date(t0.getTime() + RETENTION_MS + 1_000));
    expect(await sweepExpired()).toBe(1);
    expect(await prisma.idempotencyKey.count()).toBe(0);

    const reuse = await request(app)
      .post("/api/payment")
      .set("Authorization", authHeader())
      .set("Idempotency-Key", "k-swept-paid")
      .send(PAYMENT);
    expect(reuse.status).toBe(422);
    expect(reuse.body.code).toBe("ORDER_NOT_PAYABLE");
    expect(gw.chargeCount).toBe(1);
    expect(await prisma.payment.count()).toBe(1);
    expect(await prisma.paymentOutbox.count()).toBe(1);
    expect(await prisma.idempotencyKey.count()).toBe(0);
  });

  it("replays definite gateway failure as 502 PROVIDER_FAILURE and allows retry with a new key", async () => {
    const gw = new ScriptedGateway({
      charge: [
        { status: "FAILED", failureCode: "DECLINED", failureMessage: "Insufficient funds" },
        { status: "SUCCEEDED", providerTransactionId: "TX-RETRY-OK" },
      ],
    });
    setGateway(gw);

    const first = await request(app)
      .post("/api/payment")
      .set("Authorization", authHeader())
      .set("Idempotency-Key", "k-fail")
      .send(PAYMENT);
    expect(first.status).toBe(201);

    await processOutboxOnce();
    expect(gw.chargeCalls).toHaveLength(1);

    const payment = await prisma.payment.findFirstOrThrow({ where: { publicId: first.body.payment_id } });
    const outbox = await prisma.paymentOutbox.findFirstOrThrow({ where: { paymentId: payment.id } });
    const key = await prisma.idempotencyKey.findFirstOrThrow({ where: { key: "k-fail" } });
    expect(payment.status).toBe("FAILED");
    expect(outbox.status).toBe("FAILED");
    expect(key.status).toBe("FAILED");
    expect(key.responseStatus).toBe(502);
    expect(key.response).toMatchObject({
      success: false,
      code: "PROVIDER_FAILURE",
      message: "Insufficient funds",
      payment_id: first.body.payment_id,
      status: "FAILED",
    });

    const replay = await request(app)
      .post("/api/payment")
      .set("Authorization", authHeader())
      .set("Idempotency-Key", "k-fail")
      .send(PAYMENT);
    expect(replay.status).toBe(502);
    expect(replay.headers["idempotent-replayed"]).toBe("true");
    expect(replay.body).toEqual(key.response);
    expect(gw.chargeCalls).toHaveLength(1);

    // New key on the same order succeeds because the failed payment is not active.
    const retry = await request(app)
      .post("/api/payment")
      .set("Authorization", authHeader())
      .set("Idempotency-Key", "k-retry")
      .send(PAYMENT);
    expect(retry.status).toBe(201);
    expect(retry.body.payment_id).not.toBe(first.body.payment_id);

    await processOutboxOnce();
    expect(gw.chargeCalls).toHaveLength(2);
    const retryPayment = await prisma.payment.findFirstOrThrow({ where: { publicId: retry.body.payment_id } });
    expect(retryPayment.status).toBe("SUCCEEDED");
  });

  it("same key different valid payload -> 422 IDEMPOTENCY_KEY_REUSED and no extra rows (INV4)", async () => {
    const first = await request(app)
      .post("/api/payment")
      .set("Authorization", authHeader())
      .set("Idempotency-Key", "k3")
      .send(PAYMENT);
    expect(first.status).toBe(201);

    const res = await request(app)
      .post("/api/payment")
      .set("Authorization", authHeader())
      .set("Idempotency-Key", "k3")
      .send({ ...PAYMENT, payment_method: "bank" });

    expect(res.status).toBe(422);
    expect(res.body.code).toBe("IDEMPOTENCY_KEY_REUSED");
    expect(await prisma.payment.count()).toBe(1);
    expect(await prisma.paymentOutbox.count()).toBe(1);
    expect(await prisma.idempotencyKey.count()).toBe(1);
  });

  it("missing key -> 400 IDEMPOTENCY_KEY_REQUIRED and no rows (INV5)", async () => {
    const res = await request(app).post("/api/payment").set("Authorization", authHeader()).send(PAYMENT);
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("IDEMPOTENCY_KEY_REQUIRED");
    await expectNoRowsCreated();
  });

  it("malformed JSON -> 400 INVALID_BODY and no rows (INV5)", async () => {
    const res = await request(app)
      .post("/api/payment")
      .set("Authorization", authHeader())
      .set("Idempotency-Key", "k-bad-json")
      .set("Content-Type", "application/json")
      .send("{not-valid-json");
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("INVALID_BODY");
    await expectNoRowsCreated();
  });

  it("legacy decimal amount body -> 400 INVALID_BODY and no rows (INV5)", async () => {
    const res = await request(app)
      .post("/api/payment")
      .set("Authorization", authHeader())
      .set("Idempotency-Key", "k-legacy")
      .send({ order_id: 1, payment_method: "card", amount: 1500.0, currency: "USD" });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("INVALID_BODY");
    await expectNoRowsCreated();
  });

  it("integer fields beyond Number.MAX_SAFE_INTEGER -> 400 INVALID_BODY and no rows", async () => {
    const hugeOrder = await request(app)
      .post("/api/payment")
      .set("Authorization", authHeader())
      .set("Idempotency-Key", "k-huge-order")
      .send({ ...PAYMENT, order_id: 1e20 });
    expect(hugeOrder.status).toBe(400);
    expect(hugeOrder.body.code).toBe("INVALID_BODY");

    const hugeAmount = await request(app)
      .post("/api/payment")
      .set("Authorization", authHeader())
      .set("Idempotency-Key", "k-huge-amount")
      .send({ ...PAYMENT, amount_minor: 1e20 });
    expect(hugeAmount.status).toBe(400);
    expect(hugeAmount.body.code).toBe("INVALID_BODY");
    await expectNoRowsCreated();
  });

  it("JSON body over 100 KB -> 413 INVALID_BODY and no rows", async () => {
    const res = await request(app)
      .post("/api/payment")
      .set("Authorization", authHeader())
      .set("Idempotency-Key", "k-too-large")
      .send({ ...PAYMENT, padding: "x".repeat(120_000) });
    expect(res.status).toBe(413);
    expect(res.body).toEqual({
      success: false,
      code: "INVALID_BODY",
      message: "Request body too large",
    });
    await expectNoRowsCreated();
  });

  it("unauthenticated malformed JSON -> 401 UNAUTHORIZED (auth runs before body parsing)", async () => {
    const res = await request(app)
      .post("/api/payment")
      .set("Idempotency-Key", "k-unauth-json")
      .set("Content-Type", "application/json")
      .send("{not-valid-json");
    expect(res.status).toBe(401);
    expect(res.body.code).toBe("UNAUTHORIZED");
    await expectNoRowsCreated();
  });

  it("unauthorized when Authorization header missing -> 401 UNAUTHORIZED (INV5)", async () => {
    const res = await request(app)
      .post("/api/payment")
      .set("Idempotency-Key", "k5")
      .send(PAYMENT);
    expect(res.status).toBe(401);
    expect(res.body.code).toBe("UNAUTHORIZED");
    await expectNoRowsCreated();
  });

  it("invalid Firebase token -> 401 UNAUTHORIZED (INV5)", async () => {
    const res = await request(app)
      .post("/api/payment")
      .set("Authorization", "Bearer not-a-valid-firebase-token")
      .set("Idempotency-Key", "k5b")
      .send(PAYMENT);
    expect(res.status).toBe(401);
    expect(res.body.code).toBe("UNAUTHORIZED");
    await expectNoRowsCreated();
  });

  it("auto-provisions a new user on first Firebase login", async () => {
    const res = await request(app)
      .post("/api/payment")
      .set("Authorization", authHeader("firebase-new-uid", "newuser@example.com"))
      .set("Idempotency-Key", "k-new-user")
      .send(PAYMENT);
    expect(res.status).toBe(404);
    expect(res.body.code).toBe("ORDER_FORBIDDEN");

    const created = await prisma.user.findUnique({ where: { firebaseUid: "firebase-new-uid" } });
    expect(created).not.toBeNull();
    expect(created?.email).toBe("newuser@example.com");
  });

  it("links an existing email account to its Firebase UID on first login", async () => {
    await prisma.user.create({ data: { email: "linkme@example.com" } });

    const res = await request(app)
      .post("/api/payment")
      .set("Authorization", authHeader("firebase-link-uid", "linkme@example.com"))
      .set("Idempotency-Key", "k-link-user")
      .send(PAYMENT);
    expect(res.status).toBe(404);
    expect(res.body.code).toBe("ORDER_FORBIDDEN");

    const linked = await prisma.user.findUnique({ where: { email: "linkme@example.com" } });
    expect(linked?.firebaseUid).toBe("firebase-link-uid");
  });

  it("rejects mismatched firebaseUid for an existing email -> 401 UNAUTHORIZED", async () => {
    const res = await request(app)
      .post("/api/payment")
      .set("Authorization", authHeader("imposter-uid", "demo@example.com"))
      .set("Idempotency-Key", "k-mismatch-uid")
      .send(PAYMENT);
    expect(res.status).toBe(401);
    expect(res.body.code).toBe("UNAUTHORIZED");
    await expectNoRowsCreated();
  });

  it("unverified Firebase email cannot link an existing unlinked account -> 401 UNAUTHORIZED", async () => {
    const existing = await prisma.user.create({ data: { email: "unlinked-target@example.com" } });

    const res = await request(app)
      .post("/api/payment")
      .set("Authorization", authHeaderUnverified("attacker-uid", "unlinked-target@example.com"))
      .set("Idempotency-Key", "k-unverified-link")
      .send(PAYMENT);
    expect(res.status).toBe(401);
    expect(res.body.code).toBe("UNAUTHORIZED");

    const after = await prisma.user.findUniqueOrThrow({ where: { id: existing.id } });
    expect(after.firebaseUid).toBeNull();
    await expectNoRowsCreated();
  });

  it("unverified Firebase email can still provision a brand-new account by UID", async () => {
    const res = await request(app)
      .post("/api/payment")
      .set("Authorization", authHeaderUnverified("fresh-unverified-uid", "fresh-unverified@example.com"))
      .set("Idempotency-Key", "k-unverified-new")
      .send(PAYMENT);
    expect(res.status).toBe(404);
    expect(res.body.code).toBe("ORDER_FORBIDDEN");

    const created = await prisma.user.findUnique({ where: { firebaseUid: "fresh-unverified-uid" } });
    expect(created).not.toBeNull();
    expect(created?.email).toBe("fresh-unverified@example.com");
  });

  it("token without an email claim -> 401 UNAUTHORIZED (even for an already-linked UID)", async () => {
    const noEmailNew = await request(app)
      .post("/api/payment")
      .set("Authorization", authHeaderNoEmail("some-uid-without-email"))
      .set("Idempotency-Key", "k-no-email-1")
      .send(PAYMENT);
    expect(noEmailNew.status).toBe(401);
    expect(noEmailNew.body.code).toBe("UNAUTHORIZED");

    const noEmailLinked = await request(app)
      .post("/api/payment")
      .set("Authorization", authHeaderNoEmail(TEST_FIREBASE_UID))
      .set("Idempotency-Key", "k-no-email-2")
      .send(PAYMENT);
    expect(noEmailLinked.status).toBe(401);
    expect(noEmailLinked.body.code).toBe("UNAUTHORIZED");
    await expectNoRowsCreated();
  });

  it("matches an existing mixed-case stored email case-insensitively and links it", async () => {
    const mixedUser = await prisma.user.create({
      data: { email: "MixedCase@Example.com" },
    });
    const mixedOrder = await prisma.order.create({
      data: {
        userId: mixedUser.id,
        amountMinor: BigInt(150000),
        currency: "USD",
        status: "PENDING",
      },
    });

    const res = await request(app)
      .post("/api/payment")
      .set("Authorization", authHeader("mixed-case-uid", "mixedcase@example.com"))
      .set("Idempotency-Key", "k-mixed-case")
      .send({ ...PAYMENT, order_id: Number(mixedOrder.id) });
    expect(res.status).toBe(201);

    const matches = await prisma.user.findMany({
      where: { email: { equals: "mixedcase@example.com", mode: "insensitive" } },
    });
    expect(matches).toHaveLength(1);
    expect(matches[0].firebaseUid).toBe("mixed-case-uid");
    expect(await prisma.payment.count()).toBe(1);
  });

  it("concurrent first login with the same new email and different UIDs yields one link and one 401, never 500", async () => {
    const results = await Promise.all([
      request(app)
        .post("/api/payment")
        .set("Authorization", authHeader("race-uid-a", "race-login@example.com"))
        .set("Idempotency-Key", "k-race-a")
        .send(PAYMENT),
      request(app)
        .post("/api/payment")
        .set("Authorization", authHeader("race-uid-b", "race-login@example.com"))
        .set("Idempotency-Key", "k-race-b")
        .send(PAYMENT),
    ]);

    expect(results.map((r) => r.status).sort()).toEqual([401, 404]);
    expect(results.some((r) => r.status === 500)).toBe(false);

    const users = await prisma.user.findMany({
      where: { email: { equals: "race-login@example.com", mode: "insensitive" } },
    });
    expect(users).toHaveLength(1);
    expect(["race-uid-a", "race-uid-b"]).toContain(users[0].firebaseUid);
    await expectNoRowsCreated();
  });

  it("order not found -> 404 ORDER_NOT_FOUND and no rows (INV5)", async () => {
    const res = await request(app)
      .post("/api/payment")
      .set("Authorization", authHeader())
      .set("Idempotency-Key", "k-no-order")
      .send({ ...PAYMENT, order_id: 999999 });
    expect(res.status).toBe(404);
    expect(res.body.code).toBe("ORDER_NOT_FOUND");
    await expectNoRowsCreated();
  });

  it("one user cannot pay another user's order -> 404 ORDER_FORBIDDEN with no leaked details (INV5/INV10)", async () => {
    const res = await request(app)
      .post("/api/payment")
      .set("Authorization", authHeader("test-uid-2", "user2@example.com"))
      .set("Idempotency-Key", "k-other-user")
      .send(PAYMENT);
    expect(res.status).toBe(404);
    expect(res.body).toEqual({
      success: false,
      code: "ORDER_FORBIDDEN",
      message: "Order not found",
    });
    expect(JSON.stringify(res.body)).not.toContain("150000");
    expect(JSON.stringify(res.body)).not.toContain("USD");
    expect(JSON.stringify(res.body)).not.toContain("PENDING");
    await expectNoRowsCreated();
  });

  it("amount mismatch -> 422 AMOUNT_MISMATCH and no rows (INV5)", async () => {
    const res = await request(app)
      .post("/api/payment")
      .set("Authorization", authHeader())
      .set("Idempotency-Key", "k4")
      .send({ ...PAYMENT, amount_minor: 999 });
    expect(res.status).toBe(422);
    expect(res.body.code).toBe("AMOUNT_MISMATCH");
    await expectNoRowsCreated();
  });

  it("currency mismatch -> 422 CURRENCY_MISMATCH and no rows (INV5)", async () => {
    const res = await request(app)
      .post("/api/payment")
      .set("Authorization", authHeader())
      .set("Idempotency-Key", "k-currency")
      .send({ ...PAYMENT, currency: "EUR" });
    expect(res.status).toBe(422);
    expect(res.body.code).toBe("CURRENCY_MISMATCH");
    await expectNoRowsCreated();
  });

  it("unsupported payment method -> 422 UNSUPPORTED_PAYMENT_METHOD and no rows (INV5)", async () => {
    const res = await request(app)
      .post("/api/payment")
      .set("Authorization", authHeader())
      .set("Idempotency-Key", "k-method")
      .send({ ...PAYMENT, payment_method: "crypto" });
    expect(res.status).toBe(422);
    expect(res.body.code).toBe("UNSUPPORTED_PAYMENT_METHOD");
    await expectNoRowsCreated();
  });

  it("order not PENDING -> 422 ORDER_NOT_PAYABLE and no rows (INV5)", async () => {
    await prisma.order.update({ where: { id: BigInt(1) }, data: { status: "PAID" } });
    const res = await request(app)
      .post("/api/payment")
      .set("Authorization", authHeader())
      .set("Idempotency-Key", "k-paid")
      .send(PAYMENT);
    expect(res.status).toBe(422);
    expect(res.body.code).toBe("ORDER_NOT_PAYABLE");
    await expectNoRowsCreated();
  });

  it("in-flight duplicate while lease is active -> 409 PAYMENT_IN_PROGRESS", async () => {
    const now = new Date("2026-01-01T00:00:00.000Z");
    clock.setNow(now);

    const first = await request(app)
      .post("/api/payment")
      .set("Authorization", authHeader())
      .set("Idempotency-Key", "k-inflight")
      .send(PAYMENT);
    expect(first.status).toBe(201);

    clock.setNow(new Date(now.getTime() + 5_000));
    const dup = await request(app)
      .post("/api/payment")
      .set("Authorization", authHeader())
      .set("Idempotency-Key", "k-inflight")
      .send(PAYMENT);
    expect(dup.status).toBe(409);
    expect(dup.body.code).toBe("PAYMENT_IN_PROGRESS");

    const key = await prisma.idempotencyKey.findFirstOrThrow({ where: { key: "k-inflight" } });
    expect(key.attemptCount).toBe(0);
    expect(await prisma.payment.count()).toBe(1);
  });

  it("timeout keeps payment PROCESSING, outbox SENT, key UNKNOWN, and returns 409 RECONCILIATION_PENDING with Retry-After: 5", async () => {
    const gw = new ScriptedGateway({
      charge: [new Error("GATEWAY_TIMEOUT")],
      getTransaction: [{ status: "SUCCEEDED", providerTransactionId: "TX-1" }],
    });
    setGateway(gw);

    const r1 = await request(app)
      .post("/api/payment")
      .set("Authorization", authHeader())
      .set("Idempotency-Key", "k6")
      .send(PAYMENT);
    expect(r1.status).toBe(201);

    await processOutboxOnce();

    const payment = await prisma.payment.findFirstOrThrow({ where: { publicId: r1.body.payment_id } });
    const outbox = await prisma.paymentOutbox.findFirstOrThrow({ where: { paymentId: payment.id } });
    const key = await prisma.idempotencyKey.findFirstOrThrow({ where: { key: "k6" } });
    expect(payment.status).toBe("PROCESSING");
    expect(outbox.status).toBe("SENT");
    expect(key.status).toBe("UNKNOWN");

    const dup = await request(app)
      .post("/api/payment")
      .set("Authorization", authHeader())
      .set("Idempotency-Key", "k6")
      .send(PAYMENT);
    expect(dup.status).toBe(409);
    expect(dup.body.code).toBe("RECONCILIATION_PENDING");
    expect(dup.headers["retry-after"]).toBe("5");

    await reconcileOnce();
    const key2 = await prisma.idempotencyKey.findFirstOrThrow({ where: { key: "k6" } });
    expect(key2.status).toBe("SUCCEEDED");
  });

  it("replay works even after order status is changed to PAID", async () => {
    const first = await request(app)
      .post("/api/payment")
      .set("Authorization", authHeader())
      .set("Idempotency-Key", "k-after-paid")
      .send(PAYMENT);
    expect(first.status).toBe(201);

    await processOutboxOnce();
    await prisma.order.update({ where: { id: BigInt(1) }, data: { status: "PAID" } });

    const replay = await request(app)
      .post("/api/payment")
      .set("Authorization", authHeader())
      .set("Idempotency-Key", "k-after-paid")
      .send(PAYMENT);
    expect(replay.status).toBe(201);
    expect(replay.headers["idempotent-replayed"]).toBe("true");
    expect(replay.body.status).toBe("SUCCEEDED");
    expect(replay.body.payment_id).toBe(first.body.payment_id);
  });

  it("expired IN_PROGRESS lease is re-claimed after 31s with attempt_count incremented", async () => {
    const t0 = new Date("2026-01-01T00:00:00.000Z");
    clock.setNow(t0);

    const first = await request(app)
      .post("/api/payment")
      .set("Authorization", authHeader())
      .set("Idempotency-Key", "k-lease")
      .send(PAYMENT);
    expect(first.status).toBe(201);

    const before = await prisma.idempotencyKey.findFirstOrThrow({ where: { key: "k-lease" } });
    expect(before.attemptCount).toBe(0);

    const t1 = new Date(t0.getTime() + 31_000);
    clock.setNow(t1);

    const res = await request(app)
      .post("/api/payment")
      .set("Authorization", authHeader())
      .set("Idempotency-Key", "k-lease")
      .send(PAYMENT);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("PAYMENT_IN_PROGRESS");

    const after = await prisma.idempotencyKey.findFirstOrThrow({ where: { key: "k-lease" } });
    expect(after.attemptCount).toBe(1);
    expect(after.lockedUntil?.getTime()).toBe(t1.getTime() + 30_000);
    expect(await prisma.payment.count()).toBe(1);
    expect(await prisma.paymentOutbox.count()).toBe(1);
  });

  it("one active payment per order rejects second key with 409 PAYMENT_IN_PROGRESS (INV1)", async () => {
    const first = await request(app)
      .post("/api/payment")
      .set("Authorization", authHeader())
      .set("Idempotency-Key", "ka")
      .send(PAYMENT);
    expect(first.status).toBe(201);

    const res = await request(app)
      .post("/api/payment")
      .set("Authorization", authHeader())
      .set("Idempotency-Key", "kb")
      .send(PAYMENT);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("PAYMENT_IN_PROGRESS");
    expect(await prisma.payment.count()).toBe(1);
  });

  it("re-validates the order under a row lock in the claim tx (concurrent PAID transition wins)", async () => {
    let signalLocked!: () => void;
    const locked = new Promise<void>((resolve) => {
      signalLocked = resolve;
    });

    // Hold the order row and flip it to PAID while the request is waiting to
    // re-validate inside its claim transaction.
    const holder = prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM orders WHERE id = ${BigInt(1)} FOR UPDATE`;
        signalLocked();
        await new Promise((resolve) => setTimeout(resolve, 500));
        await tx.order.update({ where: { id: BigInt(1) }, data: { status: "PAID" } });
      },
      { timeout: 10_000 }
    );
    await locked;

    const requestPromise = request(app)
      .post("/api/payment")
      .set("Authorization", authHeader())
      .set("Idempotency-Key", "k-claim-race")
      .send(PAYMENT);
    await holder;
    const res = await requestPromise;

    expect(res.status).toBe(422);
    expect(res.body.code).toBe("ORDER_NOT_PAYABLE");
    await expectNoRowsCreated();
  });
});
