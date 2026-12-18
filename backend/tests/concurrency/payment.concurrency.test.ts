import request from "supertest";
import { createApp } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { processOutboxOnce } from "../../src/services/outbox";
import { setGateway } from "../../src/services/gateway";
import { authHeader } from "../helpers/setup";
import { CountingGateway } from "../helpers/gateways";

const app = createApp();

const PAYMENT = { order_id: 1, payment_method: "card", amount_minor: 150000, currency: "USD" };

describe("POST /api/payment concurrency (real PostgreSQL)", () => {
  it.each([1, 2, 3, 4, 5])(
    "(a) 20 parallel identical requests (round %i) create 1 payment, 1 outbox, 1 key, 1 charge",
    async (round) => {
      const gw = new CountingGateway();
      setGateway(gw);

      const key = `conc-same-round-${round}`;
      const results = await Promise.all(
        Array.from({ length: 20 }).map(() =>
          request(app)
            .post("/api/payment")
            .set("Authorization", authHeader())
            .set("Idempotency-Key", key)
            .send(PAYMENT)
        )
      );

      const created = results.filter((r) => r.status === 201);
      const conflicts = results.filter((r) => r.status === 409);

      expect(created).toHaveLength(1);
      expect(conflicts).toHaveLength(19);
      for (const r of conflicts) {
        expect(r.body.code).toBe("PAYMENT_IN_PROGRESS");
      }

      expect(await prisma.payment.count()).toBe(1);
      expect(await prisma.paymentOutbox.count()).toBe(1);
      expect(await prisma.idempotencyKey.count()).toBe(1);

      await processOutboxOnce();
      expect(gw.chargeCount).toBe(1);
    }
  );

  it.each([1, 2, 3, 4, 5])(
    "(b) parallel same key with two valid different payloads (card vs bank, round %i) -> one 201, other 422 IDEMPOTENCY_KEY_REUSED",
    async (round) => {
      const key = `conc-diff-payload-${round}`;
      const results = await Promise.all([
        request(app)
          .post("/api/payment")
          .set("Authorization", authHeader())
          .set("Idempotency-Key", key)
          .send(PAYMENT),
        request(app)
          .post("/api/payment")
          .set("Authorization", authHeader())
          .set("Idempotency-Key", key)
          .send({ ...PAYMENT, payment_method: "bank" }),
      ]);

      const created = results.filter((r) => r.status === 201);
      const rejected = results.filter((r) => r.status === 422);

      expect(created).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect(rejected[0].body.code).toBe("IDEMPOTENCY_KEY_REUSED");

      expect(await prisma.payment.count()).toBe(1);
      expect(await prisma.paymentOutbox.count()).toBe(1);
      expect(await prisma.idempotencyKey.count()).toBe(1);
    }
  );

  it("(b2) 16 parallel same-key requests (8 card, 8 bank) -> one 201, 7x 409, 8x 422", async () => {
    const key = "conc-mixed-payload-16";
    const payloads = Array.from({ length: 16 }).map((_, i) =>
      i % 2 === 0 ? PAYMENT : { ...PAYMENT, payment_method: "bank" }
    );

    const results = await Promise.all(
      payloads.map((body) =>
        request(app)
          .post("/api/payment")
          .set("Authorization", authHeader())
          .set("Idempotency-Key", key)
          .send(body)
      )
    );

    const created = results.filter((r) => r.status === 201);
    const conflicts = results.filter((r) => r.status === 409);
    const rejected = results.filter((r) => r.status === 422);

    expect(created).toHaveLength(1);
    expect(conflicts).toHaveLength(7);
    expect(rejected).toHaveLength(8);
    for (const r of conflicts) {
      expect(r.body.code).toBe("PAYMENT_IN_PROGRESS");
    }
    for (const r of rejected) {
      expect(r.body.code).toBe("IDEMPOTENCY_KEY_REUSED");
    }

    expect(await prisma.payment.count()).toBe(1);
    expect(await prisma.paymentOutbox.count()).toBe(1);
    expect(await prisma.idempotencyKey.count()).toBe(1);
  });

  it("(c) parallel same order with different keys -> one 201, rest 409, only winner key persisted", async () => {
    const keys = Array.from({ length: 16 }).map((_, i) => `conc-diff-key-${i}`);

    const results = await Promise.all(
      keys.map((key) =>
        request(app)
          .post("/api/payment")
          .set("Authorization", authHeader())
          .set("Idempotency-Key", key)
          .send(PAYMENT)
          .then((res) => ({ key, res }))
      )
    );

    const winners = results.filter(({ res }) => res.status === 201);
    const losers = results.filter(({ res }) => res.status === 409);

    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(15);
    for (const { res } of losers) {
      expect(res.body.code).toBe("PAYMENT_IN_PROGRESS");
    }

    expect(await prisma.payment.count()).toBe(1);
    expect(await prisma.paymentOutbox.count()).toBe(1);

    const storedKeys = await prisma.idempotencyKey.findMany();
    expect(storedKeys).toHaveLength(1);
    expect(storedKeys[0].key).toBe(winners[0].key);
  });

  it("(d) parallel replays after success -> all 201 Idempotent-Replayed: true, no extra gateway call", async () => {
    const gw = new CountingGateway();
    setGateway(gw);

    const key = "conc-replay-after-success";
    const first = await request(app)
      .post("/api/payment")
      .set("Authorization", authHeader())
      .set("Idempotency-Key", key)
      .send(PAYMENT);
    expect(first.status).toBe(201);

    await processOutboxOnce();
    expect(gw.chargeCount).toBe(1);

    const replays = await Promise.all(
      Array.from({ length: 15 }).map(() =>
        request(app)
          .post("/api/payment")
          .set("Authorization", authHeader())
          .set("Idempotency-Key", key)
          .send(PAYMENT)
      )
    );

    for (const r of replays) {
      expect(r.status).toBe(201);
      expect(r.headers["idempotent-replayed"]).toBe("true");
      expect(r.body.status).toBe("SUCCEEDED");
      expect(r.body.payment_id).toBe(first.body.payment_id);
    }

    expect(await prisma.payment.count()).toBe(1);
    expect(await prisma.paymentOutbox.count()).toBe(1);
    expect(gw.chargeCount).toBe(1);
  });
});
