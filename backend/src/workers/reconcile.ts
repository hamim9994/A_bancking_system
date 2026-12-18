import "../lib/env";
import { prisma } from "../lib/prisma";
import { processOutboxOnce, reconcileOnce, sweepExpired } from "../services/outbox";

/**
 * One reconciler pass: drain due outbox work, recover stale/unknown payments,
 * then sweep expired terminal idempotency keys.
 */
export async function runReconcileTick(): Promise<void> {
  await processOutboxOnce();
  await reconcileOnce();
  await sweepExpired();
}

async function main(): Promise<void> {
  const intervalMs = Number(process.env.RECONCILE_INTERVAL_MS || 5000);
  let stopped = false;
  let running = false;

  const tick = async () => {
    if (stopped || running) return;
    running = true;
    try {
      await runReconcileTick();
    } catch (e) {
      console.error("[reconcile] tick failed:", e);
    } finally {
      running = false;
    }
  };

  await tick();
  const timer = setInterval(() => void tick(), intervalMs);

  const shutdown = async () => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    await prisma.$disconnect();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());

  console.log(`[reconcile] worker started (interval ${intervalMs}ms)`);
}

if (require.main === module) {
  void main();
}
