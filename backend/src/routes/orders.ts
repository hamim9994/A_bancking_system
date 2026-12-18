import express, { Router } from "express";
import { orderBodySchema } from "../lib/validation";
import { errors, AppError } from "../lib/errors";
import { requireFirebaseAuth } from "../lib/auth";
import { prisma } from "../lib/prisma";

export const orderRouter = Router();

/**
 * Create a PENDING order owned by the authenticated Firebase user. The local
 * user id always comes from the verified token, never from the request body.
 */
orderRouter.post("/", requireFirebaseAuth, express.json(), async (req, res) => {
  try {
    const parsed = orderBodySchema.safeParse(req.body);
    if (!parsed.success) throw errors.invalidBody();

    const userId = (req as any).userId as number;
    const description = parsed.data.description?.trim() || null;
    const order = await prisma.order.create({
      data: {
        userId: BigInt(userId),
        amountMinor: BigInt(parsed.data.amount_minor),
        currency: parsed.data.currency.toUpperCase(),
        status: "PENDING",
        description,
      },
    });

    return res.status(201).json({
      success: true,
      message: "Order created successfully",
      order_id: Number(order.id),
      amount_minor: Number(order.amountMinor),
      currency: order.currency,
      status: order.status,
      description: order.description,
    });
  } catch (e) {
    if (e instanceof AppError) {
      return res.status(e.status).json({ success: false, code: e.code, message: e.message });
    }
    console.error(e);
    const err = errors.internal();
    return res.status(err.status).json({ success: false, code: err.code, message: err.message });
  }
});
