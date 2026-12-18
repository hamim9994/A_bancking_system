import request from "supertest";
import { vi } from "vitest";
import { createApp } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { clock } from "../../src/lib/clock";
import { sha256Hex } from "../../src/lib/hash";
import { RETENTION_MS } from "../../src/services/idempotency";
import type { GatewayResult } from "../../src/services/gateway";
import {
  MAX_OUTBOX_ATTEMPTS,
  processOutboxOnce,
  reconcileOnce,
  sweepExpired,
} from "../../src/services/outbox";
import { setGateway } from "../../src/services/gateway";
import { runReconcileTick } from "../../src/workers/reconcile";
import { authHeader } from "../helpers/setup";
import { ScriptedGateway } from "../helpers/gateways";

const app = createApp();

const PAYMENT = { order_id: 1, payment_method: "card", amount_minor: 150000, currency: "USD" };

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitFor(condition: () => boolean, timeoutMs = 5_000): Promise<void> {
  const started = Date.now();
  while (!condition()) {
    if (Date.now() - started > timeoutMs) throw new Error("waitFor timed out");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function initiatePayment(key: string) {
  const res = await request(app)
    .post("/api/payment")
    .set("Authorization", authHeader())
    .set("Idempotency-Key", key)
    .send(PAYMENT);
  expect(res.status).toBe(201);
  const payment = await prisma.payment.findFirstOrThrow({ where: { publicId: res.body.payment_id } });
  const outbox = await prisma.paymentOutbox.findFirstOrThrow({ where: { paymentId: payment.id } });
  const idempKey = await prisma.idempotencyKey.findFirstOrThrow({ where: { key } });
  return { res, payment, outbox, idempKey };
}

describe("fault injection, reconciler, and cleanup", () => {
  it("timeout -> UNKNOWN -> reconcileOnce getTransaction SUCCEEDED finalizes atomically (INV6/INV8/INV9)", async () => {
    const t0 = new Date("2026-02-01T10:00:00.000Z");
    clock.setNow(t0);

    const gw = new ScriptedGateway({
      charge: [new Error("GATEWAY_TIMEOUT")],
      getTransaction: [{ status: "SUCCEEDED", providerTransactionId: "TX-REC-1" }],
    });
    setGateway(gw);

    const { payment, outbox } = await initiatePayment("fault-timeout-ok");
    const expectedProviderKey = sha256Hex(payment.publicId);
    expect(outbox.providerKey).toBe(expectedProviderKey);

    await processOutboxOnce();

    const midPayment = await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } });
    const midOutbox = await prisma.paymentOutbox.findUniqueOrThrow({ where: { id: outbox.id } });
    const midKey = await prisma.idempotencyKey.findFirstOrThrow({ where: { key: "fault-timeout-ok" } });
    expect(midPayment.status).toBe("PROCESSING");
    expect(midOutbox.status).toBe("SENT");
    expect(midKey.status).toBe("UNKNOWN");

    await reconcileOnce();

    const finalPayment = await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } });
    const finalOutbox = await prisma.paymentOutbox.findUniqueOrThrow({ where: { id: outbox.id } });
    const finalKey = await prisma.idempotencyKey.findFirstOrThrow({ where: { key: "fault-timeout-ok" } });

    expect(finalPayment.status).toBe("SUCCEEDED");
    expect(finalPayment.providerTransactionId).toBe("TX-REC-1");
    expect(finalOutbox.status).toBe("CONFIRMED");
    expect(finalKey.status).toBe("SUCCEEDED");
    expect((await prisma.order.findUniqueOrThrow({ where: { id: BigInt(1) } })).status).toBe("PAID");
    expect(finalKey.responseStatus).toBe(201);
    expect(finalKey.response).toMatchObject({
      success: true,
      payment_id: payment.publicId,
      status: "SUCCEEDED",
    });

    expect(await prisma.paymentOutbox.count()).toBe(1);
    expect(gw.chargeCalls).toHaveLength(1);
    expect(gw.getTransactionCalls).toEqual([expectedProviderKey]);
  });

  it("UNKNOWN -> getTransaction FAILED finalizes payment, outbox, and key FAILED with 502", async () => {
    const t0 = new Date("2026-02-01T10:00:00.000Z");
    clock.setNow(t0);

    const gw = new ScriptedGateway({
      charge: [new Error("GATEWAY_TIMEOUT")],
      getTransaction: [{ status: "FAILED", failureCode: "DECLINED", failureMessage: "Card declined" }],
    });
    setGateway(gw);

    const { payment, outbox } = await initiatePayment("fault-timeout-fail");
    await processOutboxOnce();

    await reconcileOnce();

    const finalPayment = await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } });
    const finalOutbox = await prisma.paymentOutbox.findUniqueOrThrow({ where: { id: outbox.id } });
    const finalKey = await prisma.idempotencyKey.findFirstOrThrow({ where: { key: "fault-timeout-fail" } });

    expect(finalPayment.status).toBe("FAILED");
    expect(finalOutbox.status).toBe("FAILED");
    expect(finalKey.status).toBe("FAILED");
    expect(finalKey.responseStatus).toBe(502);
    expect(finalKey.response).toMatchObject({
      success: false,
      code: "PROVIDER_FAILURE",
      message: "Card declined",
      payment_id: payment.publicId,
      status: "FAILED",
    });
  });

  it("getTransaction returns null -> resets outbox to PENDING with +5s backoff; retry uses SAME provider_key", async () => {
    const t0 = new Date("2026-02-01T10:00:00.000Z");
    clock.setNow(t0);

    const gw = new ScriptedGateway({
      charge: [
        new Error("GATEWAY_TIMEOUT"),
        { status: "SUCCEEDED", providerTransactionId: "TX-RETRY-SAME-KEY" },
      ],
      defaultLookup: null,
    });
    setGateway(gw);

    const { payment, outbox } = await initiatePayment("fault-no-record");
    await processOutboxOnce();

    await reconcileOnce();

    const afterReconcileOutbox = await prisma.paymentOutbox.findUniqueOrThrow({ where: { id: outbox.id } });
    const afterReconcileKey = await prisma.idempotencyKey.findFirstOrThrow({ where: { key: "fault-no-record" } });
    expect(afterReconcileOutbox.status).toBe("PENDING");
    expect(afterReconcileOutbox.nextAttemptAt.getTime()).toBe(t0.getTime() + 5_000);
    expect(afterReconcileKey.status).toBe("UNKNOWN");
    // Exactly one provider lookup in the pass (no duplicate lookup in loop 2).
    expect(gw.getTransactionCalls).toEqual([outbox.providerKey]);

    // Before backoff elapses, worker does not pick it up.
    expect(await processOutboxOnce()).toBe(0);
    expect(gw.chargeCalls).toHaveLength(1);
    expect(gw.getTransactionCalls).toHaveLength(1);

    // While waiting out the backoff, the reconciler does not re-query the provider.
    expect(await processOutboxOnce()).toBe(0);
    await reconcileOnce();
    expect(gw.getTransactionCalls).toHaveLength(1);

    // Advance clock 5s -> retries with the exact same provider key and succeeds.
    clock.setNow(new Date(t0.getTime() + 5_000));
    expect(await processOutboxOnce()).toBe(1);

    expect(gw.chargeCalls).toHaveLength(2);
    expect(gw.chargeCalls[0].providerKey).toBe(outbox.providerKey);
    expect(gw.chargeCalls[1].providerKey).toBe(outbox.providerKey);

    const finalPayment = await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } });
    const finalOutbox = await prisma.paymentOutbox.findUniqueOrThrow({ where: { id: outbox.id } });
    const finalKey = await prisma.idempotencyKey.findFirstOrThrow({ where: { key: "fault-no-record" } });
    expect(finalPayment.status).toBe("SUCCEEDED");
    expect(finalPayment.providerTransactionId).toBe("TX-RETRY-SAME-KEY");
    expect(finalOutbox.status).toBe("CONFIRMED");
    expect(finalKey.status).toBe("SUCCEEDED");
  });

  it("crash-after-SENT: reconcileOnce finalizes via getTransaction without calling charge", async () => {
    const t0 = new Date("2026-02-01T10:00:00.000Z");
    clock.setNow(t0);

    const gw = new ScriptedGateway({
      getTransaction: [{ status: "SUCCEEDED", providerTransactionId: "TX-CRASH-RECOVERED" }],
    });
    setGateway(gw);

    const { payment, outbox, idempKey } = await initiatePayment("fault-crash-found");

    // Simulate worker crash right after marking SENT and before finalizing.
    const expired = new Date(t0.getTime() - 1_000);
    await prisma.payment.update({ where: { id: payment.id }, data: { status: "PROCESSING" } });
    await prisma.paymentOutbox.update({
      where: { id: outbox.id },
      data: { status: "SENT", lockedUntil: expired },
    });
    await prisma.idempotencyKey.update({
      where: { id: idempKey.id },
      data: { status: "IN_PROGRESS", lockedUntil: expired },
    });

    await reconcileOnce();

    expect(gw.chargeCalls).toHaveLength(0);
    expect(gw.getTransactionCalls).toEqual([outbox.providerKey]);

    const finalPayment = await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } });
    const finalOutbox = await prisma.paymentOutbox.findUniqueOrThrow({ where: { id: outbox.id } });
    const finalKey = await prisma.idempotencyKey.findUniqueOrThrow({ where: { id: idempKey.id } });
    expect(finalPayment.status).toBe("SUCCEEDED");
    expect(finalPayment.providerTransactionId).toBe("TX-CRASH-RECOVERED");
    expect(finalOutbox.status).toBe("CONFIRMED");
    expect(finalKey.status).toBe("SUCCEEDED");
  });

  it("crash-after-SENT with no provider record resets key IN_PROGRESS -> UNKNOWN and outbox -> PENDING", async () => {
    const t0 = new Date("2026-02-01T10:00:00.000Z");
    clock.setNow(t0);

    const gw = new ScriptedGateway({ defaultLookup: null });
    setGateway(gw);

    const { payment, outbox, idempKey } = await initiatePayment("fault-crash-missing");

    const expired = new Date(t0.getTime() - 1_000);
    await prisma.payment.update({ where: { id: payment.id }, data: { status: "PROCESSING" } });
    await prisma.paymentOutbox.update({
      where: { id: outbox.id },
      data: { status: "SENT", lockedUntil: expired },
    });
    await prisma.idempotencyKey.update({
      where: { id: idempKey.id },
      data: { status: "IN_PROGRESS", lockedUntil: expired },
    });

    await reconcileOnce();

    expect(gw.chargeCalls).toHaveLength(0);
    const updatedOutbox = await prisma.paymentOutbox.findUniqueOrThrow({ where: { id: outbox.id } });
    const updatedKey = await prisma.idempotencyKey.findUniqueOrThrow({ where: { id: idempKey.id } });
    const updatedPayment = await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } });
    expect(updatedPayment.status).toBe("PROCESSING");
    expect(updatedOutbox.status).toBe("PENDING");
    expect(updatedOutbox.nextAttemptAt.getTime()).toBe(t0.getTime() + 5_000);
    expect(updatedKey.status).toBe("UNKNOWN");
  });

  it("reconcileOnce getTransaction throws -> stays UNKNOWN, outbox locked for backoff, never FAILED", async () => {
    const t0 = new Date("2026-02-01T10:00:00.000Z");
    clock.setNow(t0);

    const gw = new ScriptedGateway({
      charge: [new Error("GATEWAY_TIMEOUT")],
      getTransaction: [new Error("LOOKUP_UNAVAILABLE")],
    });
    setGateway(gw);

    const { payment, outbox, idempKey } = await initiatePayment("fault-lookup-throws");
    await processOutboxOnce();

    await reconcileOnce();

    const p = await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } });
    const o = await prisma.paymentOutbox.findUniqueOrThrow({ where: { id: outbox.id } });
    const k = await prisma.idempotencyKey.findUniqueOrThrow({ where: { id: idempKey.id } });
    expect(p.status).toBe("PROCESSING");
    expect(k.status).toBe("UNKNOWN");
    expect(o.status).toBe("SENT");
    expect(o.lockedUntil?.getTime()).toBe(t0.getTime() + 5_000);
    expect(o.lastError).toContain("LOOKUP_UNAVAILABLE");
    expect(gw.getTransactionCalls).toEqual([outbox.providerKey]);
  });

  it("sweepExpired deletes expired terminal keys while preserving payment/outbox and retaining unresolved keys (INV7)", async () => {
    const t0 = new Date("2026-02-01T10:00:00.000Z");
    clock.setNow(t0);
    const past = new Date(t0.getTime() - 60_000);

    const order2 = await prisma.order.create({
      data: { id: BigInt(1002), userId: BigInt(1), amountMinor: BigInt(150000), currency: "USD", status: "PENDING" },
    });
    const order3 = await prisma.order.create({
      data: { id: BigInt(1003), userId: BigInt(1), amountMinor: BigInt(150000), currency: "USD", status: "PENDING" },
    });
    const order4 = await prisma.order.create({
      data: { id: BigInt(1004), userId: BigInt(1), amountMinor: BigInt(150000), currency: "USD", status: "PENDING" },
    });

    // 1. Expired SUCCEEDED key with SUCCEEDED payment -> deleted, payment & outbox kept.
    const succeeded = await initiatePayment("sweep-succeeded");
    await processOutboxOnce();
    await prisma.idempotencyKey.update({ where: { id: succeeded.idempKey.id }, data: { expiresAt: past } });

    // 2. Expired UNKNOWN key -> retained and extended.
    const p2 = await prisma.payment.create({
      data: {
        publicId: "PAY-SWEEP-2",
        orderId: order2.id,
        userId: BigInt(1),
        amountMinor: BigInt(150000),
        currency: "USD",
        paymentMethod: "card",
        status: "PROCESSING",
      },
    });
    const unknownKey = await prisma.idempotencyKey.create({
      data: {
        userId: BigInt(1),
        endpoint: "POST /api/payment",
        key: "sweep-unknown",
        requestHash: sha256Hex("sweep-unknown"),
        status: "UNKNOWN",
        paymentId: p2.id,
        expiresAt: past,
      },
    });

    // 3. Expired IN_PROGRESS key -> retained and extended.
    const p3 = await prisma.payment.create({
      data: {
        publicId: "PAY-SWEEP-3",
        orderId: order3.id,
        userId: BigInt(1),
        amountMinor: BigInt(150000),
        currency: "USD",
        paymentMethod: "card",
        status: "PENDING",
      },
    });
    const inProgressKey = await prisma.idempotencyKey.create({
      data: {
        userId: BigInt(1),
        endpoint: "POST /api/payment",
        key: "sweep-in-progress",
        requestHash: sha256Hex("sweep-in-progress"),
        status: "IN_PROGRESS",
        paymentId: p3.id,
        expiresAt: past,
      },
    });

    // 4. Expired terminal key whose linked payment is still PROCESSING -> retained and extended.
    const p4 = await prisma.payment.create({
      data: {
        publicId: "PAY-SWEEP-4",
        orderId: order4.id,
        userId: BigInt(1),
        amountMinor: BigInt(150000),
        currency: "USD",
        paymentMethod: "card",
        status: "PROCESSING",
      },
    });
    const mismatchedKey = await prisma.idempotencyKey.create({
      data: {
        userId: BigInt(1),
        endpoint: "POST /api/payment",
        key: "sweep-terminal-processing",
        requestHash: sha256Hex("sweep-terminal-processing"),
        status: "SUCCEEDED",
        paymentId: p4.id,
        responseStatus: 201,
        response: { success: true },
        expiresAt: past,
      },
    });

    const deleted = await sweepExpired();
    expect(deleted).toBe(1);

    // Succeeded key deleted; its payment and outbox remain.
    expect(await prisma.idempotencyKey.findUnique({ where: { id: succeeded.idempKey.id } })).toBeNull();
    expect(await prisma.payment.findUnique({ where: { id: succeeded.payment.id } })).not.toBeNull();
    expect(await prisma.paymentOutbox.findUnique({ where: { id: succeeded.outbox.id } })).not.toBeNull();

    // Unresolved keys retained and extended by RETENTION_MS.
    const expectedExtend = t0.getTime() + RETENTION_MS;
    expect((await prisma.idempotencyKey.findUniqueOrThrow({ where: { id: unknownKey.id } })).expiresAt.getTime()).toBe(expectedExtend);
    expect((await prisma.idempotencyKey.findUniqueOrThrow({ where: { id: inProgressKey.id } })).expiresAt.getTime()).toBe(expectedExtend);
    expect((await prisma.idempotencyKey.findUniqueOrThrow({ where: { id: mismatchedKey.id } })).expiresAt.getTime()).toBe(expectedExtend);
  });

  it("runReconcileTick deletes expired failed key once payment is FAILED and allows key reuse for a new 201", async () => {
    const t0 = new Date("2026-02-01T10:00:00.000Z");
    clock.setNow(t0);

    const gw = new ScriptedGateway({
      charge: [{ status: "FAILED", failureCode: "DECLINED", failureMessage: "Declined" }],
    });
    setGateway(gw);

    const { payment, idempKey } = await initiatePayment("reuse-after-expiry");

    // Simulate terminal key expired while payment is still PROCESSING -> must be retained.
    await prisma.payment.update({ where: { id: payment.id }, data: { status: "PROCESSING" } });
    await prisma.idempotencyKey.update({
      where: { id: idempKey.id },
      data: { status: "FAILED", responseStatus: 502, expiresAt: new Date(t0.getTime() - 10_000) },
    });
    // Mark outbox FAILED so processOutboxOnce inside runReconcileTick won't touch it.
    await prisma.paymentOutbox.updateMany({ where: { paymentId: payment.id }, data: { status: "FAILED" } });

    await runReconcileTick();
    expect(await prisma.idempotencyKey.findUnique({ where: { id: idempKey.id } })).not.toBeNull();

    // Now payment becomes FAILED and key expiry passes again -> deleted by runReconcileTick.
    const tLater = new Date(t0.getTime() + RETENTION_MS + 1_000);
    clock.setNow(tLater);
    await prisma.payment.update({ where: { id: payment.id }, data: { status: "FAILED" } });

    await runReconcileTick();
    expect(await prisma.idempotencyKey.findUnique({ where: { id: idempKey.id } })).toBeNull();

    // Same key can now be reused for a fresh 201 PENDING payment.
    const reuse = await request(app)
      .post("/api/payment")
      .set("Authorization", authHeader())
      .set("Idempotency-Key", "reuse-after-expiry")
      .send(PAYMENT);
    expect(reuse.status).toBe(201);
    expect(reuse.body.status).toBe("PENDING");
    expect(reuse.body.payment_id).not.toBe(payment.publicId);
  });

  it("stale worker timeout cannot clear a newer worker's outbox lease (lease fencing)", async () => {
    const t0 = new Date("2026-02-01T10:00:00.000Z");
    clock.setNow(t0);
    const d1 = deferred<GatewayResult>();
    const d2 = deferred<GatewayResult>();
    const gw = new ScriptedGateway({
      charge: [
        () => d1.promise,
        () => d2.promise,
      ],
      defaultLookup: null,
    });
    setGateway(gw);

    const { payment, outbox } = await initiatePayment("fence-stale-timeout");

    // Worker 1 claims the row (token=1) and hangs inside the gateway call.
    const w1 = processOutboxOnce();
    await waitFor(() => gw.chargeCalls.length === 1);

    // Lease expires; reconciler claims stale SENT (token=1 -> 2), sees no
    // provider record, resets outbox to PENDING (+5s backoff), key UNKNOWN.
    clock.setNow(new Date(t0.getTime() + 31_000));
    await reconcileOnce();
    const afterReconcile = await prisma.paymentOutbox.findUniqueOrThrow({ where: { id: outbox.id } });
    expect(afterReconcile.status).toBe("PENDING");
    expect(afterReconcile.attempts).toBe(2);

    // After backoff, worker 2 claims the row (token=2 -> 3) with a fresh lease.
    const t2 = new Date(t0.getTime() + 37_000);
    clock.setNow(t2);
    const w2 = processOutboxOnce();
    await waitFor(() => gw.chargeCalls.length === 2);
    const leased = await prisma.paymentOutbox.findUniqueOrThrow({ where: { id: outbox.id } });
    expect(leased.status).toBe("SENT");
    expect(leased.attempts).toBe(3);
    expect(leased.lockedUntil?.getTime()).toBe(t2.getTime() + 30_000);

    // Stale worker 1 now times out: its fenced update (token=1) is ignored.
    d1.reject(new Error("GATEWAY_TIMEOUT"));
    await w1;
    const afterStale = await prisma.paymentOutbox.findUniqueOrThrow({ where: { id: outbox.id } });
    expect(afterStale.status).toBe("SENT");
    expect(afterStale.attempts).toBe(3);
    expect(afterStale.lockedUntil?.getTime()).toBe(t2.getTime() + 30_000);
    expect(afterStale.lastError).not.toBe("GATEWAY_TIMEOUT");
    const keyAfterStale = await prisma.idempotencyKey.findFirstOrThrow({ where: { paymentId: payment.id } });
    expect(keyAfterStale.status).toBe("UNKNOWN");

    // Neither the reconciler nor the PENDING-only worker touches worker 2's live lease.
    const lookupsBefore = gw.getTransactionCalls.length;
    await reconcileOnce();
    expect(gw.getTransactionCalls).toHaveLength(lookupsBefore);
    expect(await processOutboxOnce()).toBe(0);

    // Worker 2 finalizes successfully with the same provider key.
    d2.resolve({ status: "SUCCEEDED", providerTransactionId: "TX-W2" });
    await w2;

    const finalPayment = await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } });
    const finalOutbox = await prisma.paymentOutbox.findUniqueOrThrow({ where: { id: outbox.id } });
    const finalKey = await prisma.idempotencyKey.findFirstOrThrow({ where: { paymentId: payment.id } });
    expect(finalPayment.status).toBe("SUCCEEDED");
    expect(finalPayment.providerTransactionId).toBe("TX-W2");
    expect(finalOutbox.status).toBe("CONFIRMED");
    expect(finalKey.status).toBe("SUCCEEDED");
    expect((await prisma.order.findUniqueOrThrow({ where: { id: BigInt(1) } })).status).toBe("PAID");
    expect(gw.chargeCalls.map((c) => c.providerKey)).toEqual([outbox.providerKey, outbox.providerKey]);
  });

  it("a stale reconciler lookup cannot overwrite a concurrent fresh charge (reconciler claim fencing)", async () => {
    const t0 = new Date("2026-02-01T10:00:00.000Z");
    clock.setNow(t0);
    const lookup1 = deferred<GatewayResult>();
    const charge2 = deferred<GatewayResult>();
    const gw = new ScriptedGateway({
      charge: [new Error("GATEWAY_TIMEOUT"), () => charge2.promise],
      getTransaction: [() => lookup1.promise, null],
      defaultLookup: null,
    });
    setGateway(gw);

    const { payment, outbox, idempKey } = await initiatePayment("fence-stale-lookup");
    await processOutboxOnce(); // timeout: key UNKNOWN, outbox SENT attempts=1

    // Reconciler 1 claims the stale row (token 1 -> 2) and hangs in getTransaction.
    const r1 = reconcileOnce();
    await waitFor(() => gw.getTransactionCalls.length === 1);

    // Lease expires; reconciler 2 claims (token 2 -> 3), sees null, resets PENDING.
    clock.setNow(new Date(t0.getTime() + 31_000));
    await reconcileOnce();
    const afterR2 = await prisma.paymentOutbox.findUniqueOrThrow({ where: { id: outbox.id } });
    expect(afterR2.status).toBe("PENDING");
    expect(afterR2.attempts).toBe(3);

    // After backoff, a worker claims (token 3 -> 4) and calls the gateway.
    const t2 = new Date(t0.getTime() + 37_000);
    clock.setNow(t2);
    const worker = processOutboxOnce();
    await waitFor(() => gw.chargeCalls.length === 2);
    const leased = await prisma.paymentOutbox.findUniqueOrThrow({ where: { id: outbox.id } });
    expect(leased.status).toBe("SENT");
    expect(leased.attempts).toBe(4);
    expect(leased.lockedUntil?.getTime()).toBe(t2.getTime() + 30_000);

    // Reconciler 1's old lookup now returns FAILED: fenced finalize (token 2)
    // must roll back and leave the in-flight worker's state untouched.
    lookup1.resolve({ status: "FAILED", failureCode: "DECLINED", failureMessage: "stale decline" });
    await r1;
    const afterStale = await prisma.paymentOutbox.findUniqueOrThrow({ where: { id: outbox.id } });
    const stalePayment = await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } });
    const staleKey = await prisma.idempotencyKey.findUniqueOrThrow({ where: { id: idempKey.id } });
    expect(afterStale.status).toBe("SENT");
    expect(afterStale.attempts).toBe(4);
    expect(afterStale.lockedUntil?.getTime()).toBe(t2.getTime() + 30_000);
    expect(stalePayment.status).toBe("PROCESSING");
    expect(stalePayment.providerTransactionId).toBeNull();
    expect(staleKey.status).toBe("UNKNOWN");
    expect(await prisma.order.findUniqueOrThrow({ where: { id: BigInt(1) } })).toMatchObject({
      status: "PENDING",
    });

    // The fresh worker succeeds and finalizes atomically.
    charge2.resolve({ status: "SUCCEEDED", providerTransactionId: "TX-FRESH" });
    await worker;
    const finalPayment = await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } });
    const finalOutbox = await prisma.paymentOutbox.findUniqueOrThrow({ where: { id: outbox.id } });
    const finalKey = await prisma.idempotencyKey.findUniqueOrThrow({ where: { id: idempKey.id } });
    expect(finalPayment.status).toBe("SUCCEEDED");
    expect(finalPayment.providerTransactionId).toBe("TX-FRESH");
    expect(finalOutbox.status).toBe("CONFIRMED");
    expect(finalKey.status).toBe("SUCCEEDED");
    expect(finalKey.responseStatus).toBe(201);
    expect((await prisma.order.findUniqueOrThrow({ where: { id: BigInt(1) } })).status).toBe("PAID");
    expect(gw.chargeCalls.map((c) => c.providerKey)).toEqual([outbox.providerKey, outbox.providerKey]);
  });

  it("stops re-queuing at MAX_OUTBOX_ATTEMPTS, keeps the key UNKNOWN, and logs an alert", async () => {
    const t0 = new Date("2026-02-01T10:00:00.000Z");
    clock.setNow(t0);
    const gw = new ScriptedGateway({
      charge: [new Error("GATEWAY_TIMEOUT")],
      defaultLookup: null,
    });
    setGateway(gw);

    const { payment, outbox } = await initiatePayment("fault-cap");
    await processOutboxOnce(); // attempts=1, key UNKNOWN, outbox SENT

    // Put the row one claim below the cap: the reconciler's claim reaches it.
    await prisma.paymentOutbox.update({
      where: { id: outbox.id },
      data: { attempts: MAX_OUTBOX_ATTEMPTS - 1 },
    });

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await reconcileOnce();

      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("alert: payment"));
      const o = await prisma.paymentOutbox.findUniqueOrThrow({ where: { id: outbox.id } });
      const k = await prisma.idempotencyKey.findFirstOrThrow({ where: { paymentId: payment.id } });
      const p = await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } });
      expect(o.status).toBe("SENT");
      expect(o.attempts).toBe(MAX_OUTBOX_ATTEMPTS);
      expect(o.lockedUntil?.getTime()).toBe(t0.getTime() + 5_000);
      expect(o.nextAttemptAt.getTime()).toBe(t0.getTime() + 5_000);
      expect(o.lastError).toContain("unresolved after");
      expect(k.status).toBe("UNKNOWN");
      expect(p.status).toBe("PROCESSING");
      expect(gw.chargeCalls).toHaveLength(1);
      expect(gw.getTransactionCalls).toHaveLength(1);

      // The outbox row is no longer PENDING, so the worker will not charge it again.
      clock.setNow(new Date(t0.getTime() + 1_000));
      expect(await processOutboxOnce()).toBe(0);
      expect(gw.chargeCalls).toHaveLength(1);
    } finally {
      errorSpy.mockRestore();
    }
  });
});
