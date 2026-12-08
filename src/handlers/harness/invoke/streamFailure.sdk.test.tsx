import { expect, test, spyOn } from "bun:test";
import { Readable } from "node:stream";
import { BedrockAgentCoreClient, InvokeHarnessCommand } from "@aws-sdk/client-bedrock-agentcore";
import { EventStreamCodec } from "@smithy/eventstream-codec";
import type { GetHarnessResponse } from "@aws-sdk/client-bedrock-agentcore-control";
import { HttpResponse } from "@smithy/protocol-http";
import { createRootHandler } from "../../index";
import { SilentCLIError } from "../../../errors";
import {
  TestCoreClient,
  TestGlobalConfigAccessor,
  createSilentLogger,
  testIO,
} from "../../../testing";

// Modeled stream exceptions are thrown by SDK decoding, not yielded as union
// members. This reproduces the live failure after terminal hook notifications.
test.each([false, true])(
  "retains real SDK hook events before an iterator error (messageStop=%s)",
  async (withStop) => {
    const codec = new EventStreamCodec(
      (bytes) => new TextDecoder().decode(bytes),
      (text) => new TextEncoder().encode(text),
    );
    function event(type: string, body: unknown, exception = false) {
      return codec.encode({
        headers: {
          ":message-type": { type: "string", value: exception ? "exception" : "event" },
          [exception ? ":exception-type" : ":event-type"]: { type: "string", value: type },
          ":content-type": { type: "string", value: "application/json" },
        },
        body: new TextEncoder().encode(JSON.stringify(body)),
      });
    }
    const hook = { hookEventId: "after-id", name: "audit", type: "after_invocation" };
    const client = new BedrockAgentCoreClient({
      region: "us-west-2",
      credentials: { accessKeyId: "test", secretAccessKey: "test" },
      requestHandler: {
        handle: async () => ({
          response: new HttpResponse({
            statusCode: 200,
            headers: { "content-type": "application/vnd.amazon.eventstream" },
            body: Readable.from([
              ...(withStop ? [event("messageStop", { stopReason: "tool_result" })] : []),
              event("hookEvent", hook),
              event(
                "runtimeClientError",
                { message: "content_type=<json_> | unsupported type" },
                true,
              ),
            ]),
          }),
        }),
      },
    });
    const core = new TestCoreClient();
    core.harness.setGetResponse({
      harness: { arn: "arn:aws:bedrock-agentcore:us-west-2:123456789012:harness/Test-abcdefghij" },
    } as unknown as GetHarnessResponse);
    const invoke = spyOn(core.harness, "invokeHarness").mockImplementation((request) =>
      client.send(new InvokeHarnessCommand(request)),
    );
    const io = testIO();
    const root = createRootHandler(core, {
      io: io.io,
      logger: createSilentLogger(),
      globalConfigAccessor: new TestGlobalConfigAccessor(),
    });
    try {
      await expect(
        root.route([
          "node",
          "agentcore",
          "harness",
          "invoke",
          "--id",
          "Test-abcdefghij",
          "--prompt",
          "test",
          "--region",
          "us-west-2",
          "--json",
        ]),
      ).rejects.toBeInstanceOf(SilentCLIError);
      expect(JSON.parse(io.stdout())).toMatchObject({
        hookEvents: [hook],
        error: { name: "RuntimeClientError", message: "content_type=<json_> | unsupported type" },
        ...(withStop ? { stopReason: "tool_result" } : {}),
      });
      expect(io.stderr()).toBe("");
    } finally {
      invoke.mockRestore();
      client.destroy();
    }
  },
);
