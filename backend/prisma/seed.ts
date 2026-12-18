import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();

async function main() {
  const user = await prisma.user.upsert({
    where: { email: "demo@example.com" },
    update: {},
    create: { email: "demo@example.com" },
  });
  await prisma.order
    .upsert({
      where: { id: BigInt(1) },
      update: {},
      create: {
        id: BigInt(1),
        userId: user.id,
        amountMinor: BigInt(150000),
        currency: "USD",
        status: "PENDING",
      },
    })
    .catch(async () => {
      await prisma.order.create({
        data: { userId: user.id, amountMinor: BigInt(150000), currency: "USD", status: "PENDING" },
      });
    });
  // Explicit ids above do not advance the BIGSERIAL sequences; align them so
  // later inserts without an explicit id do not collide with seeded rows.
  await prisma.$queryRaw`
    SELECT setval(
      pg_get_serial_sequence('"User"', 'id'),
      GREATEST((SELECT COALESCE(MAX(id), 0) FROM "User"), 1),
      true
    )
  `;
  await prisma.$queryRaw`
    SELECT setval(
      pg_get_serial_sequence('orders', 'id'),
      GREATEST((SELECT COALESCE(MAX(id), 0) FROM orders), 1),
      true
    )
  `;
  console.log("seeded");
}

main().finally(() => prisma.$disconnect());
