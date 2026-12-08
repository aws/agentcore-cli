import { expect, test } from "bun:test";
import { BedrockAgentCoreControlClient } from "@aws-sdk/client-bedrock-agentcore-control";
import { CoreClient } from "../../core";
import { createRootHandler } from "../index";
import { createSilentLogger, TestGlobalConfigAccessor, testIO } from "../../testing";

/** Assert the serialized wire body, not just a type assertion at command.input. */
test("control SDK serializes hooks and newer nested JSON fields without dropping them", async () => {
  const requests: Record<string, unknown>[] = [];
  const client = new BedrockAgentCoreControlClient({
    region: "us-west-2",
    credentials: { accessKeyId: "test", secretAccessKey: "test" },
    requestHandler: {
      handle: async (request: { body: string | Uint8Array }) => {
        requests.push(
          JSON.parse(
            typeof request.body === "string"
              ? request.body
              : new TextDecoder().decode(request.body),
          ),
        );
        return { response: { statusCode: 200, headers: {}, body: Buffer.from("{}") } };
      },
    },
  });
  const unexpected = () => {
    throw new Error("Unexpected AWS client creation");
  };
  const core = new CoreClient({
    createControlClient: () => client,
    createDataClient: unexpected,
    createIamClient: unexpected,
    createLogsClient: unexpected,
    createXrayClient: unexpected,
    createApplicationSignalsClient: unexpected,
    logger: createSilentLogger(),
  });
  const io = testIO();
  const root = createRootHandler(core, {
    io: io.io,
    logger: createSilentLogger(),
    globalConfigAccessor: new TestGlobalConfigAccessor(),
  });
  const hooks = [
    {
      beforeInvocation: {
        name: "guard",
        target: {
          lambda: {
            arn: "arn:aws:lambda:us-west-2:123456789012:function:guard:live",
            timeoutSeconds: 1,
            failureMode: "deny",
          },
        },
      },
    },
  ];
  const tools = [
    {
      type: "remote_mcp",
      name: "mcp",
      config: {
        remoteMcp: {
          url: "https://example.com/mcp",
          outboundAuth: { awsIam: { service: "execute-api", region: "us-west-2" } },
        },
      },
    },
  ];
  const model = {
    openAiModelConfig: {
      modelId: "model",
      apiKeyArn:
        "arn:aws:bedrock-agentcore:us-west-2:123456789012:token-vault/default/apikeycredentialprovider/test",
      apiBase: "https://example.com/v1",
      additionalParams: { reasoning: { effort: "low" } },
    },
  };
  const authorizerConfiguration = {
    customJWTAuthorizer: {
      discoveryUrl: "https://example.com/.well-known/openid-configuration",
      allowedScopes: ["read"],
      advertisedScopeMapping: { read: "api/read" },
    },
  };
  const environment = {
    agentCoreRuntimeEnvironment: {
      filesystemConfigurations: [
        {
          s3BucketMount: {
            bucket: "example",
            mountPath: "/mnt/data",
            prefix: "data/{runtimeSessionId}/",
            s3BucketOwner: "123456789012",
            s3BucketRegion: "us-west-2",
          },
        },
      ],
    },
  };
  try {
    await root.route([
      "node",
      "agentcore",
      "harness",
      "create",
      "--name",
      "Serialization",
      "--execution-role-arn",
      "arn:aws:iam::123456789012:role/test",
      "--hooks",
      JSON.stringify(hooks),
      "--tools",
      JSON.stringify(tools),
      "--model",
      JSON.stringify(model),
      "--authorizer-configuration",
      JSON.stringify(authorizerConfiguration),
      "--environment",
      JSON.stringify(environment),
      "--region",
      "us-west-2",
      "--json",
    ]);
    expect(requests[0]).toMatchObject({
      hooks,
      tools,
      model,
      authorizerConfiguration,
      environment,
    });
    expect(requests[0]!.clientToken).toBeString();
    requests.length = 0;
    await root.route([
      "node",
      "agentcore",
      "harness",
      "update",
      "--id",
      "Serialization-1234567890",
      "--hooks",
      "[]",
      "--region",
      "us-west-2",
      "--json",
    ]);
    expect(requests[0]).toMatchObject({ hooks: [] });
    expect(requests[0]).not.toHaveProperty("model");
  } finally {
    client.destroy();
  }
});
