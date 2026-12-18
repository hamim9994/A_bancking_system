import { prisma } from "../../src/lib/prisma";
import { setGateway } from "../../src/services/gateway";
import { MockGateway } from "../../src/services/gateway";
import { clock } from "../../src/lib/clock";
import { setFirebaseTokenVerifier } from "../../src/lib/auth";

export const TEST_FIREBASE_UID = "test-uid-1";
export const TEST_EMAIL = "demo@example.com";

/** Build a Bearer header accepted by the injected test Firebase token verifier. */
export function authHeader(uid = TEST_FIREBASE_UID, email = TEST_EMAIL): string {
  return `Bearer test:${uid}:${email}`;
}

/** Bearer token whose Firebase `email_verified` claim is false. */
export function authHeaderUnverified(uid = TEST_FIREBASE_UID, email = TEST_EMAIL): string {
  return `Bearer test-unverified:${uid}:${email}`;
}

/** Bearer token that carries no email claim (only a UID). */
export function authHeaderNoEmail(uid = TEST_FIREBASE_UID): string {
  return `Bearer test-noemail:${uid}`;
}

beforeEach(async () => {
  await prisma.paymentOutbox.deleteMany();
  await prisma.idempotencyKey.deleteMany();
  await prisma.payment.deleteMany();
  await prisma.order.deleteMany();
  await prisma.user.deleteMany();
  // seed
  const user = await prisma.user.create({
    data: { id: BigInt(1), email: TEST_EMAIL, firebaseUid: TEST_FIREBASE_UID },
  });
  await prisma.order.create({
    data: { id: BigInt(1), userId: user.id, amountMinor: BigInt(150000), currency: "USD", status: "PENDING" },
  });
  // Explicit ids above do not advance the sequences; align them so tests that
  // create additional users/orders without ids do not collide with id 1.
  await prisma.$queryRaw`SELECT setval(pg_get_serial_sequence('"User"', 'id'), GREATEST((SELECT COALESCE(MAX(id), 0) FROM "User"), 1), true)`;
  await prisma.$queryRaw`SELECT setval(pg_get_serial_sequence('orders', 'id'), GREATEST((SELECT COALESCE(MAX(id), 0) FROM orders), 1), true)`;
  setGateway(new MockGateway());
  clock.setNow(null);

  // Firebase Admin is not contacted in tests.
  //   test:<uid>:<email>             -> verified email
  //   test-unverified:<uid>:<email>  -> email_verified = false
  //   test-noemail:<uid>             -> token without an email claim
  setFirebaseTokenVerifier(async (token: string) => {
    const parts = token.split(":");
    if (parts[0] === "test" && parts.length >= 3) {
      const uid = parts[1];
      const email = parts.slice(2).join(":");
      if (!uid || !email) throw new Error("Invalid test token");
      return { uid, email, emailVerified: true, name: "Test User" };
    }
    if (parts[0] === "test-unverified" && parts.length >= 3) {
      const uid = parts[1];
      const email = parts.slice(2).join(":");
      if (!uid || !email) throw new Error("Invalid test token");
      return { uid, email, emailVerified: false, name: "Test User" };
    }
    if (parts[0] === "test-noemail" && parts.length === 2 && parts[1]) {
      return { uid: parts[1], name: "Test User" };
    }
    throw new Error("Invalid test token");
  });
});

afterAll(async () => {
  setFirebaseTokenVerifier(null);
  await prisma.$disconnect();
});
