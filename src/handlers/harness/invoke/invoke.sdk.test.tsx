import { describe, expect, spyOn, test } from "bun:test";
import { Readable } from "node:stream";
import {
  BedrockAgentCoreClient,
  type InvokeHarnessRequest,
} from "@aws-sdk/client-bedrock-agentcore";
import { GetHarnessCommand } from "@aws-sdk/client-bedrock-agentcore-control";
import { HttpResponse, type HttpRequest } from "@smithy/protocol-http";
import { HarnessClient } from "../../../core/harness";
import * as bearer from "../../../core/harnessBearer";
import type { AwsClients, ClientConfig } from "../../../core/types";
import { createRootHandler } from "../../index";
import {
  TestCoreClient,
  TestGlobalConfigAccessor,
  createSilentLogger,
  testIO,
} from "../../../testing";

const ID = "MyHarness-abcdefghij";
const ARN = `arn:aws:bedrock-agentcore:us-west-2:123456789012:harness/${ID}`;
const SESSION = "test-session-1234567890123456789012345";
const TRACE = "00-0123456789abcdef0123456789abcdef-0123456789abcdef-01";

function requestBody(request: HttpRequest): unknown {
  return JSON.parse(
    typeof request.body === "string" ? request.body : new TextDecoder().decode(request.body),
  );
}

// The actual SDK serializes and signs the request. Only its HTTP transport and
// the control-plane lookup are replaced; no modeled input is hand-serialized.
async function invoke(args: string[], jwt: boolean) {
  const wire: HttpRequest[] = [];
  const inputs: InvokeHarnessRequest[] = [];
  const cleanups: (() => void)[] = [];
  function capture(client: BedrockAgentCoreClient) {
    client.middlewareStack.add(
      (next) => async (args) => {
        inputs.push(args.input as InvokeHarnessRequest);
        return next(args);
      },
      { step: "initialize", name: "captureHarnessInput" },
    );
    const handler = client.config.requestHandler;
    const handle = handler.handle.bind(handler);
    const transport = spyOn(handler, "handle").mockImplementation(async (request) => {
      // Resolve the SDK's lazy transport configuration without opening a
      // connection, including on the real CUSTOM_JWT factory path.
      await expect(handle(request, { abortSignal: AbortSignal.abort() })).rejects.toMatchObject({
        name: "AbortError",
      });
      if (!("httpHandlerConfigs" in handler) || typeof handler.httpHandlerConfigs !== "function") {
        throw new Error("Expected the SDK's Node HTTP handler");
      }
      expect(handler.httpHandlerConfigs()).toMatchObject({ socketTimeout: 1_000_000 });
      wire.push(request);
      return {
        response: new HttpResponse({
          statusCode: 200,
          headers: { "content-type": "application/vnd.amazon.eventstream" },
          body: Readable.from([]),
        }),
      };
    });
    cleanups.push(
      () => transport.mockRestore(),
      () => client.destroy(),
    );
    return client;
  }
  const createBearer = bearer.createBearerHarnessClient;
  const bearerFactory = spyOn(bearer, "createBearerHarnessClient").mockImplementation(
    (options, token) => capture(createBearer(options, token)),
  );
  const controlCalls: unknown[] = [];
  const clients = {
    control: () => ({
      send: async (command: GetHarnessCommand) => {
        expect(command).toBeInstanceOf(GetHarnessCommand);
        controlCalls.push(command.input);
        return {
          harness: {
            arn: ARN,
            ...(jwt
              ? {
                  authorizerConfiguration: {
                    customJWTAuthorizer: { discoveryUrl: "https://idp.example.test" },
                  },
                }
              : {}),
          },
        };
      },
    }),
    data: (config: ClientConfig) =>
      capture(
        new BedrockAgentCoreClient({
          ...config,
          credentials: { accessKeyId: "test-access-key", secretAccessKey: "test-secret-key" },
        }),
      ),
  } as unknown as AwsClients;
  const core = { ...new TestCoreClient(), harness: new HarnessClient(clients) };
  const io = testIO({ stdin: "test-bearer-token\n" });
  try {
    const root = createRootHandler(core, {
      io: io.io,
      logger: createSilentLogger(),
      globalConfigAccessor: new TestGlobalConfigAccessor(),
    });
    await root.route([
      "node",
      "agentcore",
      ...args,
      "--session-id",
      SESSION,
      "--region",
      "us-west-2",
      "--json",
      ...(jwt ? ["--bearer-token", "-"] : []),
    ]);
    expect(controlCalls).toEqual([{ harnessId: ID }]);
    expect(wire).toHaveLength(1);
    expect(inputs).toHaveLength(1);
    return { wire: wire[0]!, input: inputs[0]!, output: JSON.parse(io.stdout()) };
  } finally {
    bearerFactory.mockRestore();
    for (const cleanup of cleanups) cleanup();
  }
}

const messages = [
  {
    role: "assistant",
    content: [
      { reasoningContent: { reasoningText: { text: "reasoning", signature: "signature" } } },
      { reasoningContent: { redactedContent: "AP8BAg==" } },
      {
        toolUse: {
          name: "lookup",
          toolUseId: "pending",
          input: { key: "value", array: [true, null, 2] },
          type: "tool_use",
          serverName: "example",
        },
      },
    ],
  },
  {
    role: "user",
    content: [
      {
        toolResult: {
          toolUseId: "pending",
          content: [{ text: "not found" }, { json: { value: null } }],
          status: "error",
          type: "tool_use",
        },
      },
    ],
  },
];
const model = {
  bedrockModelConfig: {
    modelId: "model",
    apiFormat: "responses",
    maxTokens: 20,
    temperature: 0,
    topP: 0.9,
    additionalParams: { reasoning: { effort: "low" } },
  },
};
const tools = [
  {
    type: "inline_function",
    name: "lookup",
    config: {
      inlineFunction: {
        description: "Look up a value",
        inputSchema: { type: "object", properties: { key: { type: "string" } } },
      },
    },
  },
  {
    type: "remote_mcp",
    name: "remote",
    config: {
      remoteMcp: {
        url: "https://mcp.example.test",
        headers: { "x-example": "value" },
        outboundAuth: { awsIam: { service: "execute-api", region: "us-west-2" } },
      },
    },
  },
  { type: "agentcore_browser", config: { agentCoreBrowser: { browserArn: "arn:browser" } } },
  {
    type: "agentcore_code_interpreter",
    config: { agentCoreCodeInterpreter: { codeInterpreterArn: "arn:interpreter" } },
  },
  {
    type: "agentcore_gateway",
    config: {
      agentCoreGateway: {
        gatewayArn: "arn:gateway",
        outboundAuth: {
          oauth: {
            providerArn: "arn:provider",
            scopes: ["read"],
            customParameters: { audience: "tools" },
            grantType: "CLIENT_CREDENTIALS",
            defaultReturnUrl: "https://return.example.test",
          },
        },
      },
    },
  },
];
const skills = [
  { path: "/skills/example" },
  { s3: { uri: "s3://example/skills/" } },
  {
    git: {
      url: "https://git.example.test/repo",
      path: "skills",
      auth: { credentialArn: "arn:credential", username: "user" },
    },
  },
  { awsSkills: { paths: ["core-skills/*"] } },
];

describe("harness invocation SDK boundary", () => {
  test("leaves margin for a 900-second hook even with SDK default socket timeouts enabled", async () => {
    const previous = process.env.AWS_ENABLE_DEFAULT_SOCKET_TIMEOUT_2026;
    process.env.AWS_ENABLE_DEFAULT_SOCKET_TIMEOUT_2026 = "true";
    try {
      for (const jwt of [false, true]) {
        await invoke(["harness", "invoke", "--id", ID, "--prompt", "hi"], jwt);
      }
    } finally {
      if (previous === undefined) delete process.env.AWS_ENABLE_DEFAULT_SOCKET_TIMEOUT_2026;
      else process.env.AWS_ENABLE_DEFAULT_SOCKET_TIMEOUT_2026 = previous;
    }
  });

  for (const jwt of [false, true]) {
    for (const delegated of [false, true]) {
      const prefix = delegated ? ["invoke", "--harness", ARN] : ["harness", "invoke", "--id", ID];
      test(`serializes every override, message block, and header (${jwt ? "JWT" : "IAM"}, delegated=${delegated})`, async () => {
        const { wire, input, output } = await invoke(
          [
            ...prefix,
            "--messages",
            JSON.stringify(messages),
            "--model",
            JSON.stringify(model),
            "--system-prompt-blocks",
            '[{"text":"first"},{"text":"second"}]',
            "--tools",
            JSON.stringify(tools),
            "--skills",
            JSON.stringify(skills),
            "--allowed-tools-json",
            '["lookup","@remote/*"]',
            "--max-iterations",
            "3",
            "--max-tokens",
            "100",
            "--timeout-seconds",
            "120",
            "--actor-id",
            "memory-actor",
            "--user-id",
            "runtime-user",
            "--qualifier",
            "prod",
            "--trace-parent",
            TRACE,
            "--trace-state",
            "vendor=value",
            "--trace-id",
            "Root=1-abcdef12-0123456789abcdef01234567",
            "--baggage",
            "key=value",
          ],
          jwt,
        );
        expect(input).not.toHaveProperty("bearerToken");
        expect(input.messages![0]!.content![1]!.reasoningContent!.redactedContent).toEqual(
          Uint8Array.from([0, 255, 1, 2]),
        );
        expect(wire.query).toEqual({ harnessArn: ARN, qualifier: "prod" });
        expect(wire.headers).toMatchObject({
          "x-amzn-bedrock-agentcore-runtime-session-id": SESSION,
          "x-amzn-bedrock-agentcore-runtime-user-id": "runtime-user",
          traceparent: TRACE,
          tracestate: "vendor=value",
          baggage: "key=value",
          "x-amzn-trace-id": "Root=1-abcdef12-0123456789abcdef01234567",
        });
        expect(wire.headers.authorization ?? wire.headers.Authorization).toMatch(
          jwt ? /^Bearer test-bearer-token$/ : /^AWS4-HMAC-SHA256 /,
        );
        expect(requestBody(wire)).toEqual({
          messages,
          model,
          systemPrompt: [{ text: "first" }, { text: "second" }],
          tools,
          skills,
          allowedTools: ["lookup", "@remote/*"],
          maxIterations: 3,
          maxTokens: 100,
          timeoutSeconds: 120,
          actorId: "memory-actor",
        });
        expect(output).toEqual({ sessionId: SESSION, transcript: [] });
      });

      test(`omitted overrides preserve the legacy wire request (${jwt ? "JWT" : "IAM"}, delegated=${delegated})`, async () => {
        const { wire, output } = await invoke([...prefix, "--prompt", "hello"], jwt);
        expect(requestBody(wire)).toEqual({
          messages: [{ role: "user", content: [{ text: "hello" }] }],
        });
        expect(wire.query).toEqual({ harnessArn: ARN, qualifier: "DEFAULT" });
        for (const name of [
          "traceparent",
          "tracestate",
          "baggage",
          "x-amzn-trace-id",
          "x-amzn-bedrock-agentcore-runtime-user-id",
        ])
          expect(wire.headers).not.toHaveProperty(name);
        expect(output).toEqual({
          sessionId: SESSION,
          transcript: [{ kind: "user", text: "hello" }],
        });
      });
    }
  }

  test.each([
    {
      openAiModelConfig: {
        modelId: "openai",
        apiKeyArn: "arn:key",
        apiBase: "https://model.example.test",
        apiFormat: "responses",
        additionalParams: { store: false },
      },
    },
    {
      geminiModelConfig: {
        modelId: "gemini",
        apiKeyArn: "arn:key",
        topK: 8,
        additionalParams: { thinking_config: { thinking_budget: 128 } },
      },
    },
    {
      liteLlmModelConfig: {
        modelId: "bedrock/native",
        additionalParams: { custom_llm_provider: "bedrock" },
      },
    },
  ])("serializes native provider configuration unchanged: %j", async (native) => {
    const { wire } = await invoke(
      [
        "harness",
        "invoke",
        "--id",
        ID,
        "--prompt",
        "hi",
        "--native-model",
        JSON.stringify(native),
        "--system-prompt-blocks",
        "[]",
        "--allowed-tools-json",
        "[]",
        "--tools",
        "[]",
        "--skills",
        "[]",
      ],
      false,
    );
    expect(requestBody(wire)).toEqual({
      messages: [{ role: "user", content: [{ text: "hi" }] }],
      model: native,
      systemPrompt: [],
      allowedTools: [],
      tools: [],
      skills: [],
    });
  });
});
