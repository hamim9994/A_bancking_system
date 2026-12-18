import {
  canTransition,
  IDEMPOTENCY_KEY_TRANSITIONS,
  isTerminalPaymentStatus,
  PAYMENT_TRANSITIONS,
} from "../../src/lib/stateMachine";

const PAYMENT_STATES = ["PENDING", "PROCESSING", "SUCCEEDED", "FAILED", "REFUNDED"] as const;
const ALLOWED_PAYMENT_EDGES = new Set([
  "PENDING->PROCESSING",
  "PENDING->FAILED",
  "PROCESSING->SUCCEEDED",
  "PROCESSING->FAILED",
  "SUCCEEDED->REFUNDED",
]);

const KEY_STATES = ["IN_PROGRESS", "UNKNOWN", "SUCCEEDED", "FAILED"] as const;
const ALLOWED_KEY_EDGES = new Set([
  "IN_PROGRESS->SUCCEEDED",
  "IN_PROGRESS->FAILED",
  "IN_PROGRESS->UNKNOWN",
  "UNKNOWN->IN_PROGRESS",
  "UNKNOWN->SUCCEEDED",
  "UNKNOWN->FAILED",
]);

describe("payment state machine transitions", () => {
  const cases = PAYMENT_STATES.flatMap((from) =>
    PAYMENT_STATES.map((to) => [from, to, ALLOWED_PAYMENT_EDGES.has(`${from}->${to}`)] as const)
  );

  it.each(cases)("%s -> %s is %s", (from, to, expected) => {
    expect(canTransition(PAYMENT_TRANSITIONS, from, to)).toBe(expected);
  });

  it("rejects transitions from unknown states", () => {
    expect(canTransition(PAYMENT_TRANSITIONS, "NONEXISTENT", "PENDING")).toBe(false);
    expect(canTransition(PAYMENT_TRANSITIONS, "PENDING", "NONEXISTENT")).toBe(false);
  });

  it("identifies terminal payment statuses accurately", () => {
    expect(isTerminalPaymentStatus("PENDING")).toBe(false);
    expect(isTerminalPaymentStatus("PROCESSING")).toBe(false);
    expect(isTerminalPaymentStatus("SUCCEEDED")).toBe(true);
    expect(isTerminalPaymentStatus("FAILED")).toBe(true);
    expect(isTerminalPaymentStatus("REFUNDED")).toBe(true);
    expect(isTerminalPaymentStatus("UNKNOWN")).toBe(false);
  });
});

describe("idempotency key state machine transitions", () => {
  const cases = KEY_STATES.flatMap((from) =>
    KEY_STATES.map((to) => [from, to, ALLOWED_KEY_EDGES.has(`${from}->${to}`)] as const)
  );

  it.each(cases)("%s -> %s is %s", (from, to, expected) => {
    expect(canTransition(IDEMPOTENCY_KEY_TRANSITIONS, from, to)).toBe(expected);
  });

  it("rejects transitions from unknown states", () => {
    expect(canTransition(IDEMPOTENCY_KEY_TRANSITIONS, "NONEXISTENT", "SUCCEEDED")).toBe(false);
    expect(canTransition(IDEMPOTENCY_KEY_TRANSITIONS, "IN_PROGRESS", "NONEXISTENT")).toBe(false);
  });
});
