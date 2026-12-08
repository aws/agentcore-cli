import { describe, expect, it } from "bun:test";
import {
  HarnessYamlSchema,
  encodeHarnessYaml,
  isHarnessMemoryRetrievalMap,
  type HarnessMemoryRetrievalMap,
} from "./harness";

const arn = "arn:aws:bedrock-agentcore:us-west-2:123456789012:memory/Test-1234567890";
const base = { name: "agent", model: { bedrockModelConfig: { modelId: "model" } } };

function roundTrip(config: Record<string, unknown>) {
  const spec = HarnessYamlSchema.parse({ ...base, ...config });
  const encoded = encodeHarnessYaml(spec);
  expect(HarnessYamlSchema.parse(encoded)).toEqual(spec);
  return { spec, encoded };
}

describe("gateway OAuth and memory retrieval parity", () => {
  it.each([
    undefined,
    "CLIENT_CREDENTIALS",
    "USER_FEDERATION",
    "AUTHORIZATION_CODE",
    "TOKEN_EXCHANGE",
  ])("round trips gateway OAuth %s without injecting a grant default", (grantType) => {
    const oauth = {
      providerArn:
        "arn:aws:bedrock-agentcore:us-west-2:123456789012:token-vault/default/oauth2credentialprovider/test",
      scopes: ["read"],
      ...(grantType !== undefined && { grantType }),
      defaultReturnUrl: "https://app.example/callback",
    };
    const tools = [
      {
        name: "gateway",
        type: "agentcore_gateway",
        config: { agentCoreGateway: { gatewayArn: "arn:gateway", outboundAuth: { oauth } } },
      },
    ];
    expect(roundTrip({ tools }).encoded.tools).toEqual(tools);
  });

  it.each(["", "not a URL", "https://app.example/has space", "x:" + "a".repeat(2047)])(
    "rejects invalid defaultReturnUrl %s",
    (defaultReturnUrl) => {
      expect(
        HarnessYamlSchema.safeParse({
          ...base,
          tools: [
            {
              name: "gateway",
              type: "agentcore_gateway",
              config: {
                agentCoreGateway: {
                  gatewayArn: "arn:gateway",
                  outboundAuth: {
                    oauth: {
                      providerArn: "arn:provider",
                      scopes: [],
                      defaultReturnUrl,
                    },
                  },
                },
              },
            },
          ],
        }).success,
      ).toBe(false);
    },
  );

  it.each([{ arn }, { name: "shared" }, { arn, name: "ignored" }])(
    "round trips an exact retrieval map and an empty map with %j",
    (ref) => {
      const configs: HarnessMemoryRetrievalMap[] = [
        {
          "/users/{actorId}/facts": { topK: 5, relevanceScore: 0, strategyId: "strategy123" },
          "/users/{actorId}/prefs": { strategyId: "preferences456" },
          "/defaults": {},
        },
        {},
      ];
      for (const retrievalConfig of configs) {
        const memory = { agentCoreMemoryConfiguration: { ...ref, retrievalConfig } };
        const { spec, encoded } = roundTrip({ memory });
        expect(encoded.memory).toEqual(memory);
        expect(spec.memory).toEqual({ mode: "existing", ...ref, retrievalConfig });
        expect(isHarnessMemoryRetrievalMap(retrievalConfig)).toBe(true);
      }
    },
  );

  it("retains name-based flat tuning and does not invent tuning when absent", () => {
    const retrievalConfig = { topK: 5, relevanceScore: 0 };
    const memory = { agentCoreMemoryConfiguration: { name: "shared", retrievalConfig } };
    expect(roundTrip({ memory }).encoded.memory).toEqual(memory);
    expect(isHarnessMemoryRetrievalMap(retrievalConfig)).toBe(false);
    expect(roundTrip({ memory: { agentCoreMemoryConfiguration: { arn } } }).encoded.memory).toEqual(
      { agentCoreMemoryConfiguration: { arn } },
    );
  });

  it.each([
    { topK: 0 },
    { topK: 1.5 },
    { relevanceScore: -0.1 },
    { relevanceScore: 1.1 },
    { topK: 5, strategyId: "not-flat" },
    { "/ns": { topK: 1.5 } },
    { "/ns": { strategyId: 42 } },
    { "/ns": { typo: 1 } },
    { topK: 5, "/ns": {} },
  ])("rejects malformed flat/map retrieval settings %j", (retrievalConfig) => {
    expect(
      HarnessYamlSchema.safeParse({
        ...base,
        memory: {
          agentCoreMemoryConfiguration: { name: "shared", retrievalConfig },
        },
      }).success,
    ).toBe(false);
  });

  it.each([{ arn }, { arn, name: "shared" }])("still rejects flat tuning with an ARN %j", (ref) => {
    const result = HarnessYamlSchema.safeParse({
      ...base,
      memory: {
        agentCoreMemoryConfiguration: { ...ref, retrievalConfig: { topK: 5 } },
      },
    });
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.message).toContain("namespace-to-config map");
  });
});
