import z from "zod";
import { InputValidationError } from "../../../errors";
import { flag, type FlagsOf } from "../../../router";

const identifier = z
  .string()
  .refine((value) => value.trim().length > 0, "must not be blank")
  .optional();
const fields = {
  "payment-user-id": "user_id",
  "payment-intent-id": "payment_intent_id",
  "payment-instrument-id": "payment_instrument_id",
  "payment-session-id": "payment_session_id",
} as const;

/** Application JSON context only: the application authenticates the buyer independently. */
export class PaymentInvokeContext {
  static readonly flags = [
    flag(
      "payment-user-id",
      "explicit payment buyer ID; separate from Runtime --user-id",
      identifier.refine(
        (value) => value === undefined || value === value.trim(),
        "must not have surrounding whitespace",
      ),
    ),
    flag("payment-intent-id", "merchant intent context (does not authorize a payment)", identifier),
    flag("payment-instrument-id", "legacy payment instrument context", identifier),
    flag("payment-session-id", "legacy payment session context", identifier),
  ] as const;

  private constructor(private readonly values: Record<string, string>) {}

  static fromFlags(
    flags: Partial<FlagsOf<typeof PaymentInvokeContext.flags>>,
  ): PaymentInvokeContext {
    const values: Record<string, string> = {};
    for (const [flagName, key] of Object.entries(fields)) {
      const value = flags[flagName as keyof typeof fields];
      if (value !== undefined) {
        if (!value.trim()) throw new InputValidationError(`--${flagName} must not be blank`);
        if (key === "user_id" && value !== value.trim()) {
          throw new InputValidationError("--payment-user-id must not have surrounding whitespace");
        }
        values[key] = value;
      }
    }
    if (Object.keys(values).length && !values.user_id) {
      throw new InputValidationError(
        "Payment context requires explicit --payment-user-id; Runtime identity is separate",
      );
    }
    PaymentInvokeContext.validateCombination(values);
    return new PaymentInvokeContext(values);
  }

  get enabled(): boolean {
    return Object.keys(this.values).length > 0;
  }

  assertContentType(contentType: string | undefined): void {
    if (
      this.enabled &&
      (contentType ?? "application/json").split(";")[0]!.trim().toLowerCase() !== "application/json"
    ) {
      throw new InputValidationError("Payment context requires an application/json payload");
    }
  }

  assertProtocol(protocol: string | undefined): void {
    if (this.enabled && protocol !== undefined && protocol !== "HTTP") {
      throw new InputValidationError(
        "Payment context is supported only for HTTP Runtime invocation",
      );
    }
  }

  apply(payload: Uint8Array, contentType?: string): Uint8Array {
    if (!this.enabled) return payload;
    this.assertContentType(contentType);
    let text: string;
    let body: Record<string, unknown>;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(payload);
      const parsed: unknown = JSON.parse(text);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error();
      body = parsed as Record<string, unknown>;
    } catch {
      throw new InputValidationError("Payment context requires a valid UTF-8 JSON object payload");
    }
    for (const key of Object.values(fields)) {
      if (Object.hasOwn(body, key) && (typeof body[key] !== "string" || !body[key].trim())) {
        throw new InputValidationError(`Payment context field '${key}' must be a nonempty string`);
      }
    }
    if (typeof body.user_id === "string" && body.user_id !== body.user_id.trim()) {
      throw new InputValidationError(
        "Payment context field 'user_id' must not have surrounding whitespace",
      );
    }
    for (const [key, value] of Object.entries(this.values)) {
      if (Object.hasOwn(body, key) && body[key] !== value) {
        throw new InputValidationError(`Payment context conflicts with payload field '${key}'`);
      }
    }
    PaymentInvokeContext.validateCombination({ ...body, ...this.values });
    const additions = Object.entries(this.values).filter(([key]) => !Object.hasOwn(body, key));
    if (!additions.length) return payload;
    // Append only new properties: reserializing the caller's JSON would round large numbers.
    const end = text.lastIndexOf("}");
    const members = additions
      .map(([key, value]) => `${JSON.stringify(key)}:${JSON.stringify(value)}`)
      .join(",");
    return new TextEncoder().encode(
      text.slice(0, end) + (Object.keys(body).length ? "," : "") + members + text.slice(end),
    );
  }

  private static validateCombination(values: Record<string, unknown>): void {
    if (
      values.payment_intent_id !== undefined &&
      (values.payment_instrument_id !== undefined || values.payment_session_id !== undefined)
    ) {
      throw new InputValidationError(
        "Merchant payment intent context cannot be combined with legacy instrument/session context",
      );
    }
  }
}
