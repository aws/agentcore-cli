import { expect, test } from "bun:test";
import { BedrockAgentCoreClient, GetPaymentIntentCommand } from "@aws-sdk/client-bedrock-agentcore";
import {
  BedrockAgentCoreControlClient,
  CreatePaymentCredentialProviderCommand,
} from "@aws-sdk/client-bedrock-agentcore-control";

const clientConfig = {
  region: "us-east-1",
  credentials: { accessKeyId: "test", secretAccessKey: "test" },
};

// Exercise generated serializers. A mock at send() would miss dropped fields.
function transport(response: unknown) {
  const requests: { headers: Record<string, string>; body?: unknown; path: string }[] = [];
  return {
    requests,
    requestHandler: {
      async handle(request: { headers: Record<string, string>; body?: unknown; path: string }) {
        requests.push({
          ...request,
          body:
            request.body instanceof Uint8Array
              ? new TextDecoder().decode(request.body)
              : request.body,
        });
        return {
          response: {
            statusCode: 200,
            headers: { "content-type": "application/json" },
            body: new TextEncoder().encode(JSON.stringify(response)),
          },
        };
      },
    },
  };
}

test.each(["NA", "EU"] as const)(
  "generated Amazon Pay serializer retains %s and external secret references",
  async (amazonPayRegion) => {
    const wire = transport({});
    const client = new BedrockAgentCoreControlClient({
      ...clientConfig,
      requestHandler: wire.requestHandler,
    });
    await client.send(
      new CreatePaymentCredentialProviderCommand({
        name: "merchant",
        credentialProviderVendor: "AmazonPay",
        providerConfigurationInput: {
          amazonPayConfiguration: {
            merchantId: "merchant",
            storeId: "store",
            environment: "SANDBOX",
            amazonPayRegion,
            authorizationTokenSource: "EXTERNAL",
            authorizationTokenConfig: { secretId: "external", jsonKey: "token" },
          },
        },
      }),
    );
    expect(
      JSON.parse(String(wire.requests[0]!.body)).providerConfigurationInput.amazonPayConfiguration,
    ).toEqual({
      merchantId: "merchant",
      storeId: "store",
      environment: "SANDBOX",
      amazonPayRegion,
      authorizationTokenSource: "EXTERNAL",
      authorizationTokenConfig: { secretId: "external", jsonKey: "token" },
    });
    client.destroy();
  },
);

test("generated intent reader preserves EUR, decimal strings and pending captures", async () => {
  const paymentIntent = {
    paymentIntentId: "intent",
    status: "INITIATED",
    version: 2,
    checkoutDetails: { totalAmount: { value: "12.01", currency: "EUR" } },
    captures: [{ status: "CAPTURE_PENDING", captureAmount: { value: "5.01", currency: "EUR" } }],
  };
  const wire = transport({ paymentIntent });
  const client = new BedrockAgentCoreClient({
    ...clientConfig,
    requestHandler: wire.requestHandler,
  });
  const result = await client.send(
    new GetPaymentIntentCommand({
      paymentManagerArn: "arn:aws:bedrock-agentcore:us-east-1:123456789012:payment-manager/manager",
      paymentIntentId: "intent",
      userId: "buyer",
      agentName: "shopping-agent",
    }),
  );
  expect(result.paymentIntent?.checkoutDetails?.totalAmount).toEqual({
    value: "12.01",
    currency: "EUR",
  });
  expect(result.paymentIntent?.version).toBe(2);
  expect(result.paymentIntent?.captures?.[0]?.status).toBe("CAPTURE_PENDING");
  expect(result.paymentIntent?.captures?.[0]?.captureAmount).toEqual({
    value: "5.01",
    currency: "EUR",
  });
  expect(Object.values(wire.requests[0]!.headers)).toContain("buyer");
  expect(Object.values(wire.requests[0]!.headers)).toContain("shopping-agent");
  client.destroy();
});
