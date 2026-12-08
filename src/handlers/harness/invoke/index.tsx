import z from "zod";
import { createHandler, flag, PathKey } from "../../../router";
import type { AppIO } from "../../../io";
import type { Core } from "../../types.tsx";
import { coreOptsFromCtx } from "../../utils.tsx";
import { JsonKey } from "../../keys.tsx";
import { JsonRendererKey, renderTuiAt } from "../../../tui";
import { runWithProgress } from "../../../tui/progress";
import { InputValidationError, SilentCLIError } from "../../../errors";
import { invokeHarnessTurn } from "./operation.ts";
import { HarnessInvokeLaunchContextKey } from "./launchContext";
import { resolveHarnessBearerToken } from "../request";
import { HarnessInvocationOptions } from "./options";

export const invokeHarnessFlags = [
  flag("id", "the ID of the harness", z.string().min(1).max(51)),
  flag("prompt", "the message to send to the harness", z.string().optional()),
  ...HarnessInvocationOptions.flags,
  flag(
    "user-id",
    "the end-user ID for user-scoped AgentCore Identity credentials",
    z.string().optional(),
  ),
  flag(
    "session-id",
    "the Runtime session ID to continue (33-100 characters)",
    z.string().min(33).max(100).optional(),
  ),
  flag(
    "qualifier",
    "the harness endpoint qualifier to invoke (default DEFAULT)",
    z.string().optional(),
  ),
  flag("bearer-token", "the CUSTOM_JWT bearer token", z.string().optional(), {
    sensitive: true,
  }),
] as const;

export const createInvokeHarnessHandler = (core: Core, io: AppIO) =>
  createHandler({
    name: "invoke",
    description: "invoke a harness",
    flags: invokeHarnessFlags,
    handle: async (ctx, flags) => {
      HarnessInvocationOptions.assertInput(flags);
      // Only the existing chat options may launch the TUI without input.
      if (flags["prompt"] === undefined && flags["messages"] === undefined) {
        if (flags["bearer-token"] !== undefined) {
          throw new InputValidationError("--bearer-token requires --prompt or --messages");
        }
        if (ctx.require(JsonKey)) {
          throw new InputValidationError("required option --prompt or --messages not specified");
        }
        let path = `${ctx.require(PathKey)}/${flags["id"]}`;
        if (flags["session-id"]) path += `/${flags["session-id"]}`;
        if (flags["qualifier"]) path += `?qualifier=${encodeURIComponent(flags["qualifier"])}`;
        await renderTuiAt(
          path,
          ctx.withValue(HarnessInvokeLaunchContextKey, {
            harnessId: flags["id"],
            userId: flags["user-id"],
          }),
          core,
          io,
        );
        return;
      }

      const opts = coreOptsFromCtx(ctx);
      const { messages, overrides } = await HarnessInvocationOptions.resolve(flags);
      const bearerToken = await resolveHarnessBearerToken(flags["bearer-token"], io.stdin);
      const invoke = () =>
        invokeHarnessTurn(
          core.harness,
          {
            harnessId: flags["id"],
            ...(messages !== undefined ? { messages } : { prompt: flags["prompt"]! }),
            overrides,
            qualifier: flags["qualifier"] ?? "DEFAULT",
            sessionId: flags["session-id"],
            userId: flags["user-id"],
            bearerToken,
          },
          opts,
        );
      const result = await runWithProgress(invoke, {
        io,
        label: "Invoking harness...",
        interactive: !ctx.require(JsonKey),
      });
      ctx.require(JsonRendererKey).renderJson(result);
      if (result.error) {
        throw new SilentCLIError(result.error.message, { source: "service", exitCode: 1 });
      }
    },
  });

export { HarnessInvokeScreen } from "./screen.tsx";
