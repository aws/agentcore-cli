import { ServiceException } from "@smithy/core/client";
import { afterEach, expect, mock, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { CoreClient } from "../../../core";
import type { Logger } from "../../../logging";
import { createRootHandler } from "../../index";
import { createSilentLogger, TestGlobalConfigAccessor, testIO } from "../../../testing";
import { CheckoutDetailsSchema, PaymentIntentAmountSchema } from "./input";

const managerId = "merchant-manager";
const managerArn =
  "arn:aws:bedrock-agentcore:us-west-2:123456789012:payment-manager/merchant-manager";
const scope = ["--manager-id", managerId, "--user-id", "buyer-a"];
const checkout = {
  totalAmount: { value: "12.0100", currency: "EUR" },
  merchant: { name: "Shop" },
  lineItems: [{ sku: "item", quantity: 2, amount: { value: "5.00", currency: "EUR" } }],
  amountBreakdown: { shipping: { value: "2.0100", currency: "EUR" } },
  referenceId: "order-a",
};
const directories: string[] = [];
afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});
async function file(value: string | Uint8Array) {
  const dir = await mkdtemp(join(tmpdir(), "intent-source-"));
  directories.push(dir);
  const path = join(dir, "input");
  await writeFile(path, value);
  return `file://${path}`;
}
function setup(response: unknown = {}, authorizerType = "AWS_IAM", stdin?: string) {
  const logs: unknown[] = [];
  const logger: Logger = {
    ...createSilentLogger(),
    child(bindings) {
      logs.push(bindings);
      return logger;
    },
  };
  const control = mock(async () => ({ paymentManagerArn: managerArn, authorizerType }));
  const data = mock(async (_command: { input: unknown }) => response);
  const unexpectedClient = () => {
    throw new Error("Unexpected nonpayment AWS client");
  };
  const core = new CoreClient({
    createIamClient: unexpectedClient,
    createLogsClient: unexpectedClient,
    createXrayClient: unexpectedClient,
    createApplicationSignalsClient: unexpectedClient,
    createControlClient: () => ({ send: control }) as never,
    createDataClient: () => ({ send: data }) as never,
    logger,
  });
  const output = testIO();
  if (stdin !== undefined) (output.io.stdin as unknown as PassThrough).end(stdin);
  const root = createRootHandler(core, {
    io: output.io,
    logger,
    globalConfigAccessor: new TestGlobalConfigAccessor(),
  });
  return {
    core,
    logs,
    control,
    data,
    output,
    run: (args: string[]) =>
      root.route([
        "node",
        "agentcore",
        "payment",
        "intent",
        ...args,
        "--region",
        "us-west-2",
        "--json",
      ]),
  };
}
const leaves = [
  {
    leaf: "create",
    command: "CreatePaymentIntentCommand",
    args: [
      "--connector-id",
      "merchant",
      "--capture-strategy",
      "FUTURE",
      "--checkout-details",
      JSON.stringify(checkout),
    ],
    fields: {
      paymentConnectorId: "merchant",
      captureStrategy: "FUTURE",
      checkoutDetails: checkout,
    },
  },
  {
    leaf: "create-buyer-approval-url",
    command: "CreateBuyerApprovalUrlCommand",
    args: ["--intent-id", "intent", "--parent-origin", "https://shop.example"],
    fields: { paymentIntentId: "intent", parentOrigin: "https://shop.example" },
  },
  {
    leaf: "initiate",
    command: "InitiatePaymentIntentCommand",
    args: ["--intent-id", "intent"],
    fields: { paymentIntentId: "intent" },
  },
  {
    leaf: "authorize",
    command: "AuthorizePaymentIntentCommand",
    args: ["--intent-id", "intent"],
    fields: { paymentIntentId: "intent", partnerCallbackResult: undefined },
  },
  {
    leaf: "capture",
    command: "CapturePaymentIntentCommand",
    args: ["--intent-id", "intent", "--capture-amount", '{"value":"1.0100","currency":"EUR"}'],
    fields: { paymentIntentId: "intent", captureAmount: { value: "1.0100", currency: "EUR" } },
  },
  {
    leaf: "cancel",
    command: "CancelPaymentIntentCommand",
    args: ["--intent-id", "intent"],
    fields: { paymentIntentId: "intent" },
  },
];
test.each(leaves)(
  "%s routes developer credentials/buyer/token and preserves nested output",
  async ({ leaf, command, args, fields }) => {
    const response = {
      paymentIntent: { status: "INITIATED", version: 2, checkoutDetails: checkout },
      capture: { status: "CAPTURE_PENDING", captureAmount: { value: "1.0100", currency: "EUR" } },
      partnerIntentData: { nested: { clientSecret: "sensitive-result" } },
    };
    const app = setup(response);
    const token = "9467ced1-60fd-4e48-8494-40bfa473d648";
    await app.run([leaf, ...scope, ...args, "--agent-name", "agent", "--client-token", token]);
    expect(app.data.mock.calls[0]![0].constructor.name).toBe(command);
    expect(app.data.mock.calls[0]![0].input).toEqual({
      paymentManagerArn: managerArn,
      userId: "buyer-a",
      agentName: "agent",
      clientToken: token,
      ...fields,
    });
    expect(JSON.parse(app.output.stdout())).toEqual(response);
  },
);
test.each(leaves)("%s requires explicit buyer before AWS", async ({ leaf, args }) => {
  for (const user of [[], ["--user-id", "   "]]) {
    const app = setup();
    await expect(
      app.run([
        leaf,
        "--manager-id",
        managerId,
        ...args,
        "--client-token",
        "9467ced1-60fd-4e48-8494-40bfa473d648",
        ...user,
      ]),
    ).rejects.toThrow();
    expect(app.control).not.toHaveBeenCalled();
    expect(app.data).not.toHaveBeenCalled();
  }
});
test.each(leaves)("%s rejects a malformed client token before AWS", async ({ leaf, args }) => {
  for (const token of ["too-short", `${"a".repeat(32)} `, "a".repeat(257)]) {
    const app = setup();
    await expect(app.run([leaf, ...scope, ...args, "--client-token", token])).rejects.toThrow(
      "33-256 letters, digits or hyphens",
    );
    expect(app.control).not.toHaveBeenCalled();
  }
});
test.each(leaves)("%s retains IAM-only manager boundary", async ({ leaf, args }) => {
  const app = setup({}, "CUSTOM_JWT");
  await expect(
    app.run([leaf, ...scope, ...args, "--client-token", "9467ced1-60fd-4e48-8494-40bfa473d648"]),
  ).rejects.toThrow("CUSTOM_JWT");
  expect(app.data).not.toHaveBeenCalled();
});
test("capture requires caller token before AWS, omits amount for remainder, and replays exact token", async () => {
  for (const token of [[], ["--client-token", "   "], ["--client-token", "too-short"]]) {
    const app = setup();
    await expect(
      app.run(["capture", ...scope, "--intent-id", "intent", ...token]),
    ).rejects.toThrow();
    expect(app.control).not.toHaveBeenCalled();
  }
  const app = setup();
  for (let i = 0; i < 2; i++)
    await app.run([
      "capture",
      ...scope,
      "--intent-id",
      "intent",
      "--client-token",
      "9467ced1-60fd-4e48-8494-40bfa473d648",
    ]);
  expect(app.data.mock.calls[0]![0].input).toEqual(app.data.mock.calls[1]![0].input);
  expect(app.data.mock.calls[0]![0].input).not.toHaveProperty("captureAmount");
  await expect(
    app.core.payment.capturePaymentIntent(
      { managerId, paymentIntentId: "intent", userId: "buyer-a", clientToken: " " },
      { region: "us-west-2" },
    ),
  ).rejects.toThrow("caller-owned");
  expect(app.control).toHaveBeenCalledTimes(2);
});
test.each(["INSTANT", "FUTURE", "SETUP"])(
  "create retains %s and structured checkout from file",
  async (strategy) => {
    const app = setup();
    await app.run([
      "create",
      ...scope,
      "--connector-id",
      "merchant",
      "--capture-strategy",
      strategy,
      "--checkout-details",
      await file(JSON.stringify({ ...checkout, amountMode: "UPTO" })),
    ]);
    expect(app.data.mock.calls[0]![0].input).toMatchObject({
      captureStrategy: strategy,
      checkoutDetails: { amountMode: "UPTO", totalAmount: checkout.totalAmount },
    });
  },
);
test("checkout and partner callback accept stdin without opening or redeeming URLs", async () => {
  const create = setup({}, "AWS_IAM", JSON.stringify(checkout));
  await create.run([
    "create",
    ...scope,
    "--connector-id",
    "merchant",
    "--capture-strategy",
    "FUTURE",
    "--checkout-details",
    "-",
  ]);
  const callback = '{"token":"sensitive-callback"}\n';
  const authorize = setup({}, "AWS_IAM", callback);
  await authorize.run([
    "authorize",
    ...scope,
    "--intent-id",
    "intent",
    "--partner-callback-result",
    "-",
  ]);
  expect(authorize.data.mock.calls[0]![0].input).toMatchObject({ partnerCallbackResult: callback });
  const approval = setup({
    buyerApprovalUrl: "https://opaque.example/secret",
    paymentIntentVersion: 3,
  });
  await approval.run([
    "create-buyer-approval-url",
    ...scope,
    "--intent-id",
    "intent",
    "--parent-origin",
    "https://shop.example",
  ]);
  expect(JSON.parse(approval.output.stdout()).buyerApprovalUrl).toBe(
    "https://opaque.example/secret",
  );
  expect(approval.data).toHaveBeenCalledTimes(1);
});
test("sensitive input errors omit raw material, causes and AWS effects", async () => {
  for (const input of [
    '{"secret-value":',
    '{"totalAmount":{"value":1.01,"currency":"EUR"},"merchant":{"name":"secret-value"}}',
    "[]",
    "null",
    await file(new Uint8Array([255])),
  ]) {
    const app = setup();
    const error = await app
      .run([
        "create",
        ...scope,
        "--connector-id",
        "merchant",
        "--capture-strategy",
        "FUTURE",
        "--checkout-details",
        input,
      ])
      .catch((error: Error) => error);
    expect(String(error)).not.toContain("secret-value");
    expect(error).toBeInstanceOf(Error);
    if (!(error instanceof Error)) throw new Error("Expected rejected command");
    expect(error.cause).toBeUndefined();
    expect(app.control).not.toHaveBeenCalled();
  }
  const app = setup();
  const error = await app
    .run([
      "authorize",
      ...scope,
      "--intent-id",
      "intent",
      "--partner-callback-result",
      "secret-value",
    ])
    .catch((error: Error) => error);
  expect(String(error)).not.toContain("secret-value");
  expect(error).toBeInstanceOf(Error);
  if (!(error instanceof Error)) throw new Error("Expected rejected command");
  expect(error.cause).toBeUndefined();
  expect(app.control).not.toHaveBeenCalled();
});
test("decimal schema matches generated signed precision while leaving arithmetic to the service", () => {
  for (const value of ["0", "-1.00", "123456789012345678.123456789012345678"])
    expect(PaymentIntentAmountSchema.safeParse({ value, currency: "EUR" }).success).toBe(true);
  for (const value of [1.1, "1e3", "01", "1234567890123456789", "0.1234567890123456789"])
    expect(PaymentIntentAmountSchema.safeParse({ value, currency: "USD" }).success).toBe(false);
  expect(
    CheckoutDetailsSchema.safeParse({
      ...checkout,
      totalAmount: { value: "-1.00", currency: "EUR" },
      returnUrl: "application-defined-return",
      merchant: { name: "Shop", website: "merchant.example" },
    }).success,
  ).toBe(true);
});

test.each([
  ...leaves,
  { leaf: "get", command: "GetPaymentIntentCommand", args: ["--intent-id", "intent"], fields: {} },
])(
  "%s service errors retain code/request ID without partner secrets or original cause",
  async ({ leaf, args }) => {
    const app = setup();
    app.data.mockRejectedValue(
      new ServiceException({
        name: "ValidationException",
        $fault: "client",
        $metadata: { httpStatusCode: 400, requestId: "request-123" },
        message: "sensitive-callback-secret was rejected at https://secret.example",
      }),
    );
    const error = await app
      .run(
        [leaf, ...scope, ...args, "--client-token", "9467ced1-60fd-4e48-8494-40bfa473d648"].filter(
          (value, index, values) => leaf !== "get" || index < values.length - 2,
        ),
      )
      .catch((error: Error) => error);
    expect(String(error)).toContain("ValidationException");
    expect(String(error)).toContain("request-123");
    expect(JSON.stringify(error)).not.toContain("sensitive-callback-secret");
    expect(error).toBeInstanceOf(Error);
    if (!(error instanceof Error)) throw new Error("Expected rejected command");
    expect(error.cause).toBeUndefined();
  },
);

test("debug logging redacts checkout, callback sources and tokens", async () => {
  const checkoutApp = setup();
  await checkoutApp.run([
    "create",
    ...scope,
    "--connector-id",
    "merchant",
    "--capture-strategy",
    "FUTURE",
    "--checkout-details",
    JSON.stringify({ ...checkout, referenceId: "sensitive-checkout-reference" }),
    "--client-token",
    "sensitive-token-0000000000000000000000",
  ]);
  const loggedCheckout = JSON.stringify(checkoutApp.logs);
  expect(loggedCheckout).toContain("[REDACTED]");
  expect(loggedCheckout).not.toContain("sensitive-checkout-reference");
  expect(loggedCheckout).not.toContain("sensitive-token");
  const callbackApp = setup({}, "AWS_IAM", "sensitive-callback-body");
  await callbackApp.run([
    "authorize",
    ...scope,
    "--intent-id",
    "intent",
    "--partner-callback-result",
    "-",
  ]);
  expect(JSON.stringify(callbackApp.logs)).not.toContain("sensitive-callback-body");
});
