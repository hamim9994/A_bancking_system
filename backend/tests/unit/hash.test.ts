import { canonicalJson, requestHash, sha256Hex } from "../../src/lib/hash";

describe("hash canonicalization", () => {
  it("produces identical output regardless of object key order", () => {
    const a = canonicalJson({ b: 2, a: 1, c: 3 });
    const b = canonicalJson({ c: 3, b: 2, a: 1 });
    expect(a).toBe('{"a":1,"b":2,"c":3}');
    expect(b).toBe(a);
  });

  it("canonicalizes nested objects recursively while preserving array order", () => {
    const a = canonicalJson({
      z: [{ y: 1, x: 2 }, { b: true, a: null }],
      a: { innerB: "hello", innerA: [3, 1, 2] },
    });
    const b = canonicalJson({
      a: { innerA: [3, 1, 2], innerB: "hello" },
      z: [{ x: 2, y: 1 }, { a: null, b: true }],
    });
    expect(a).toBe(b);
    expect(a).toBe('{"a":{"innerA":[3,1,2],"innerB":"hello"},"z":[{"x":2,"y":1},{"a":null,"b":true}]}');
  });

  it("handles unicode characters deterministically", () => {
    const a = canonicalJson({ note: "caf\u00e9 \u2603 \ud83d\ude80", key: "\u03b1" });
    const b = canonicalJson({ key: "α", note: "café ☃ 🚀" });
    expect(a).toBe(b);
    expect(sha256Hex(a)).toBe(sha256Hex(b));
  });

  it("handles primitives and null", () => {
    expect(canonicalJson(null)).toBe("null");
    expect(canonicalJson(true)).toBe("true");
    expect(canonicalJson(42)).toBe("42");
    expect(canonicalJson("abc")).toBe('"abc"');
  });

  it("sha256Hex returns lowercase 64-char hex matching known vectors", () => {
    expect(sha256Hex("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    expect(sha256Hex('{"amount_minor":150000,"currency":"USD","order_id":1,"payment_method":"card"}')).toBe(
      "fc4693d8d27d8c1f1d1c5fcecc72232b5f17e339f035a9b38467c406f1aff70c"
    );
  });

  it("requestHash normalizes paymentMethod lowercase and currency uppercase", () => {
    const base = requestHash({
      orderId: 1,
      amountMinor: 150000,
      currency: "USD",
      paymentMethod: "card",
    });
    const mixed = requestHash({
      orderId: 1,
      amountMinor: 150000,
      currency: "usd",
      paymentMethod: "CaRd",
    });
    expect(base).toBe("fc4693d8d27d8c1f1d1c5fcecc72232b5f17e339f035a9b38467c406f1aff70c");
    expect(mixed).toBe(base);
    expect(base).toMatch(/^[0-9a-f]{64}$/);
  });

  it("requestHash changes when any canonical field changes", () => {
    const base = requestHash({ orderId: 1, amountMinor: 150000, currency: "USD", paymentMethod: "card" });
    expect(requestHash({ orderId: 2, amountMinor: 150000, currency: "USD", paymentMethod: "card" })).not.toBe(base);
    expect(requestHash({ orderId: 1, amountMinor: 150001, currency: "USD", paymentMethod: "card" })).not.toBe(base);
    expect(requestHash({ orderId: 1, amountMinor: 150000, currency: "EUR", paymentMethod: "card" })).not.toBe(base);
    expect(requestHash({ orderId: 1, amountMinor: 150000, currency: "USD", paymentMethod: "bank" })).not.toBe(base);
  });
});
