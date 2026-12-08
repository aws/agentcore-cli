import z from "zod";
import type { HarnessModelConfiguration } from "@aws-sdk/client-bedrock-agentcore-control";
import { flag } from "../../router";
import { SourceResolver } from "../../io/source";
import { HarnessHooksSchema } from "../../projectSchemas/harness";
import { assertMutuallyExclusiveFlags, parseJsonFlag, parseJsonFlagWithSchema } from "../utils";
import { toHarnessGatewayModel } from "./liteLlmGateway";
import { modelSchema } from "./invoke/schemas";
import { parameterHelp } from "./parameterHelp";

export const harnessClientTokenFlag = () =>
  flag(
    "client-token",
    "idempotency token (the SDK generates one when omitted)",
    z
      .string()
      .min(33)
      .max(256)
      .regex(/^[a-zA-Z0-9](-*[a-zA-Z0-9]){0,256}$/)
      .optional(),
  );

/** Hook configuration has replacement semantics, not an optionalValue wrapper. */
export class HarnessMutationOptions {
  static readonly flags = [
    flag("model", "model configuration (JSON HarnessModelConfiguration)", z.string().optional(), {
      help: parameterHelp.model,
    }),
    flag("hooks", "lifecycle hooks (JSON HarnessHook[] or file://path)", z.string().optional(), {
      help: parameterHelp.hooks,
    }),
    harnessClientTokenFlag(),
    flag(
      "native-model",
      "native API model configuration (JSON or file://path)",
      z.string().optional(),
      {
        help: parameterHelp.nativeModel,
      },
    ),
  ] as const;

  static async resolve(flags: {
    hooks?: string;
    "client-token"?: string;
    model?: string;
    "native-model"?: string;
  }) {
    assertMutuallyExclusiveFlags(flags, ["model", "native-model"]);
    const source = new SourceResolver({});
    const raw = await source.resolveText("hooks", flags.hooks);
    const nativeModel = parseJsonFlagWithSchema(
      "native-model",
      await source.resolveText("native-model", flags["native-model"]),
      modelSchema,
    );
    return {
      model:
        nativeModel ??
        toHarnessGatewayModel(parseJsonFlag<HarnessModelConfiguration>("model", flags.model)),
      hooks: parseJsonFlagWithSchema("hooks", raw, HarnessHooksSchema),
      clientToken: flags["client-token"],
    };
  }
}
