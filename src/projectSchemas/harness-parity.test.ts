import { describe, expect, it } from "bun:test";
import { HarnessHooksSchema, HarnessYamlSchema, encodeHarnessYaml } from "./harness";
import { parse, stringify } from "yaml";

const lambdaArn = "arn:aws:lambda:us-west-2:123456789012:function:guard:live";
const targets = [
  { lambda: { arn: lambdaArn } },
  { sns: { arn: "arn:aws:sns:us-west-2:123456789012:audit" } },
  { eventBridge: { arn: "arn:aws:events:us-west-2:123456789012:event-bus/audit" } },
];
const phases = ["beforeInvocation", "afterInvocation", "beforeToolCall", "afterToolCall"];
const minimal = { name: "agent", model: { bedrockModelConfig: { modelId: "model" } } };

describe("Harness persistent API parity", () => {
  it("retains every phase and target without adding Lambda defaults", () => {
    for (const phase of phases)
      for (const target of targets) {
        const hooks = [{ [phase]: { name: "check", target } }];
        expect<unknown>(HarnessHooksSchema.parse(hooks)).toEqual(hooks);
        expect<unknown>(HarnessYamlSchema.parse({ ...minimal, hooks }).hooks).toEqual(hooks);
      }
    expect(HarnessYamlSchema.parse(minimal).hooks).toBeUndefined();
    expect(HarnessYamlSchema.parse({ ...minimal, hooks: [] }).hooks).toEqual([]);
  });

  it("rejects ambiguous unions, invalid Lambda settings, limits, and duplicate names across phases", () => {
    const config = { name: "same", target: targets[0] };
    const invalid = [
      [{}],
      [{ beforeInvocation: config, afterInvocation: config }],
      [{ beforeInvocation: { ...config, target: {} } }],
      [{ beforeInvocation: { ...config, target: { ...targets[0], ...targets[1] } } }],
      [{ beforeInvocation: { ...config, unknown: true } }],
      [{ beforeInvocation: config }, { afterToolCall: config }],
      Array.from({ length: 21 }, (_, i) => ({ beforeInvocation: { ...config, name: "h" + i } })),
      ...["", "bad name", "x".repeat(65)].map((name) => [
        { beforeInvocation: { ...config, name } },
      ]),
      ...[
        { timeoutSeconds: 0 },
        { timeoutSeconds: 901 },
        { timeoutSeconds: 1.5 },
        { failureMode: "DENY" },
        { arn: "not-an-arn" },
      ].map((settings) => [
        { beforeInvocation: { ...config, target: { lambda: { arn: lambdaArn, ...settings } } } },
      ]),
    ];
    for (const hooks of invalid) expect(HarnessHooksSchema.safeParse(hooks).success).toBe(false);
    expect(() =>
      HarnessHooksSchema.parse([{ beforeInvocation: config }, { afterToolCall: config }]),
    ).toThrow("Duplicate hook name: same");
    for (const timeoutSeconds of [1, 900])
      for (const failureMode of ["allow", "deny"] as const) {
        const hooks = [
          {
            beforeToolCall: {
              name: "policy",
              target: { lambda: { arn: lambdaArn, timeoutSeconds, failureMode } },
            },
          },
        ];
        expect(HarnessHooksSchema.parse(hooks)).toEqual(hooks);
      }
    expect(
      HarnessHooksSchema.parse(
        Array.from({ length: 20 }, (_, i) => ({ beforeInvocation: { ...config, name: "h" + i } })),
      ),
    ).toHaveLength(20);
  });

  it("retains model options, remote MCP SigV4, and advertised OAuth scopes", () => {
    for (const provider of [
      "bedrockModelConfig",
      "openAiModelConfig",
      "geminiModelConfig",
      "liteLlmModelConfig",
    ]) {
      const model = {
        modelId: "model",
        ...(provider !== "bedrockModelConfig" && { apiKeyArn: "arn:key" }),
        additionalParams: { lower_case: { preserveKeys: true } },
        ...(provider === "openAiModelConfig" && { apiBase: "https://models.example/v1" }),
      };
      const parsed = HarnessYamlSchema.parse({ ...minimal, model: { [provider]: model } });
      expect(parsed.model.additionalParams).toEqual(model.additionalParams);
      if (provider === "openAiModelConfig") expect(parsed.model.apiBase).toBe(model.apiBase);
    }
    for (const outboundAuth of [
      { awsIam: { service: "execute-api" } },
      { awsIam: { service: "bedrock-agentcore", region: "us-east-1" } },
      { none: {} },
    ]) {
      const tool = {
        name: "remote",
        type: "remote_mcp" as const,
        config: { remoteMcp: { url: "https://example/mcp", outboundAuth } },
      };
      expect(HarnessYamlSchema.parse({ ...minimal, tools: [tool] }).tools).toEqual([tool]);
    }
    for (const outboundAuth of [
      { awsIam: {} },
      { awsIam: { service: "bad/service" } },
      { awsIam: { service: "s3" }, none: {} },
    ]) {
      expect(
        HarnessYamlSchema.safeParse({
          ...minimal,
          tools: [
            {
              name: "remote",
              type: "remote_mcp",
              config: { remoteMcp: { url: "https://example/mcp", outboundAuth } },
            },
          ],
        }).success,
      ).toBe(false);
    }
    const jwt = {
      discoveryUrl: "https://idp.example/.well-known/openid-configuration",
      allowedScopes: ["read"],
      advertisedScopeMapping: { read: "api/read" },
    };
    expect(
      HarnessYamlSchema.parse({ ...minimal, authorizerConfiguration: { customJWTAuthorizer: jwt } })
        .authorizerConfiguration?.customJwtAuthorizer,
    ).toEqual(jwt);
    expect(
      HarnessYamlSchema.safeParse({
        ...minimal,
        authorizerConfiguration: { customJWTAuthorizer: { ...jwt, advertisedScopeMapping: {} } },
      }).success,
    ).toBe(false);
  });

  it("refuses filesystem and JWT members that Harness CloudFormation does not publish", () => {
    for (const mount of [
      { s3BucketMount: { bucket: "bucket", mountPath: "/mnt/data" } },
      { capacityProviderVolume: { volumeName: "data", mountPath: "/mnt/data" } },
    ]) {
      expect(
        HarnessYamlSchema.safeParse({
          ...minimal,
          environment: { agentCoreRuntimeEnvironment: { filesystemConfigurations: [mount] } },
        }).success,
      ).toBe(false);
    }
    expect(
      HarnessYamlSchema.safeParse({
        ...minimal,
        authorizerConfiguration: {
          customJWTAuthorizer: {
            discoveryUrl: "https://idp.example/.well-known/openid-configuration",
            allowedAudience: ["client"],
            certificateConfigurations: [],
          },
        },
      }).success,
    ).toBe(false);
  });
});

it("retains explicit filesystem removal through encoding", () => {
  const spec = HarnessYamlSchema.parse({
    ...minimal,
    environment: { agentCoreRuntimeEnvironment: { filesystemConfigurations: [] } },
  });
  const encoded = parse(stringify(encodeHarnessYaml(spec)));
  expect(encoded.environment.agentCoreRuntimeEnvironment.filesystemConfigurations).toEqual([]);
  expect(HarnessYamlSchema.parse(encoded)).toEqual(spec);
});

it("round trips configured, replaced, and cleared hooks plus nested options through YAML encoding", () => {
  const yaml = {
    ...minimal,
    tools: [
      {
        name: "mcp",
        type: "remote_mcp",
        config: {
          remoteMcp: {
            url: "https://example/mcp",
            outboundAuth: { awsIam: { service: "execute-api" } },
          },
        },
      },
    ],
    model: {
      bedrockModelConfig: { modelId: "model", additionalParams: { nested_key: [1, false] } },
    },
  };
  for (const hooks of [
    undefined,
    [{ beforeInvocation: { name: "first", target: targets[0] } }],
    [{ afterToolCall: { name: "replacement", target: targets[2] } }],
    [],
  ]) {
    const spec = HarnessYamlSchema.parse({ ...yaml, hooks });
    const encoded = parse(stringify(encodeHarnessYaml(spec)));
    expect(encoded.hooks).toEqual(hooks);
    expect(HarnessYamlSchema.parse(encoded)).toEqual(spec);
  }
});
