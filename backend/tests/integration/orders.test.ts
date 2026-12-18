import request from "supertest";
import { createApp } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { processOutboxOnce } from "../../src/services/outbox";
import { setGateway } from "../../src/services/gateway";
import { authHeader } from "../helpers/setup";
import { CountingGateway } from "../helpers/gateways";

const app = createApp();

describe("POST /api/orders", () => {
  it("creates PENDING orders owned by the authenticated user and normalizes currency", async () => {
    const first = await request(app)
      .post("/api/orders")
      .set("Authorization", authHeader())
      .send({ amount_minor: 25000, currency: "usd", description: "  Groceries  " });

    expect(first.status).toBe(201);
    expect(first.body).toEqual({
      success: true,
      message: "Order created successfully",
      order_id: expect.any(Number),
      amount_minor: 25000,
      currency: "USD",
      status: "PENDING",
      description: "Groceries",
    });

    const stored = await prisma.order.findUniqueOrThrow({
      where: { id: BigInt(first.body.order_id) },
    });
    expect(Number(stored.userId)).toBe(1);
    expect(stored.amountMinor).toBe(BigInt(25000));
    expect(stored.currency).toBe("USD");
    expect(stored.status).toBe("PENDING");
    expect(stored.description).toBe("Groceries");

    const second = await request(app)
      .post("/api/orders")
      .set("Authorization", authHeader())
      .send({ amount_minor: 100, currency: "eur" });
    expect(second.status).toBe(201);
    expect(second.body.order_id).toBeGreaterThan(first.body.order_id);
    expect(second.body.currency).toBe("EUR");
    expect(second.body.description).toBeNull();
    expect(await prisma.order.count()).toBe(3); // seeded order + two new orders
  });

  it("a user can create and pay their own order, then replay the payment; another user cannot pay it", async () => {
    const ownerAuth = authHeader("dynamic-owner", "owner@example.com");
    const gw = new CountingGateway();
    setGateway(gw);

    const created = await request(app)
      .post("/api/orders")
      .set("Authorization", ownerAuth)
      .send({ amount_minor: 5000, currency: "eur", description: "Dynamic order" });
    expect(created.status).toBe(201);
    const orderId = created.body.order_id as number;

    const paymentBody = {
      order_id: orderId,
      payment_method: "card",
      amount_minor: 5000,
      currency: "EUR",
    };
    const firstPayment = await request(app)
      .post("/api/payment")
      .set("Authorization", ownerAuth)
      .set("Idempotency-Key", "dynamic-order-pay-1")
      .send(paymentBody);
    expect(firstPayment.status).toBe(201);
    expect(firstPayment.body.status).toBe("PENDING");

    await processOutboxOnce();
    expect(gw.chargeCount).toBe(1);
    expect((await prisma.order.findUniqueOrThrow({ where: { id: BigInt(orderId) } })).status).toBe("PAID");

    const replay = await request(app)
      .post("/api/payment")
      .set("Authorization", ownerAuth)
      .set("Idempotency-Key", "dynamic-order-pay-1")
      .send(paymentBody);
    expect(replay.status).toBe(201);
    expect(replay.headers["idempotent-replayed"]).toBe("true");
    expect(replay.body.status).toBe("SUCCEEDED");
    expect(replay.body.payment_id).toBe(firstPayment.body.payment_id);

    const otherUser = await request(app)
      .post("/api/payment")
      .set("Authorization", authHeader())
      .set("Idempotency-Key", "dynamic-order-other-user")
      .send(paymentBody);
    expect(otherUser.status).toBe(404);
    expect(otherUser.body.code).toBe("ORDER_FORBIDDEN");
    expect(await prisma.payment.count()).toBe(1);
    expect(gw.chargeCount).toBe(1);
  });

  it("rejects invalid or non-strict order bodies with 400 INVALID_BODY and creates nothing", async () => {
    const invalidBodies: Array<Record<string, unknown>> = [
      { currency: "USD" },
      { amount_minor: 0, currency: "USD" },
      { amount_minor: -1, currency: "USD" },
      { amount_minor: 1.5, currency: "USD" },
      { amount_minor: 1e20, currency: "USD" },
      { amount_minor: 100, currency: "US" },
      { amount_minor: 100, currency: "USD", description: 123 },
      { amount_minor: 100, currency: "USD", extra: true },
      { amount: 10, currency: "USD" },
    ];

    for (const body of invalidBodies) {
      const res = await request(app).post("/api/orders").set("Authorization", authHeader()).send(body);
      expect(res.status).toBe(400);
      expect(res.body.code).toBe("INVALID_BODY");
    }
    expect(await prisma.order.count()).toBe(1);
  });

  it("requires authentication before body parsing and rejects malformed JSON with valid auth", async () => {
    const validBody = { amount_minor: 100, currency: "USD" };

    const noAuth = await request(app).post("/api/orders").send(validBody);
    expect(noAuth.status).toBe(401);
    expect(noAuth.body.code).toBe("UNAUTHORIZED");

    const badToken = await request(app)
      .post("/api/orders")
      .set("Authorization", "Bearer not-a-valid-token")
      .send(validBody);
    expect(badToken.status).toBe(401);

    const malformed = await request(app)
      .post("/api/orders")
      .set("Authorization", authHeader())
      .set("Content-Type", "application/json")
      .send("{not-valid-json");
    expect(malformed.status).toBe(400);
    expect(malformed.body.code).toBe("INVALID_BODY");

    const unauthenticatedMalformed = await request(app)
      .post("/api/orders")
      .set("Content-Type", "application/json")
      .send("{not-valid-json");
    expect(unauthenticatedMalformed.status).toBe(401);
    expect(unauthenticatedMalformed.body.code).toBe("UNAUTHORIZED");

    expect(await prisma.order.count()).toBe(1);
  });

  it("returns 413 INVALID_BODY for an oversized JSON body", async () => {
    const res = await request(app)
      .post("/api/orders")
      .set("Authorization", authHeader())
      .send({ amount_minor: 100, currency: "USD", description: "x".repeat(120_000) });
    expect(res.status).toBe(413);
    expect(res.body).toEqual({
      success: false,
      code: "INVALID_BODY",
      message: "Request body too large",
    });
    expect(await prisma.order.count()).toBe(1);
  });
});
