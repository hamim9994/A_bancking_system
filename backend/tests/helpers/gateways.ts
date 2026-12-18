import type { GatewayResult, PaymentGateway } from "../../src/services/gateway";

export type ChargeStep =
  | GatewayResult
  | Error
  | ((providerKey: string, payload: Record<string, unknown>) => Promise<GatewayResult> | GatewayResult);

export type LookupStep =
  | GatewayResult
  | null
  | Error
  | ((providerKey: string) => Promise<GatewayResult | null> | GatewayResult | null);

export interface ChargeCall {
  providerKey: string;
  payload: Record<string, unknown>;
}

/**
 * Deterministic test gateway that executes scripted outcomes for `charge` and
 * `getTransaction` while recording every call for invariant assertions.
 */
export class ScriptedGateway implements PaymentGateway {
  public readonly chargeCalls: ChargeCall[] = [];
  public readonly getTransactionCalls: string[] = [];

  private readonly chargeQueue: ChargeStep[];
  private readonly lookupQueue: LookupStep[];
  private readonly defaultCharge: ChargeStep;
  private readonly defaultLookup: LookupStep;

  constructor(options?: {
    charge?: ChargeStep[];
    getTransaction?: LookupStep[];
    defaultCharge?: ChargeStep;
    defaultLookup?: LookupStep;
  }) {
    this.chargeQueue = [...(options?.charge ?? [])];
    this.lookupQueue = [...(options?.getTransaction ?? [])];
    this.defaultCharge =
      options?.defaultCharge ??
      ((providerKey) => ({
        status: "SUCCEEDED",
        providerTransactionId: `TX-${providerKey.slice(0, 8)}`,
      }));
    this.defaultLookup = options?.defaultLookup ?? null;
  }

  enqueueCharge(...steps: ChargeStep[]): this {
    this.chargeQueue.push(...steps);
    return this;
  }

  enqueueLookup(...steps: LookupStep[]): this {
    this.lookupQueue.push(...steps);
    return this;
  }

  async charge(providerKey: string, payload: Record<string, unknown>): Promise<GatewayResult> {
    this.chargeCalls.push({ providerKey, payload });
    const step = this.chargeQueue.length > 0 ? this.chargeQueue.shift()! : this.defaultCharge;
    if (step instanceof Error) throw step;
    if (typeof step === "function") return step(providerKey, payload);
    return step;
  }

  async getTransaction(providerKey: string): Promise<GatewayResult | null> {
    this.getTransactionCalls.push(providerKey);
    const step = this.lookupQueue.length > 0 ? this.lookupQueue.shift()! : this.defaultLookup;
    if (step instanceof Error) throw step;
    if (typeof step === "function") return step(providerKey);
    return step;
  }
}

/**
 * Convenience counting gateway that records all calls and delegates to
 * configurable charge/lookup behavior (defaults to immediate SUCCEEDED).
 */
export class CountingGateway extends ScriptedGateway {
  constructor(options?: {
    chargeResult?: ChargeStep;
    lookupResult?: LookupStep;
  }) {
    super({
      defaultCharge: options?.chargeResult,
      defaultLookup: options?.lookupResult,
    });
  }

  get chargeCount(): number {
    return this.chargeCalls.length;
  }

  get lookupCount(): number {
    return this.getTransactionCalls.length;
  }
}
