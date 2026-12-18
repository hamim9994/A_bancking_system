import { prisma } from "../lib/prisma";
import { clock } from "../lib/clock";
import { isTerminalPaymentStatus } from "../lib/stateMachine";
import { RECONCILIATION_PENDING_BODY, RETENTION_MS } from "./idempotency";
import { getGateway, type GatewayResult } from "./gateway";

const OUTBOX_LEASE_MS = 30_000;
const RETRY_BACKOFF_MS = 5_000;

/**
 * After this many outbox claims (worker charge attempts + reconciler leases)
 * without a confirmed provider record, the reconciler stops re-queuing the row
 * for another charge. The payment stays unresolved and an alert is logged; the
 * provider key is never replaced.
 */
export const MAX_OUTBOX_ATTEMPTS = 10;

/** Thrown inside a finalize transaction when the caller no longer owns the lease. */
class StaleLeaseError extends Error {
  constructor() {
    super("outbox lease lost");
  }
}

export interface StoredResponse {
  status: number;
  body: Record<string, unknown>;
}

export function buildResultResponse(
  payment: { publicId: string },
  result: GatewayResult
): StoredResponse {
  if (result.status === "SUCCEEDED") {
    return {
      status: 201,
      body: {
        success: true,
        message: "Payment initiated successfully",
        payment_id: payment.publicId,
        status: "SUCCEEDED",
      },
    };
  }
  return {
    status: 502,
    body: {
      success: false,
      code: "PROVIDER_FAILURE",
      message: result.failureMessage ?? "Payment failed",
      payment_id: payment.publicId,
      status: "FAILED",
    },
  };
}

/**
 * Atomically claim a due PENDING outbox row as SENT and return the new
 * `attempts` value, which is the fencing token for this lease. Every later
 * write by this lease holder is conditional on `status = 'SENT'` and the same
 * `attempts` value, so a stale worker can never clear or overwrite a newer
 * worker's/reconciler's lease.
 */
async function claimPendingOutbox(outboxId: bigint, now: Date): Promise<number | null> {
  const rows = await prisma.$queryRaw<Array<{ attempts: number }>>`
    UPDATE payment_outbox
    SET status = 'SENT',
        attempts = attempts + 1,
        locked_until = ${new Date(now.getTime() + OUTBOX_LEASE_MS)},
        updated_at = ${now}
    WHERE id = ${outboxId}
      AND status = 'PENDING'
      AND next_attempt_at <= ${now}
      AND (locked_until IS NULL OR locked_until < ${now})
    RETURNING attempts
  `;
  return rows.length > 0 ? Number(rows[0].attempts) : null;
}

/**
 * Take over an expired/unlocked SENT outbox row for reconciliation. The
 * conditional `attempts` check fences out any stale worker still holding the
 * previous generation; bumping `attempts` invalidates that worker's token.
 */
async function claimStaleSentOutbox(
  outboxId: bigint,
  observedAttempts: number,
  now: Date
): Promise<number | null> {
  const rows = await prisma.$queryRaw<Array<{ attempts: number }>>`
    UPDATE payment_outbox
    SET attempts = attempts + 1,
        locked_until = ${new Date(now.getTime() + OUTBOX_LEASE_MS)},
        updated_at = ${now}
    WHERE id = ${outboxId}
      AND status = 'SENT'
      AND attempts = ${observedAttempts}
      AND (locked_until IS NULL OR locked_until < ${now})
    RETURNING attempts
  `;
  return rows.length > 0 ? Number(rows[0].attempts) : null;
}

/**
 * Atomic finalize (INV9): payment + outbox + idempotency key in one transaction.
 * The outbox update is fenced on the caller's lease token; if the lease was
 * lost, the whole transaction rolls back (StaleLeaseError). Terminal payment
 * rows are never overwritten, and the stored outcome is derived from the
 * payment row. A successful payment also closes its order in the same tx.
 */
async function finalizeAttempt(
  tx: any,
  paymentId: bigint,
  outboxId: bigint,
  keyId: bigint | null,
  result: GatewayResult,
  now: Date,
  expectedOutboxAttempts: number
): Promise<StoredResponse> {
  const payment = await tx.payment.findUnique({ where: { id: paymentId } });
  if (!payment) throw new Error(`payment ${paymentId} not found`);

  let effective = result;
  const paymentWasActive = !isTerminalPaymentStatus(payment.status);
  if (payment.status === "SUCCEEDED" || payment.status === "REFUNDED") {
    effective = {
      status: "SUCCEEDED",
      providerTransactionId: payment.providerTransactionId ?? result.providerTransactionId,
    };
  } else if (payment.status === "FAILED") {
    effective = { status: "FAILED", failureMessage: result.failureMessage ?? "Payment failed" };
  }

  // Fence + first write: locks the outbox row and guarantees only the current
  // lease holder can complete this attempt.
  const outboxUpdate = await tx.paymentOutbox.updateMany({
    where: { id: outboxId, status: "SENT", attempts: expectedOutboxAttempts },
    data: {
      status: effective.status === "SUCCEEDED" ? "CONFIRMED" : "FAILED",
      lockedUntil: null,
      lastError: effective.status === "FAILED" ? (effective.failureMessage ?? "Payment failed") : null,
    },
  });
  if (outboxUpdate.count === 0) throw new StaleLeaseError();

  // Close the order before locking the payment row. The claim transaction
  // locks the order row first and then inserts the payment, so this lock order
  // (order -> payment) avoids a deadlock between finalization and a new claim.
  if (effective.status === "SUCCEEDED") {
    await tx.order.updateMany({
      where: { id: payment.orderId, status: "PENDING" },
      data: { status: "PAID" },
    });
  }

  if (paymentWasActive) {
    // Guarded transition: only an active payment can move to a terminal state.
    const paymentUpdate = await tx.payment.updateMany({
      where: { id: paymentId, status: { in: ["PENDING", "PROCESSING"] } },
      data: {
        status: effective.status,
        providerTransactionId:
          effective.status === "SUCCEEDED" ? (effective.providerTransactionId ?? null) : null,
      },
    });
    if (paymentUpdate.count === 0) throw new StaleLeaseError();
  }

  const response = buildResultResponse(payment, effective);

  if (keyId !== null) {
    await tx.idempotencyKey.updateMany({
      where: { id: keyId, status: { in: ["IN_PROGRESS", "UNKNOWN"] } },
      data: {
        status: effective.status === "SUCCEEDED" ? "SUCCEEDED" : "FAILED",
        responseStatus: response.status,
        response: response.body,
        lockedUntil: null,
        expiresAt: new Date(now.getTime() + RETENTION_MS),
      },
    });
  }

  return response;
}

function inferResultFromPayment(
  payment: {
    status: string;
    providerTransactionId: string | null;
    publicId: string;
  },
  outboxLastError: string | null
): GatewayResult {
  if (payment.status === "SUCCEEDED" || payment.status === "REFUNDED") {
    return {
      status: "SUCCEEDED",
      providerTransactionId: payment.providerTransactionId ?? undefined,
    };
  }
  return { status: "FAILED", failureMessage: outboxLastError ?? "Payment failed" };
}

/**
 * Outbox worker pass: claims PENDING rows whose next_attempt_at is due and
 * calls the payment gateway OUTSIDE any DB transaction (no network I/O while
 * holding locks). Success/failure is finalized atomically; timeout/transport
 * errors never mark the payment FAILED and move the key to UNKNOWN.
 */
export async function processOutboxOnce(): Promise<number> {
  const now = clock.now();
  const rows = await prisma.paymentOutbox.findMany({
    where: { status: "PENDING", nextAttemptAt: { lte: now } },
    orderBy: { id: "asc" },
    take: 10,
  });

  let processed = 0;

  for (const row of rows) {
    const claimedAttempts = await claimPendingOutbox(row.id, now);
    if (claimedAttempts === null) continue;
    processed++;

    const payment = await prisma.payment.findUnique({ where: { id: row.paymentId } });
    if (!payment) continue;
    const key = await prisma.idempotencyKey.findFirst({ where: { paymentId: payment.id } });

    if (isTerminalPaymentStatus(payment.status)) {
      // Already finalized elsewhere; reconcile the key/outbox without charging again.
      const inferred = inferResultFromPayment(payment, row.lastError);
      try {
        await prisma.$transaction((tx) =>
          finalizeAttempt(tx, payment.id, row.id, key?.id ?? null, inferred, clock.now(), claimedAttempts)
        );
      } catch (e) {
        if (!(e instanceof StaleLeaseError)) throw e;
      }
      continue;
    }

    if (payment.status === "PENDING") {
      await prisma.payment.updateMany({
        where: { id: payment.id, status: "PENDING" },
        data: { status: "PROCESSING" },
      });
    }

    let result: GatewayResult;
    try {
      result = await getGateway().charge(row.providerKey, row.payload as Record<string, unknown>);
    } catch (e: any) {
      // Timeout / transport error: keep payment PROCESSING and key UNKNOWN.
      // Only apply if this worker still owns the outbox lease; a stale worker
      // must not clear a newer worker's lease or touch payment/key state.
      const erroredAt = clock.now();
      await prisma.$transaction(async (tx) => {
        const fenced = await tx.paymentOutbox.updateMany({
          where: { id: row.id, status: "SENT", attempts: claimedAttempts },
          data: {
            status: "SENT",
            lockedUntil: null,
            lastError: String(e?.message ?? e),
            nextAttemptAt: new Date(erroredAt.getTime() + RETRY_BACKOFF_MS),
          },
        });
        if (fenced.count === 0) return;
        await tx.payment.updateMany({
          where: { id: payment.id, status: { in: ["PENDING", "PROCESSING"] } },
          data: { status: "PROCESSING" },
        });
        if (key) {
          await tx.idempotencyKey.updateMany({
            where: { id: key.id, status: { in: ["IN_PROGRESS", "UNKNOWN"] } },
            data: {
              status: "UNKNOWN",
              lockedUntil: null,
              responseStatus: 409,
              response: RECONCILIATION_PENDING_BODY,
              expiresAt: new Date(erroredAt.getTime() + RETENTION_MS),
            },
          });
        }
      });
      continue;
    }

    try {
      await prisma.$transaction((tx) =>
        finalizeAttempt(tx, payment.id, row.id, key?.id ?? null, result, clock.now(), claimedAttempts)
      );
    } catch (e) {
      if (!(e instanceof StaleLeaseError)) throw e;
    }
  }

  return processed;
}

/**
 * Continue reconciliation of an outbox row whose stale SENT lease this pass has
 * already claimed (fenced with `claimedAttempts`). Network lookup happens
 * outside the DB transaction; every subsequent write is fenced on the lease so
 * a slow/stale lookup can never overwrite a newer charge or terminal outcome.
 */
async function reconcileLeasedOutbox(
  outbox: {
    id: bigint;
    paymentId: bigint;
    providerKey: string;
    nextAttemptAt: Date;
    lastError: string | null;
  },
  keyId: bigint | null,
  claimedAttempts: number,
  now: Date
): Promise<void> {
  const payment = await prisma.payment.findUnique({ where: { id: outbox.paymentId } });
  if (!payment) return;

  if (isTerminalPaymentStatus(payment.status)) {
    const inferred = inferResultFromPayment(payment, outbox.lastError);
    try {
      await prisma.$transaction((tx) =>
        finalizeAttempt(tx, payment.id, outbox.id, keyId, inferred, now, claimedAttempts)
      );
    } catch (e) {
      if (!(e instanceof StaleLeaseError)) throw e;
    }
    return;
  }

  let txResult: GatewayResult | null = null;
  let lookupError: string | null = null;
  try {
    txResult = await getGateway().getTransaction(outbox.providerKey);
  } catch (e: any) {
    lookupError = String(e?.message ?? e);
  }

  if (txResult) {
    try {
      await prisma.$transaction((tx) =>
        finalizeAttempt(tx, payment.id, outbox.id, keyId, txResult as GatewayResult, now, claimedAttempts)
      );
    } catch (e) {
      if (!(e instanceof StaleLeaseError)) throw e;
    }
    return;
  }

  const backoffAt = new Date(now.getTime() + RETRY_BACKOFF_MS);
  const nextAttemptAt =
    outbox.nextAttemptAt && outbox.nextAttemptAt.getTime() > backoffAt.getTime()
      ? outbox.nextAttemptAt
      : backoffAt;

  await prisma.$transaction(async (tx) => {
    if (lookupError) {
      // Provider lookup failed/errored: keep SENT with a backoff lease; never
      // mark the payment or key FAILED.
      await tx.paymentOutbox.updateMany({
        where: { id: outbox.id, status: "SENT", attempts: claimedAttempts },
        data: { lockedUntil: backoffAt, lastError: lookupError, nextAttemptAt },
      });
      return;
    }

    if (claimedAttempts >= MAX_OUTBOX_ATTEMPTS) {
      // Still no provider record after too many attempts: stop re-queuing for
      // charge, keep the payment/key unresolved, and alert for manual follow-up.
      const alerted = await tx.paymentOutbox.updateMany({
        where: { id: outbox.id, status: "SENT", attempts: claimedAttempts },
        data: {
          lockedUntil: backoffAt,
          nextAttemptAt: backoffAt,
          lastError: `unresolved after ${MAX_OUTBOX_ATTEMPTS} outbox attempts`,
        },
      });
      if (alerted.count > 0 && claimedAttempts === MAX_OUTBOX_ATTEMPTS) {
        // Alert once on reaching the cap; later passes keep rechecking the
        // provider (in case a late record appears) without spamming alerts.
        console.error(
          `[reconcile] alert: payment ${payment.publicId} still unresolved after ${claimedAttempts} outbox attempts; manual reconciliation required`
        );
      }
      return;
    }

    // Provider has no confirmed record: safe to retry later with the SAME
    // provider key thanks to provider-side idempotency.
    const reset = await tx.paymentOutbox.updateMany({
      where: { id: outbox.id, status: "SENT", attempts: claimedAttempts },
      data: { status: "PENDING", lockedUntil: null, nextAttemptAt },
    });
    if (reset.count === 0) return;
    if (keyId !== null) {
      // Crash window: request claim committed, worker never finalized.
      await tx.idempotencyKey.updateMany({
        where: { id: keyId, status: "IN_PROGRESS" },
        data: {
          status: "UNKNOWN",
          lockedUntil: null,
          responseStatus: 409,
          response: RECONCILIATION_PENDING_BODY,
          expiresAt: new Date(now.getTime() + RETENTION_MS),
        },
      });
    }
  });
}

/**
 * Reconciler pass:
 *  1. UNKNOWN keys (provider timeout/unknown) with stale SENT outbox work:
 *     query the gateway by the deterministic provider key; finalize if the
 *     provider has a record, otherwise reset the outbox for a same-key retry.
 *  2. SENT outbox rows with an expired lease (worker crash after claim):
 *     query the provider; finalize, or reset to PENDING for a safe retry using
 *     the SAME provider key if the provider has no record.
 * Each row is claimed once per pass (fenced by incrementing `attempts`) and
 * deduplicated across both loops, so a pass performs at most one provider
 * lookup per outbox row. Never creates a new provider key; persistent unknown
 * rows stay UNKNOWN and are alerted after MAX_OUTBOX_ATTEMPTS.
 */
export async function reconcileOnce(): Promise<void> {
  const now = clock.now();
  const handled = new Set<string>();

  // 1) UNKNOWN idempotency keys.
  const unknownKeys = await prisma.idempotencyKey.findMany({
    where: { status: "UNKNOWN" },
    orderBy: { id: "asc" },
  });

  for (const key of unknownKeys) {
    if (!key.paymentId) {
      console.warn(`[reconcile] alert: UNKNOWN idempotency key ${key.id} has no linked payment`);
      continue;
    }
    const outbox = await prisma.paymentOutbox.findFirst({
      where: { paymentId: key.paymentId },
      orderBy: { id: "asc" },
    });
    if (!outbox) continue;
    handled.add(outbox.id.toString());
    if (outbox.status !== "SENT") continue;
    const stale = !outbox.lockedUntil || outbox.lockedUntil.getTime() < now.getTime();
    if (!stale) continue;

    const claimedAttempts = await claimStaleSentOutbox(outbox.id, outbox.attempts, now);
    if (claimedAttempts === null) continue;
    await reconcileLeasedOutbox(outbox, key.id, claimedAttempts, now);
  }

  // 2) SENT outbox rows whose worker lease expired (crash/timeout recovery).
  const staleSent = await prisma.paymentOutbox.findMany({
    where: {
      status: "SENT",
      nextAttemptAt: { lte: now },
      OR: [{ lockedUntil: null }, { lockedUntil: { lt: now } }],
    },
    orderBy: { id: "asc" },
    take: 25,
  });

  for (const outbox of staleSent) {
    if (handled.has(outbox.id.toString())) continue;
    handled.add(outbox.id.toString());
    const key = await prisma.idempotencyKey.findFirst({ where: { paymentId: outbox.paymentId } });
    const claimedAttempts = await claimStaleSentOutbox(outbox.id, outbox.attempts, now);
    if (claimedAttempts === null) continue;
    await reconcileLeasedOutbox(outbox, key?.id ?? null, claimedAttempts, now);
  }
}

/**
 * Cleanup pass (INV7): delete only terminal keys past expires_at whose linked
 * payment is also terminal/missing. Unresolved keys are never deleted; their
 * retention window is pushed forward instead.
 */
export async function sweepExpired(): Promise<number> {
  const now = clock.now();
  const candidates = await prisma.idempotencyKey.findMany({
    where: { status: { in: ["SUCCEEDED", "FAILED"] }, expiresAt: { lt: now } },
    select: { id: true, paymentId: true },
  });

  let deleted = 0;
  if (candidates.length > 0) {
    const paymentIds = candidates
      .map((c) => c.paymentId)
      .filter((id): id is bigint => id !== null);
    const payments = paymentIds.length
      ? await prisma.payment.findMany({
          where: { id: { in: paymentIds } },
          select: { id: true, status: true },
        })
      : [];
    const paymentStatus = new Map(payments.map((p) => [p.id.toString(), p.status]));

    const deletable: bigint[] = [];
    const unresolvedLinked: bigint[] = [];
    for (const c of candidates) {
      if (c.paymentId === null) {
        deletable.push(c.id);
        continue;
      }
      const status = paymentStatus.get(c.paymentId.toString());
      if (!status || isTerminalPaymentStatus(status)) deletable.push(c.id);
      else unresolvedLinked.push(c.id);
    }

    if (deletable.length > 0) {
      const res = await prisma.idempotencyKey.deleteMany({
        where: {
          id: { in: deletable },
          status: { in: ["SUCCEEDED", "FAILED"] },
          expiresAt: { lt: now },
        },
      });
      deleted = res.count;
    }

    const extendTo = new Date(now.getTime() + RETENTION_MS);
    if (unresolvedLinked.length > 0) {
      await prisma.idempotencyKey.updateMany({
        where: { id: { in: unresolvedLinked } },
        data: { expiresAt: extendTo },
      });
    }
  }

  // Unresolved idempotency keys are always retained and their expiry extended.
  await prisma.idempotencyKey.updateMany({
    where: { status: { in: ["IN_PROGRESS", "UNKNOWN"] }, expiresAt: { lt: now } },
    data: { expiresAt: new Date(now.getTime() + RETENTION_MS) },
  });

  return deleted;
}
