import express, { type NextFunction, type Request, type Response } from "express";
import { paymentRouter } from "./routes/payment";
import { orderRouter } from "./routes/orders";
import { AppError, errors } from "./lib/errors";

export function createApp() {
  const app = express();
  app.get("/health", (_req, res) => res.json({ ok: true }));
  app.use("/api/orders", orderRouter);
  app.use("/api/payment", paymentRouter);

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof AppError) {
      return res.status(err.status).json({ success: false, code: err.code, message: err.message });
    }
    const info = (err ?? {}) as { type?: string; status?: number };
    // Body parser: request body exceeds the configured 100 KB JSON limit.
    if (info.type === "entity.too.large" || info.status === 413) {
      const e = errors.payloadTooLarge();
      return res.status(e.status).json({ success: false, code: e.code, message: e.message });
    }
    // Express body-parser throws a SyntaxError (status 400) for malformed JSON.
    if (
      info.type === "entity.parse.failed" ||
      (err instanceof SyntaxError && info.status === 400)
    ) {
      const e = errors.invalidBody("Malformed JSON body");
      return res.status(e.status).json({ success: false, code: e.code, message: e.message });
    }
    console.error(err);
    const e = errors.internal();
    return res.status(e.status).json({ success: false, code: e.code, message: e.message });
  });

  return app;
}
