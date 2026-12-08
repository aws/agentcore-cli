import z from "zod";
import type { InvokeHarnessRequest } from "@aws-sdk/client-bedrock-agentcore";
import { InputValidationError, SourceResolutionError } from "../../../errors";
import { SourceResolver } from "../../../io";
import { flag, type FlagsOf } from "../../../router";
import { assertMutuallyExclusiveFlags } from "../../utils";
import { toHarnessGatewayModel } from "../liteLlmGateway";
import { parameterHelp } from "../parameterHelp";
import {
  allowedToolsSchema,
  messagesSchema,
  modelSchema,
  skillsSchema,
  systemPromptSchema,
  toolsSchema,
} from "./schemas";

export type HarnessInvocationOverrides = Pick<
  InvokeHarnessRequest,
  | "model"
  | "systemPrompt"
  | "tools"
  | "skills"
  | "allowedTools"
  | "maxIterations"
  | "maxTokens"
  | "timeoutSeconds"
  | "actorId"
  | "traceParent"
  | "traceState"
  | "traceId"
  | "baggage"
>;

const jsonSource = z.string().optional();

export class HarnessInvocationOptions {
  static readonly flags = [
    flag(
      "messages",
      "ordered HarnessMessage[] (inline JSON or file://; exclusive with --prompt)",
      jsonSource,
      {
        help: parameterHelp.messages,
      },
    ),
    flag("model", "invocation model (JSON or file://; LiteLLM uses gateway rules)", jsonSource, {
      help: parameterHelp.model,
    }),
    flag(
      "native-model",
      "native API model configuration (JSON or file://; exclusive with --model)",
      jsonSource,
      {
        help: parameterHelp.nativeModel,
      },
    ),
    flag("system-prompt", "system prompt text for this invocation", z.string().optional()),
    flag(
      "system-prompt-blocks",
      "system content blocks (JSON or file://; exclusive with --system-prompt)",
      jsonSource,
      { help: parameterHelp.systemPromptBlocks },
    ),
    flag("tools", "invocation tools (HarnessTool[] JSON or file://)", jsonSource, {
      help: parameterHelp.tools,
    }),
    flag("skills", "invocation skills (HarnessSkill[] JSON or file://)", jsonSource, {
      help: parameterHelp.skills,
    }),
    flag(
      "allowed-tools",
      "invocation tool allowlist patterns (repeatable)",
      z.array(z.string()).optional(),
    ),
    flag(
      "allowed-tools-json",
      "tool allowlist (JSON or file://); use [] to allow no tools",
      jsonSource,
      {
        help: parameterHelp.allowedToolsJson,
      },
    ),
    flag(
      "max-iterations",
      "maximum agent loop iterations for this invocation",
      z.number().int().optional(),
    ),
    flag(
      "max-tokens",
      "maximum model output tokens per iteration for this invocation",
      z.number().int().optional(),
    ),
    flag(
      "timeout-seconds",
      "maximum agent loop duration in seconds for this invocation",
      z.number().int().optional(),
    ),
    flag(
      "actor-id",
      "memory actor ID (separate from the runtime --user-id)",
      z.string().optional(),
    ),
    flag("trace-id", "the X-Ray trace ID", z.string().optional()),
    flag("trace-parent", "the W3C trace parent", z.string().optional()),
    flag("trace-state", "the W3C trace state", z.string().optional()),
    flag("baggage", "the W3C baggage", z.string().optional()),
  ] as const;

  static assertInput(
    flags: FlagsOf<typeof HarnessInvocationOptions.flags> & { prompt?: string },
  ): void {
    assertMutuallyExclusiveFlags(flags, ["prompt", "messages"]);
    assertMutuallyExclusiveFlags(flags, ["model", "native-model"]);
    assertMutuallyExclusiveFlags(flags, ["system-prompt", "system-prompt-blocks"]);
    assertMutuallyExclusiveFlags(flags, ["allowed-tools", "allowed-tools-json"]);
    if (flags.prompt === undefined && flags.messages === undefined) {
      const supplied = this.flags.find(({ name }) => flags[name] !== undefined);
      if (supplied) {
        throw new InputValidationError(
          `--${supplied.name} requires --prompt or --messages; invocation overrides are not used by interactive chat`,
        );
      }
    }
  }

  static async resolve(flags: FlagsOf<typeof HarnessInvocationOptions.flags>): Promise<{
    messages?: InvokeHarnessRequest["messages"];
    overrides: HarnessInvocationOverrides;
  }> {
    // JSON sources intentionally do not support stdin. Bearer-token input can
    // own stdin without competing readers or accidentally consuming a secret.
    const source = new SourceResolver({});
    async function parse<S extends z.ZodType>(
      name: string,
      value: string | undefined,
      schema: S,
    ): Promise<z.output<S> | undefined> {
      if (value === undefined) return undefined;
      try {
        const text = await source.resolveText(name, value);
        let data: unknown;
        try {
          data = JSON.parse(text);
        } catch {
          throw new InputValidationError(`--${name} must contain valid JSON`);
        }
        const result = schema.safeParse(data);
        if (!result.success)
          throw new InputValidationError(`Invalid --${name}: ${z.prettifyError(result.error)}`);
        return result.data;
      } catch (error) {
        if (error instanceof SourceResolutionError)
          throw new InputValidationError(error.message, { cause: error });
        throw error;
      }
    }
    const model =
      flags["native-model"] !== undefined
        ? await parse("native-model", flags["native-model"], modelSchema)
        : toHarnessGatewayModel(await parse("model", flags.model, modelSchema));
    return {
      messages: await parse("messages", flags.messages, messagesSchema),
      overrides: {
        model,
        systemPrompt:
          flags["system-prompt"] !== undefined
            ? [{ text: flags["system-prompt"] }]
            : await parse(
                "system-prompt-blocks",
                flags["system-prompt-blocks"],
                systemPromptSchema,
              ),
        tools: await parse("tools", flags.tools, toolsSchema),
        skills: await parse("skills", flags.skills, skillsSchema),
        allowedTools:
          flags["allowed-tools"] ??
          (await parse("allowed-tools-json", flags["allowed-tools-json"], allowedToolsSchema)),
        maxIterations: flags["max-iterations"],
        maxTokens: flags["max-tokens"],
        timeoutSeconds: flags["timeout-seconds"],
        actorId: flags["actor-id"],
        traceParent: flags["trace-parent"],
        traceState: flags["trace-state"],
        traceId: flags["trace-id"],
        baggage: flags.baggage,
      },
    };
  }
}
