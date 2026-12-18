import type { IdempotencyKey } from "@prisma/client";
import { prisma } from "../lib/prisma";
import { clock } from "../lib/clock";
import { errors } from "../lib/errors";
import { sha256Hex } from "../lib/hash";
import { assertOrderPayable, type PaymentBody } from "../lib/validation";

export const ENDPOINT = "POST /api/payment";
export const LEASE_MS = 30_000;
export const RETENTION_MS = 24 * 60 * 60 * 1000;

export type BeginResult =
  | { kind: "created"; paymentPublicId: string; paymentId: number; keyId: number }
  | { kind: "replay"; status: number; body: unknown }
  | { kind: "rejected"; code: string; status: number; message: string }
  | { kind: "conflict"; code: string; status: number; message: string };

type LeaseClient = {
  idempotencyKey: {
    updateMany(args: any): Promise<{ count: number }>;
  };
};

export const RECONCILIATION_PENDING_BODY = {
  success: false,
  code: "RECONCILIATION_PENDING",
  message: "Payment reconciliation in progress",
};

/**
 * Decide what to do for an already-stored idempotency key:
 *  - hash mismatch       -> 422 IDEMPOTENCY_KEY_REUSED
 *  - SUCCEEDED / FAILED  -> replay the stored HTTP status + body
 *  - UNKNOWN             -> 409 RECONCILIATION_PENDING
 *  - IN_PROGRESS         -> 409 PAYMENT_IN_PROGRESS (re-claim expired lease)
 */
export async function resolveExistingKey(
  client: LeaseClient,
  existing: IdempotencyKey,
  requestHash: string,
  now: Date
): Promise<BeginResult> {
  if (existing.requestHash !== requestHash) {
    return {
      kind: "rejected",
      code: "IDEMPOTENCY_KEY_REUSED",
      status: 422,
      message: "Idempotency key reused with different request payload",
    };
  }

  if (existing.status === "SUCCEEDED" || existing.status === "FAILED") {
    const fallback = existing.status === "SUCCEEDED" ? 201 : 502;
    return { kind: "replay", status: existing.responseStatus ?? fallback, body: existing.response };
  }

  if (existing.status === "UNKNOWN") {
    return {
      kind: "conflict",
      code: "RECONCILIATION_PENDING",
      status: 409,
      message: "Payment reconciliation in progress",
    };
  }

  // IN_PROGRESS: an active lease means another request/worker owns the attempt.
  const leaseExpired = !existing.lockedUntil || existing.lockedUntil.getTime() <= now.getTime();
  if (leaseExpired) {
    // Re-claim the lease without creating a second payment; the existing
    // payment/outbox rows are picked up by the outbox worker/reconciler.
    await client.idempotencyKey.updateMany({
      where: {
        id: existing.id,
        status: "IN_PROGRESS",
        OR: [{ lockedUntil: null }, { lockedUntil: { lte: now } }],
      },
      data: {
        lockedUntil: new Date(now.getTime() + LEASE_MS),
        attemptCount: { increment: 1 },
      },
    });
  }

  return {
    kind: "conflict",
    code: "PAYMENT_IN_PROGRESS",
    status: 409,
    message: "Payment already being processed",
  };
}

export async function beginPayment(
  userId: number,
  key: string,
  body: PaymentBody,
  requestHash: string
): Promise<BeginResult> {
  const now = clock.now();
  try {
    return await prisma.$transaction(async (tx) => {
      // Atomic claim: the unique constraint is the arbiter (no read-then-insert race).
      const inserted = await tx.$queryRaw<any[]>`
        INSERT INTO idempotency_keys
          (user_id, endpoint, key, request_hash, status, locked_until, expires_at, created_at, updated_at)
        VALUES
          (${userId}, ${ENDPOINT}, ${key}, ${requestHash}, 'IN_PROGRESS',
           ${new Date(now.getTime() + LEASE_MS)},
           ${new Date(now.getTime() + RETENTION_MS)}, ${now}, ${now})
        ON CONFLICT (user_id, endpoint, key) DO NOTHING
        RETURNING id
      `;

      if (inserted.length > 0) {
        const keyId = BigInt(inserted[0].id);

        // Re-validate the order under a row lock in the same transaction that
        // creates the payment, so a concurrent finalization/order update cannot
        // leave a fresh PENDING payment on an order that is no longer payable.
        // A validation error rolls back the key insert as well (no side effects).
        await tx.$queryRaw`SELECT id FROM orders WHERE id = ${BigInt(body.order_id)} FOR UPDATE`;
        const order = await tx.order.findUnique({ where: { id: BigInt(body.order_id) } });
        assertOrderPayable(order, userId, body);

        const currency = body.currency.toUpperCase();
        const paymentMethod = body.payment_method.toLowerCase();

        const payment = await tx.payment.create({
          data: {
            publicId: `TMP-${keyId.toString()}`,
            orderId: BigInt(body.order_id),
            userId: BigInt(userId),
            amountMinor: BigInt(body.amount_minor),
            currency,
            paymentMethod,
            status: "PENDING",
            idempotencyKeyId: keyId,
          },
        });

        const publicId = `PAY-${10000 + Number(payment.id)}`;
        await tx.payment.update({ where: { id: payment.id }, data: { publicId } });

        // Deterministic provider key (INV8): sha256(payment.public_id).
        await tx.paymentOutbox.create({
          data: {
            paymentId: payment.id,
            providerKey: sha256Hex(publicId),
            payload: {
              order_id: body.order_id,
              amount_minor: body.amount_minor,
              currency,
              payment_method: paymentMethod,
            },
            nextAttemptAt: now,
          },
        });

        await tx.idempotencyKey.update({
          where: { id: keyId },
          data: { paymentId: payment.id },
        });

        return {
          kind: "created",
          paymentPublicId: publicId,
          paymentId: Number(payment.id),
          keyId: Number(keyId),
        };
      }

      // Another request claimed the key first. Lock the row so concurrent
      // resolvers (lease re-claim, replay) see a consistent state.
      await tx.$queryRaw`
        SELECT id FROM idempotency_keys
        WHERE user_id = ${userId} AND endpoint = ${ENDPOINT} AND key = ${key}
        FOR UPDATE
      `;
      const existing = await tx.idempotencyKey.findUnique({
        where: { userId_endpoint_key: { userId, endpoint: ENDPOINT, key } },
      });
      if (!existing) throw errors.internal();

      return resolveExistingKey(tx, existing, requestHash, now);
    });
  } catch (e: any) {
    // Unique violation on payments_one_active_per_order (or a race on the key).
    if (e?.code === "P2002") throw errors.inProgress();
    throw e;
  }
}
