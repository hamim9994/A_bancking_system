import express, { Router } from "express";
import { paymentBodySchema, parseIdempotencyKey } from "../lib/validation";
import { errors, AppError } from "../lib/errors";
import { requireFirebaseAuth } from "../lib/auth";
import { validateAndBegin } from "../services/payment";

export const paymentRouter = Router();

// Authentication runs BEFORE body parsing so an unauthenticated request always
// receives 401 UNAUTHORIZED, even if its JSON is malformed or oversized.
paymentRouter.post("/", requireFirebaseAuth, express.json(), async (req, res) => {
  try {
    let idempotencyKey: string;
    try {
      idempotencyKey = parseIdempotencyKey(req.headers["idempotency-key"]);
    } catch {
      throw errors.idempotencyRequired();
    }
    const parsed = paymentBodySchema.safeParse(req.body);
    if (!parsed.success) throw errors.invalidBody();

    const userId = (req as any).userId as number;
    const result = await validateAndBegin(userId, idempotencyKey, parsed.data);

    if (result.kind === "created") {
      return res.status(201).json({
        success: true,
        message: "Payment initiated successfully",
        payment_id: result.paymentPublicId,
        status: "PENDING",
      });
    }
    if (result.kind === "replay") {
      res.setHeader("Idempotent-Replayed", "true");
      return res.status(result.status).json(result.body);
    }
    if (result.code === "RECONCILIATION_PENDING") {
      res.setHeader("Retry-After", "5");
    }
    return res.status(result.status).json({
      success: false,
      code: result.code,
      message: result.message,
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
