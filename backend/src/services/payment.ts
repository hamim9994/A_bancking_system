import { prisma } from "../lib/prisma";
import { errors } from "../lib/errors";
import { clock } from "../lib/clock";
import { requestHash } from "../lib/hash";
import { assertOrderPayable } from "../lib/validation";
import {
  ENDPOINT,
  beginPayment as beginPaymentImpl,
  resolveExistingKey,
} from "./idempotency";
import type { PaymentBody } from "../lib/validation";

export { ENDPOINT };

export async function getOrderForUser(orderId: number, userId: number) {
  const order = await prisma.order.findUnique({ where: { id: BigInt(orderId) } });
  if (!order) throw errors.orderNotFound();
  if (Number(order.userId) !== userId) throw errors.orderForbidden();
  return order;
}

export async function validateAndBegin(userId: number, idempotencyKey: string, body: PaymentBody) {
  const hash = requestHash({
    orderId: body.order_id,
    amountMinor: body.amount_minor,
    currency: body.currency,
    paymentMethod: body.payment_method,
  });

  // Replay/conflict fast path: an existing key must keep returning its stored
  // outcome even if the order's state has changed since the first request.
  const existing = await prisma.idempotencyKey.findUnique({
    where: { userId_endpoint_key: { userId, endpoint: ENDPOINT, key: idempotencyKey } },
  });
  if (existing) {
    return resolveExistingKey(prisma, existing, hash, clock.now());
  }

  const order = await getOrderForUser(body.order_id, userId);
  assertOrderPayable(order, userId, body);

  // beginPayment re-validates the order under a row lock inside the claim
  // transaction, and resolves an existing key atomically if one was inserted
  // concurrently (claim, replay, or hash mismatch) without creating a second
  // payment.
  return beginPaymentImpl(userId, idempotencyKey, body, hash);
}
