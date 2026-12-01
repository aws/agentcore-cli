import z from "zod";
import type { AppIO } from "../../../../../io";
import {
  LegacyPaymentProviderSchema,
  type LegacyPaymentProvider,
} from "../../../../../projectSchemas/payment";
import { CommandKey, createHandler, flag, Router, type Middleware } from "../../../../../router";
import { InputValidationError } from "../../../../../errors";
import { CredentialNameSchema } from "../../../../../projectSchemas/credential";
import { attributeName } from "../../../../../router/flags";
import { createMerchantPaymentHandlers } from "./merchant";
import type { AddProjectResourceConfig } from "../../types";
import { addCredentialToProject, type AddCredentialInput } from "../shared";
import {
  paymentCredentialInputFlags,
  resolvePaymentCredentialEnvEntries,
  type PaymentCredentialInputFlags,
} from "./input";

export type PaymentCredentialInput = {
  name: string;
  provider: LegacyPaymentProvider;
  flags: PaymentCredentialInputFlags;
  io?: Pick<AppIO, "stdin">;
};

export async function toAddPaymentCredentialInput(
  input: PaymentCredentialInput,
): Promise<AddCredentialInput> {
  return {
    resourceConfig: {
      authorizerType: "PaymentCredentialProvider",
      name: input.name,
      provider: input.provider,
    },
    envEntries: await resolvePaymentCredentialEnvEntries(input),
  };
}

const createLegacyPaymentCredentialHandler = (config: AddProjectResourceConfig) =>
  createHandler({
    name: "payment",
    description: "add a payment credential provider to the current project",
    flags: [
      flag("name", "the name of the credential provider", z.string().min(1)),
      flag(
        "provider",
        "the payment provider: CoinbaseCDP or StripePrivy",
        LegacyPaymentProviderSchema,
      ),
      ...paymentCredentialInputFlags,
    ],
    middlewares: [
      ((handler) => ({
        name: () => handler.name(),
        description: () => handler.description(),
        flags: () => handler.flags(),
        arguments: () => handler.arguments(),
        children: () => handler.children(),
        doesSupportTui: () => handler.doesSupportTui(),
        handle: async (ctx, flags, args) => {
          const command = ctx.require(CommandKey);
          if (
            handler
              .flags()
              .every((item) => command.getOptionValueSource(attributeName(item.name)) !== "cli")
          ) {
            config.io.stderr.write(command.helpInformation());
            throw new InputValidationError(
              "Choose a payment provider subcommand, or supply legacy --name and --provider",
            );
          }
          await handler.handle(ctx, flags, args);
        },
      })) satisfies Middleware,
    ],
    handle: async (ctx, flags) => {
      await addCredentialToProject(
        ctx,
        config,
        await toAddPaymentCredentialInput({
          name: flags.name,
          provider: flags.provider,
          flags,
          io: config.io,
        }),
      );
    },
  });

export function createAddPaymentCredentialHandler(config: AddProjectResourceConfig): Router {
  const router = new Router("payment", "add a payment credential provider to the current project")
    .defaultLeaf(createLegacyPaymentCredentialHandler(config))
    .supportedTuiCommands();
  for (const handler of createMerchantPaymentHandlers(config)) router.handler(handler);
  for (const [name, provider, fields] of [
    ["coinbase-cdp", "CoinbaseCDP", ["api-key-id", "api-key-secret", "wallet-secret"]],
    [
      "stripe-privy",
      "StripePrivy",
      ["app-id", "app-secret", "authorization-private-key", "authorization-id"],
    ],
  ] as const) {
    router.handler(
      createHandler({
        name,
        description: `add ${provider} credentials to the current project`,
        flags: [
          flag("name", "the name of the credential provider", CredentialNameSchema),
          ...paymentCredentialInputFlags.filter((item) =>
            (fields as readonly string[]).includes(item.name),
          ),
        ],
        handle: async (ctx, flags) => {
          await addCredentialToProject(
            ctx,
            config,
            await toAddPaymentCredentialInput({ name: flags.name, provider, flags, io: config.io }),
          );
        },
      }),
    );
  }
  return router;
}
