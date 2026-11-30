import { expect, test } from "bun:test";
import {
  BedrockAgentCoreClient,
  CreatePaymentIntentCommand,
  CreateBuyerApprovalUrlCommand,
  InitiatePaymentIntentCommand,
  AuthorizePaymentIntentCommand,
  CapturePaymentIntentCommand,
  CancelPaymentIntentCommand,
} from "@aws-sdk/client-bedrock-agentcore";

const scope = {
  paymentManagerArn:
    "arn:aws:bedrock-agentcore:us-west-2:123456789012:payment-manager/merchant-manager",
  userId: "buyer-a",
  agentName: "checkout-agent",
  clientToken: "caller-owned-stable-token",
};
function generated(response: unknown) {
  const requests: { headers: Record<string, string>; body?: unknown; path: string }[] = [];
  const client = new BedrockAgentCoreClient({
    region: "us-west-2",
    credentials: { accessKeyId: "test", secretAccessKey: "test" },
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
  });
  return { client, requests };
}
test.each(["INSTANT", "FUTURE", "SETUP"] as const)(
  "generated create preserves %s checkout, EUR decimal strings and reference",
  async (captureStrategy) => {
    const checkoutDetails = {
      totalAmount: { value: "12.0100", currency: "EUR" as const },
      merchant: { name: "Shop", website: "https://shop.example" },
      lineItems: [
        { sku: "item", quantity: 2, amount: { value: "5.00", currency: "EUR" as const } },
      ],
      amountBreakdown: { tax: { value: "2.0100", currency: "EUR" as const } },
      referenceId: "order",
      amountMode: "UPTO" as const,
    };
    const wire = generated({
      paymentIntent: { version: 2, status: "CREATED", checkoutDetails, captureStrategy },
    });
    const result = await wire.client.send(
      new CreatePaymentIntentCommand({
        ...scope,
        paymentConnectorId: "connector",
        checkoutDetails,
        captureStrategy,
      }),
    );
    expect(JSON.parse(String(wire.requests[0]!.body))).toMatchObject({
      checkoutDetails,
      captureStrategy,
    });
    expect(wire.requests[0]!.headers["x-amzn-bedrock-agentcore-payments-user-id"]).toBe("buyer-a");
    expect(wire.requests[0]!.headers["x-amzn-bedrock-agentcore-payments-agent-name"]).toBe(
      "checkout-agent",
    );
    expect(result.paymentIntent?.checkoutDetails).toEqual(checkoutDetails);
    expect(result.paymentIntent?.version).toBe(2);
    wire.client.destroy();
  },
);
test("generated approval URL retains immutable version/expiry without redemption", async () => {
  const wire = generated({
    paymentIntentId: "intent",
    paymentIntentVersion: 3,
    buyerApprovalUrl: "https://buyer.example/opaque",
    expiresAt: new Date(1800000000000).toISOString(),
  });
  const result = await wire.client.send(
    new CreateBuyerApprovalUrlCommand({
      ...scope,
      paymentIntentId: "intent",
      parentOrigin: "https://shop.example",
    }),
  );
  expect(JSON.parse(String(wire.requests[0]!.body))).toMatchObject({
    parentOrigin: "https://shop.example",
    clientToken: scope.clientToken,
  });
  expect(result.paymentIntentVersion).toBe(3);
  expect(result.buyerApprovalUrl).toBe("https://buyer.example/opaque");
  expect(result.expiresAt).toEqual(new Date(1800000000000));
  expect(wire.requests).toHaveLength(1);
  wire.client.destroy();
});
test("generated initiate preserves nested partner Document data", async () => {
  const partnerIntentData = {
    stripe: {
      clientSecret: "opaque",
      urls: ["https://partner.example/setup"],
      context: { amount: "1.0100" },
    },
  };
  const wire = generated({
    paymentManagerArn: scope.paymentManagerArn,
    paymentConnectorId: "connector",
    paymentIntentId: "intent",
    partnerIntentReference: "partner",
    partnerIntentData,
  });
  const result = await wire.client.send(
    new InitiatePaymentIntentCommand({ ...scope, paymentIntentId: "intent" }),
  );
  expect(result.partnerIntentData).toEqual(partnerIntentData);
  wire.client.destroy();
});
test("generated authorize preserves callback string and pending capture separately from intent", async () => {
  const capture = {
    captureId: "capture",
    status: "CAPTURE_PENDING",
    captureAmount: { value: "1.0100", currency: "EUR" },
  };
  const wire = generated({ paymentIntent: { status: "INITIATED", version: 2 }, capture });
  const callback = '{"opaque":"callback"}';
  const result = await wire.client.send(
    new AuthorizePaymentIntentCommand({
      ...scope,
      paymentIntentId: "intent",
      partnerCallbackResult: callback,
    }),
  );
  expect(JSON.parse(String(wire.requests[0]!.body)).partnerCallbackResult).toBe(callback);
  expect(result.paymentIntent?.status).toBe("INITIATED");
  expect(result.capture?.status).toBe("CAPTURE_PENDING");
  expect(result.capture?.captureAmount?.value).toBe("1.0100");
  wire.client.destroy();
});
test("generated capture reuses caller token on replay and preserves pending result", async () => {
  const wire = generated({
    paymentIntent: { status: "AUTHORIZED" },
    capture: { status: "CAPTURE_PENDING", captureAmount: { value: "1.0100", currency: "EUR" } },
  });
  const request = {
    ...scope,
    paymentIntentId: "intent",
    captureAmount: { value: "1.0100", currency: "EUR" as const },
  };
  for (let i = 0; i < 2; i++) {
    const result = await wire.client.send(new CapturePaymentIntentCommand(request));
    expect(result.capture?.status).toBe("CAPTURE_PENDING");
  }
  const bodies = wire.requests.map((request) => JSON.parse(String(request.body)));
  expect(bodies[0]).toEqual(bodies[1]);
  expect(bodies[0].clientToken).toBe(scope.clientToken);
  expect(bodies[0].captureAmount.value).toBe("1.0100");
  wire.client.destroy();
});
test("generated cancel preserves returned intent status", async () => {
  const wire = generated({ paymentIntent: { status: "CANCELLED", version: 3 } });
  const result = await wire.client.send(
    new CancelPaymentIntentCommand({ ...scope, paymentIntentId: "intent" }),
  );
  expect(result.paymentIntent?.status).toBe("CANCELLED");
  expect(wire.requests[0]!.path).toBe("/payments/cancelPaymentIntent");
  wire.client.destroy();
});
