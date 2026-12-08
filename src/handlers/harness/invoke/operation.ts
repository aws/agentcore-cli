import type { HarnessHookEvent, HarnessMessage } from "@aws-sdk/client-bedrock-agentcore";
import type { HarnessInvocationOverrides } from "./options";
import type { CoreOptions } from "../../../core/types";
import { AgentCoreCLIError } from "../../../errors";
import type { CoreHarnessClient } from "../types";
import { resolveHarnessArn } from "../request";
import { applyEvent, finishTurn, newSessionId, newTurn, type TranscriptItem } from "./transcript";

export type HarnessInvokeResult = {
  sessionId: string;
  stopReason?: string;
  usage?: ReturnType<typeof newTurn>["usage"];
  latencyMs?: number;
  transcript: TranscriptItem[];
  hookEvents?: HarnessHookEvent[];
  /** The SDK can throw a modeled error after yielding terminal hook events. */
  error?: { name: string; message: string };
};

export async function invokeHarnessTurn(
  client: CoreHarnessClient,
  input: {
    harnessId: string;
    overrides?: HarnessInvocationOverrides;
    qualifier?: string;
    sessionId?: string;
    userId?: string;
    bearerToken?: string;
  } & ({ prompt: string; messages?: never } | { messages: HarnessMessage[]; prompt?: never }),
  options: CoreOptions,
  signal?: AbortSignal,
): Promise<HarnessInvokeResult> {
  const detail = await client.getHarness(input.harnessId, options);
  const harnessArn = resolveHarnessArn(detail, input.bearerToken);
  const sessionId = input.sessionId ?? newSessionId();
  const response = await client.invokeHarness(
    {
      ...input.overrides,
      harnessArn,
      qualifier: input.qualifier ?? "DEFAULT",
      runtimeSessionId: sessionId,
      runtimeUserId: input.userId,
      messages: input.messages ?? [{ role: "user", content: [{ text: input.prompt! }] }],
      bearerToken: input.bearerToken,
    },
    options,
    signal,
  );

  const turn = newTurn();
  const hookEvents: HarnessHookEvent[] = [];
  // A terminal messageStop is not stream closure: after_invocation hooks can
  // follow it, or appear on error paths without any messageStop at all.
  let streamError: HarnessInvokeResult["error"];
  try {
    for await (const event of response.stream ?? []) {
      if (event.hookEvent) hookEvents.push(event.hookEvent);
      applyEvent(turn, event);
    }
  } catch (error) {
    if (signal?.aborted || (error instanceof Error && error.name === "AbortError")) throw error;
    // Modeled event-stream exceptions are thrown by the real SDK, not yielded
    // as union members. Preserve the events already consumed without turning
    // the failed invocation into a successful inline-function handoff.
    const failure = AgentCoreCLIError.fromError(error);
    streamError = {
      name: error instanceof Error ? error.name : failure.name,
      message: failure.message,
    };
    turn.items.push({ kind: "error", message: failure.message });
  }
  finishTurn(turn);

  return {
    sessionId,
    stopReason: turn.stopReason,
    usage: turn.usage,
    latencyMs: turn.latencyMs,
    transcript:
      input.prompt === undefined
        ? turn.items
        : [{ kind: "user", text: input.prompt }, ...turn.items],
    ...(hookEvents.length > 0 ? { hookEvents } : {}),
    ...(streamError ? { error: streamError } : {}),
  };
}
