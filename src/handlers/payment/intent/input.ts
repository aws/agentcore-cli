import z from "zod";
import { InputValidationError } from "../../../errors";
import { SourceResolver, type AppIO } from "../../../io";
import { flag, type FlagsOf } from "../../../router";
import { parseJsonObjectFlag } from "../../utils";

const nonempty = z.string().trim().min(1);
export class PaymentIntentScope {
  static readonly flags = [
    flag("manager-id", "the parent payment manager ID", nonempty),
    flag(
      "user-id",
      "the application buyer ID (required independently of Runtime identity)",
      nonempty,
    ),
    flag("agent-name", "optional agent observability label", nonempty.optional()),
  ] as const;
  static fromFlags(flags: FlagsOf<typeof PaymentIntentScope.flags>) {
    return {
      managerId: flags["manager-id"],
      userId: flags["user-id"],
      ...(flags["agent-name"] !== undefined && { agentName: flags["agent-name"] }),
    };
  }
}
export const intentIdFlag = flag("intent-id", "the payment intent ID", nonempty);
// The service's clientToken shape; checked locally so a bad token fails before any request.
export const ClientTokenSchema = z
  .string()
  .regex(/^[A-Za-z0-9-]{33,256}$/, "must be 33-256 letters, digits or hyphens");
export const optionalClientTokenFlag = flag(
  "client-token",
  "idempotency token (33-256 letters, digits or hyphens); reuse for the same operation",
  ClientTokenSchema.optional(),
  { sensitive: true },
);
export const PaymentIntentAmountSchema = z.strictObject({
  value: z
    .string()
    .max(40)
    .regex(/^-?(0|[1-9][0-9]{0,17})(\.[0-9]{1,18})?$/),
  currency: z.enum(["USD", "EUR"]),
});
export const CheckoutDetailsSchema = z.strictObject({
  totalAmount: PaymentIntentAmountSchema,
  merchant: z.strictObject({
    name: z.string().min(1).max(256),
    website: z.string().min(1).max(2048).optional(),
  }),
  lineItems: z
    .array(
      z.strictObject({
        sku: z.string().min(1).max(256),
        quantity: z.number().int().positive(),
        amount: PaymentIntentAmountSchema,
      }),
    )
    .max(100)
    .optional(),
  amountBreakdown: z
    .strictObject({
      shipping: PaymentIntentAmountSchema.optional(),
      tax: PaymentIntentAmountSchema.optional(),
      discount: PaymentIntentAmountSchema.optional(),
    })
    .optional(),
  amountMode: z.enum(["EXACT", "UPTO"]).optional(),
  returnUrl: z.string().min(1).max(2048).optional(),
  referenceId: z.string().min(1).max(127).optional(),
});

// SourceResolver owns file/stdin handling; discard parse/source causes which may contain customer data.
export class PaymentIntentSources {
  private readonly resolver: SourceResolver;
  constructor(io: Pick<AppIO, "stdin">) {
    this.resolver = new SourceResolver({ stdin: io.stdin });
  }
  async json<T>(name: string, source: string, schema: z.ZodType<T>): Promise<T> {
    try {
      const text = await this.resolver.resolveText(name, source);
      const parsed = parseJsonObjectFlag(name, text);
      const result = schema.safeParse(parsed);
      if (result.success) return result.data;
    } catch {
      /* Sensitive source/JSON details must not enter error causes or logs. */
    }
    throw new InputValidationError(
      `Invalid --${name}: supply a valid JSON object with the documented fields`,
    );
  }
  async callback(source: string | undefined): Promise<string | undefined> {
    if (source === undefined) return undefined;
    if (source !== "-" && !source.startsWith("file://")) {
      throw new InputValidationError(
        "--partner-callback-result must come from file://<path> or '-' for stdin",
      );
    }
    try {
      const value = await this.resolver.resolveText("partner-callback-result", source);
      if (value.trim()) return value;
    } catch {
      /* Do not include file contents or parsing causes. */
    }
    throw new InputValidationError(
      "Invalid --partner-callback-result: supply a nonempty UTF-8 file or stdin value",
    );
  }
}
