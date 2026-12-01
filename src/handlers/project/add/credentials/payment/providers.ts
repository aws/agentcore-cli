import z from "zod";
import { InputValidationError } from "../../../../../errors";
import { SourceResolver, type AppIO } from "../../../../../io";
import {
  CredentialNameSchema,
  SecretReferenceSchema,
  credentialEnvVarName,
} from "../../../../../projectSchemas/credential";
import {
  AmazonPayRegionSchema,
  PaymentEnvironmentSchema,
} from "../../../../../projectSchemas/payment";
import type { AddCredentialInput } from "../shared";

const identifier = z.string().trim().min(1);
const secretSource = z
  .string()
  .refine(
    (value) => value === "-" || (value.startsWith("file://") && value.length > 7),
    "Secret values must come from file://<path> or '-' for stdin",
  );
const sources = { secret: secretSource.optional(), secretRef: SecretReferenceSchema.optional() };

/** Shared by command adapters; values are saved only in .env.local. */
export const MerchantPaymentInputSchema = z
  .discriminatedUnion("provider", [
    z
      .object({
        provider: z.literal("Stripe"),
        ...sources,
        publishableKey: z
          .string()
          .regex(/^pk_(test|live)_\S+$/)
          .optional(),
      })
      .strict(),
    z
      .object({
        provider: z.literal("PayPal"),
        ...sources,
        clientId: identifier.optional(),
        environment: PaymentEnvironmentSchema.optional(),
      })
      .strict(),
    z
      .object({
        provider: z.literal("AmazonPay"),
        ...sources,
        merchantId: identifier.optional(),
        storeId: identifier.optional(),
        environment: PaymentEnvironmentSchema.optional(),
        amazonPayRegion: AmazonPayRegionSchema.optional(),
      })
      .strict(),
  ])
  .superRefine((input, ctx) => {
    if (input.secret !== undefined && input.secretRef !== undefined) {
      ctx.addIssue({ code: "custom", message: "secret and secretRef are mutually exclusive" });
    }
  });
export type MerchantPaymentInput = z.infer<typeof MerchantPaymentInputSchema>;

const secretFlags = {
  Stripe: "restricted-key",
  PayPal: "client-secret",
  AmazonPay: "authorization-token",
} satisfies Record<MerchantPaymentInput["provider"], string>;

/** Resolve sensitive sources only after validating the whole provider configuration. */
export async function toAddMerchantPaymentCredentialInput(input: {
  name: string;
  configuration: unknown;
  io?: Pick<AppIO, "stdin">;
  resolver?: SourceResolver;
}): Promise<AddCredentialInput> {
  const nameResult = CredentialNameSchema.safeParse(input.name);
  const result = MerchantPaymentInputSchema.safeParse(input.configuration);
  if (!nameResult.success) throw new InputValidationError("Invalid payment credential name");
  if (!result.success) {
    // Zod's full error includes input values; diagnostics name fields, never material.
    throw new InputValidationError(
      `Invalid payment configuration: ${result.error.issues
        .map((issue) => (issue.path.length ? issue.path.join(".") : issue.message))
        .join(", ")}`,
    );
  }
  const configuration = result.data;
  const resolver = input.resolver ?? new SourceResolver({ stdin: input.io?.stdin });
  const secret = await resolver.resolveSecret(
    secretFlags[configuration.provider],
    configuration.secret,
  );
  if (secret !== undefined && !secret.trim()) {
    throw new InputValidationError("Payment credential secret must not be empty");
  }
  if (configuration.provider === "Stripe" && secret !== undefined) {
    if (!/^rk_(test|live)_\S+$/.test(secret)) {
      throw new InputValidationError("Stripe requires a restricted key (rk_test_ or rk_live_)");
    }
    if (
      configuration.publishableKey &&
      configuration.publishableKey.split("_")[1] !== secret.split("_")[1]
    ) {
      throw new InputValidationError("Stripe restricted and publishable key modes must match");
    }
  }
  const fields: [string, string | undefined][] = [];
  switch (configuration.provider) {
    case "Stripe":
      if (!configuration.secretRef) fields.push(["_RESTRICTED_KEY", secret]);
      if (configuration.publishableKey !== undefined) {
        fields.push(["_PUBLISHABLE_KEY", configuration.publishableKey]);
      }
      break;
    case "PayPal":
      fields.push(
        ["_CLIENT_ID", configuration.clientId],
        ["_ENVIRONMENT", configuration.environment],
      );
      if (!configuration.secretRef) fields.push(["_CLIENT_SECRET", secret]);
      break;
    case "AmazonPay":
      fields.push(
        ["_MERCHANT_ID", configuration.merchantId],
        ["_STORE_ID", configuration.storeId],
        ["_ENVIRONMENT", configuration.environment],
        ["_AMAZON_PAY_REGION", configuration.amazonPayRegion],
      );
      if (!configuration.secretRef) fields.push(["_AUTHORIZATION_TOKEN", secret]);
      break;
  }
  return {
    resourceConfig: {
      authorizerType: "PaymentCredentialProvider",
      name: input.name,
      provider: configuration.provider,
      ...(configuration.secretRef && { secretRef: configuration.secretRef }),
    },
    envEntries: fields.map(([suffix, value]) => ({
      key: credentialEnvVarName(input.name, suffix),
      value,
      comment: `${configuration.provider} ${suffix.slice(1).toLowerCase().replaceAll("_", " ")} for payment credential provider '${input.name}' (set before deploy)`,
    })),
  };
}
