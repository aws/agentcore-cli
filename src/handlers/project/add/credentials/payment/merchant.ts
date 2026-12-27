import z from "zod";
import { CredentialNameSchema } from "../../../../../projectSchemas/credential";
import {
  AmazonPayRegionSchema,
  PaymentEnvironmentSchema,
} from "../../../../../projectSchemas/payment";
import { createHandler, flag } from "../../../../../router";
import type { AddProjectResourceConfig } from "../../types";
import { addCredentialToProject, parseExclusiveSecretRef } from "../shared";
import { toAddMerchantPaymentCredentialInput } from "./providers";

const nameFlag = flag("name", "the name of the credential provider", CredentialNameSchema);
const secretFlag = <N extends string>(name: N, description: string) =>
  flag(
    name,
    `${description} (file://path or - for stdin; inline values are rejected)`,
    z.string().optional(),
    { sensitive: true },
  );
const referenceFlag = <N extends string>(name: N) =>
  flag(
    name,
    'external secret reference JSON: {"secretId":"<id-or-arn>","jsonKey":"<key>"}',
    z.string().optional(),
    { sensitive: true },
  );

export function createMerchantPaymentHandlers(config: AddProjectResourceConfig) {
  return [
    createHandler({
      name: "stripe",
      description: "add Stripe credentials to the current project",
      flags: [
        nameFlag,
        secretFlag("restricted-key", "the Stripe restricted key"),
        referenceFlag("restricted-key-secret-reference"),
        flag("publishable-key", "optional Stripe publishable key", z.string().optional()),
      ],
      handle: async (ctx, flags) => {
        await addCredentialToProject(
          ctx,
          config,
          await toAddMerchantPaymentCredentialInput({
            name: flags.name,
            configuration: {
              provider: "Stripe",
              secret: flags["restricted-key"],
              secretRef: parseExclusiveSecretRef(
                "restricted-key-secret-reference",
                flags["restricted-key-secret-reference"],
                "restricted-key",
                flags["restricted-key"],
              ),
              publishableKey: flags["publishable-key"],
            },
            io: config.io,
          }),
        );
      },
    }),
    createHandler({
      name: "paypal",
      description: "add PayPal credentials to the current project",
      flags: [
        nameFlag,
        flag("client-id", "the PayPal REST application client ID", z.string().optional()),
        secretFlag("client-secret", "the PayPal client secret"),
        referenceFlag("client-secret-reference"),
        flag(
          "environment",
          "PayPal environment: SANDBOX or LIVE (no default)",
          PaymentEnvironmentSchema.optional(),
        ),
      ],
      handle: async (ctx, flags) => {
        await addCredentialToProject(
          ctx,
          config,
          await toAddMerchantPaymentCredentialInput({
            name: flags.name,
            configuration: {
              provider: "PayPal",
              secret: flags["client-secret"],
              secretRef: parseExclusiveSecretRef(
                "client-secret-reference",
                flags["client-secret-reference"],
                "client-secret",
                flags["client-secret"],
              ),
              clientId: flags["client-id"],
              environment: flags.environment,
            },
            io: config.io,
          }),
        );
      },
    }),
    createHandler({
      name: "amazon-pay",
      description: "add Amazon Pay credentials to the current project",
      flags: [
        nameFlag,
        flag("merchant-id", "the Amazon Pay merchant ID", z.string().optional()),
        flag("store-id", "the Amazon Pay store ID", z.string().optional()),
        secretFlag("authorization-token", "the Amazon Pay authorization token"),
        referenceFlag("authorization-token-secret-reference"),
        flag(
          "environment",
          "Amazon Pay environment: SANDBOX or LIVE (no default)",
          PaymentEnvironmentSchema.optional(),
        ),
        flag(
          "amazon-pay-region",
          "Amazon Pay merchant region: NA or EU (no default)",
          AmazonPayRegionSchema.optional(),
        ),
      ],
      handle: async (ctx, flags) => {
        await addCredentialToProject(
          ctx,
          config,
          await toAddMerchantPaymentCredentialInput({
            name: flags.name,
            configuration: {
              provider: "AmazonPay",
              secret: flags["authorization-token"],
              secretRef: parseExclusiveSecretRef(
                "authorization-token-secret-reference",
                flags["authorization-token-secret-reference"],
                "authorization-token",
                flags["authorization-token"],
              ),
              merchantId: flags["merchant-id"],
              storeId: flags["store-id"],
              environment: flags.environment,
              amazonPayRegion: flags["amazon-pay-region"],
            },
            io: config.io,
          }),
        );
      },
    }),
  ];
}
