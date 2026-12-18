export type GatewayOutcome =
  | { kind: "success"; providerTransactionId?: string }
  | { kind: "failure"; code?: string; message?: string }
  | { kind: "timeout" }
  | { kind: "unknown" };

export interface GatewayResult {
  status: "SUCCEEDED" | "FAILED";
  providerTransactionId?: string;
  failureCode?: string;
  failureMessage?: string;
}

export interface PaymentGateway {
  charge(providerKey: string, payload: Record<string, unknown>): Promise<GatewayResult>;
  getTransaction(providerKey: string): Promise<GatewayResult | null>;
}

export class MockGateway implements PaymentGateway {
  private outcomes = new Map<string, GatewayOutcome>();

  setOutcome(providerKey: string, outcome: GatewayOutcome) {
    this.outcomes.set(providerKey, outcome);
  }
  clear() {
    this.outcomes.clear();
  }

  async charge(providerKey: string): Promise<GatewayResult> {
    const o = this.outcomes.get(providerKey);
    if (!o || o.kind === "success") {
      return { status: "SUCCEEDED", providerTransactionId: o?.providerTransactionId ?? `TX-${providerKey.slice(0, 8)}` };
    }
    if (o.kind === "failure") {
      return { status: "FAILED", failureCode: o.code ?? "DECLINED", failureMessage: o.message ?? "declined" };
    }
    if (o.kind === "timeout") {
      throw new Error("GATEWAY_TIMEOUT");
    }
    // unknown
    throw new Error("GATEWAY_UNKNOWN");
  }

  async getTransaction(providerKey: string): Promise<GatewayResult | null> {
    const o = this.outcomes.get(providerKey);
    if (!o) return { status: "SUCCEEDED", providerTransactionId: `TX-${providerKey.slice(0, 8)}` };
    if (o.kind === "success") return { status: "SUCCEEDED", providerTransactionId: o.providerTransactionId ?? `TX-${providerKey.slice(0, 8)}` };
    if (o.kind === "failure") return { status: "FAILED", failureCode: o.code, failureMessage: o.message };
    return null; // timeout/unknown -> no confirmed record
  }
}

let active: PaymentGateway = new MockGateway();
export function getGateway(): PaymentGateway {
  return active;
}
export function setGateway(g: PaymentGateway) {
  active = g;
}
export const gateway = { get: getGateway, set: setGateway };