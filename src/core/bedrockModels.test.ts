import { expect, mock, test } from "bun:test";
import {
  GetFoundationModelAvailabilityCommand,
  type GetFoundationModelAvailabilityCommandOutput,
} from "@aws-sdk/client-bedrock";
import { BedrockModelClient } from "./bedrockModels";
import type { AwsClients, ClientConfig } from "./types";

const MODEL_ID = "global.anthropic.claude-sonnet-5-5";

function clientAnswering(availability: Partial<GetFoundationModelAvailabilityCommandOutput>) {
  const send = mock(async (_command: unknown, _options?: unknown) => availability);
  const configs: ClientConfig[] = [];
  const clients = {
    bedrock: (config: ClientConfig) => {
      configs.push(config);
      return { send };
    },
  } as unknown as AwsClients;
  return { client: new BedrockModelClient(clients), send, configs };
}

test("asks Bedrock about the model id as given, in the caller's region", async () => {
  const { client, send, configs } = clientAnswering({ authorizationStatus: "AUTHORIZED" });
  const signal = new AbortController().signal;

  await client.hasModelAccess(MODEL_ID, { region: "us-west-2" }, signal);

  expect(configs).toEqual([{ region: "us-west-2" }]);
  const [command, options] = send.mock.calls[0]!;
  expect(command).toBeInstanceOf(GetFoundationModelAvailabilityCommand);
  expect((command as GetFoundationModelAvailabilityCommand).input).toEqual({ modelId: MODEL_ID });
  expect(options).toEqual({ abortSignal: signal });
});

test.each<[string, Partial<GetFoundationModelAvailabilityCommandOutput>, boolean]>([
  [
    // Bedrock answers this before an account's first invoke creates the agreement, and also
    // for a model it refuses the account, so it cannot count as a refusal.
    "an authorized model whose agreement reads NOT_AVAILABLE",
    {
      authorizationStatus: "AUTHORIZED",
      entitlementAvailability: "AVAILABLE",
      regionAvailability: "AVAILABLE",
      agreementAvailability: { status: "NOT_AVAILABLE" },
    },
    true,
  ],
  [
    "an authorized model Bedrock reports as not hosted in the region",
    {
      authorizationStatus: "AUTHORIZED",
      entitlementAvailability: "AVAILABLE",
      regionAvailability: "NOT_AVAILABLE",
    },
    true,
  ],
  [
    "a model the caller is not authorized for",
    { authorizationStatus: "NOT_AUTHORIZED", entitlementAvailability: "AVAILABLE" },
    false,
  ],
  [
    "a model the account is not entitled to",
    { authorizationStatus: "AUTHORIZED", entitlementAvailability: "NOT_AVAILABLE" },
    false,
  ],
  [
    "a model whose agreement is still being set up",
    {
      authorizationStatus: "AUTHORIZED",
      entitlementAvailability: "AVAILABLE",
      agreementAvailability: { status: "PENDING" },
    },
    false,
  ],
  [
    "a model whose agreement could not be completed",
    {
      authorizationStatus: "AUTHORIZED",
      entitlementAvailability: "AVAILABLE",
      agreementAvailability: { status: "ERROR", errorMessage: "INVALID_PAYMENT_INSTRUMENT" },
    },
    false,
  ],
  [
    "a model with a completed agreement",
    {
      authorizationStatus: "AUTHORIZED",
      entitlementAvailability: "AVAILABLE",
      agreementAvailability: { status: "AVAILABLE" },
    },
    true,
  ],
])("%s", async (_name, availability, expected) => {
  const { client } = clientAnswering(availability);
  expect(await client.hasModelAccess(MODEL_ID, { region: "us-west-2" })).toBe(expected);
});
