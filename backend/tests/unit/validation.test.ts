import { parseIdempotencyKey, paymentBodySchema } from "../../src/lib/validation";

describe("parseIdempotencyKey", () => {
  it("accepts printable ASCII keys within 1..255 characters", () => {
    expect(parseIdempotencyKey("a")).toBe("a");
    expect(parseIdempotencyKey("k-123_abc:xyz")).toBe("k-123_abc:xyz");
    const maxKey = "x".repeat(255);
    expect(parseIdempotencyKey(maxKey)).toBe(maxKey);
    expect(parseIdempotencyKey("~ !")).toBe("~ !");
  });

  it("rejects missing, empty, whitespace-only, non-string, and too-long keys", () => {
    expect(() => parseIdempotencyKey(undefined)).toThrow();
    expect(() => parseIdempotencyKey(null)).toThrow();
    expect(() => parseIdempotencyKey(123)).toThrow();
    expect(() => parseIdempotencyKey(["k1"])).toThrow();
    expect(() => parseIdempotencyKey("")).toThrow();
    expect(() => parseIdempotencyKey("   ")).toThrow();
    expect(() => parseIdempotencyKey("x".repeat(256))).toThrow();
  });

  it("rejects non-printable ASCII and non-ASCII characters", () => {
    expect(() => parseIdempotencyKey("key\nwith\nnewline")).toThrow();
    expect(() => parseIdempotencyKey("key\twith\ttab")).toThrow();
    expect(() => parseIdempotencyKey("key\x00nul")).toThrow();
    expect(() => parseIdempotencyKey("key\x7fdel")).toThrow();
    expect(() => parseIdempotencyKey("café")).toThrow();
  });
});

describe("paymentBodySchema", () => {
  const valid = {
    order_id: 1,
    payment_method: "card",
    amount_minor: 150000,
    currency: "USD",
  };

  it("accepts valid payment payloads including lowercase currency", () => {
    expect(paymentBodySchema.safeParse(valid).success).toBe(true);
    expect(paymentBodySchema.safeParse({ ...valid, currency: "eur", payment_method: "bank" }).success).toBe(true);
  });

  it("rejects legacy decimal amount payload without amount_minor", () => {
    const legacy = {
      order_id: 1,
      payment_method: "card",
      amount: 1500.0,
      currency: "USD",
    };
    expect(paymentBodySchema.safeParse(legacy).success).toBe(false);
  });

  it("rejects extra fields because schema is strict()", () => {
    expect(paymentBodySchema.safeParse({ ...valid, extra: true }).success).toBe(false);
    expect(paymentBodySchema.safeParse({ ...valid, amount: 1500 }).success).toBe(false);
  });

  it("rejects non-integer, zero, negative, and non-numeric amounts", () => {
    expect(paymentBodySchema.safeParse({ ...valid, amount_minor: 1500.5 }).success).toBe(false);
    expect(paymentBodySchema.safeParse({ ...valid, amount_minor: 0 }).success).toBe(false);
    expect(paymentBodySchema.safeParse({ ...valid, amount_minor: -100 }).success).toBe(false);
    expect(paymentBodySchema.safeParse({ ...valid, amount_minor: "150000" }).success).toBe(false);
  });

  it("rejects wrong currency length or format", () => {
    expect(paymentBodySchema.safeParse({ ...valid, currency: "US" }).success).toBe(false);
    expect(paymentBodySchema.safeParse({ ...valid, currency: "USDD" }).success).toBe(false);
    expect(paymentBodySchema.safeParse({ ...valid, currency: "US1" }).success).toBe(false);
    expect(paymentBodySchema.safeParse({ ...valid, currency: "U$D" }).success).toBe(false);
    expect(paymentBodySchema.safeParse({ ...valid, currency: "" }).success).toBe(false);
  });

  it("rejects invalid order_id and payment_method", () => {
    expect(paymentBodySchema.safeParse({ ...valid, order_id: 0 }).success).toBe(false);
    expect(paymentBodySchema.safeParse({ ...valid, order_id: -1 }).success).toBe(false);
    expect(paymentBodySchema.safeParse({ ...valid, order_id: 1.5 }).success).toBe(false);
    expect(paymentBodySchema.safeParse({ ...valid, payment_method: "" }).success).toBe(false);
    expect(paymentBodySchema.safeParse({ ...valid, payment_method: "a".repeat(21) }).success).toBe(false);
  });
});
