import { expect, mock, spyOn, test } from "bun:test";
import { join } from "node:path";
import { CoreClient } from "../../core";
import { compile, isTuiCommandSupported, ValueContext } from "../../router";
import {
  createSilentLogger,
  fixtureFactories,
  matchGolden,
  TestGlobalConfigAccessor,
  testIO,
} from "../../testing";
import { createRootHandler } from "../index";

const FIXTURES = join(import.meta.dir, "__fixtures__");
const MANAGER_ID = "mypaymentmanageraidandal-gx3nxzaira";
const MANAGER_ARN = `arn:aws:bedrock-agentcore:us-west-2:603141041947:payment-manager/${MANAGER_ID}`;
const CONNECTOR_ID = "agentcorecliconnectore2e-6rodjuiuig";
const INSTRUMENT_CONNECTOR_ID = "mycdpconnectoraidandal-okve8guw4y";
const SESSION_ID = "payment-session-nq812U4e1BJIfw1";
const INSTRUMENT_ID = "payment-instrument-CG2Tl7U1HnCGfHW";
const scope = ["--manager-id", MANAGER_ID, "--user-id", "agentcore-cli-e2e"];
const rotationArgs = [
  "connector",
  "rotate-credentials",
  "--manager-id",
  MANAGER_ID,
  "--connector-id",
  CONNECTOR_ID,
];

function setup(resource = "manager", overrides: Partial<ReturnType<typeof fixtureFactories>> = {}) {
  const core = new CoreClient({
    ...fixtureFactories(resource === "connector" ? join(FIXTURES, resource) : FIXTURES),
    createDataClient: fixtureFactories(join(FIXTURES, resource)).createDataClient,
    ...overrides,
    logger: createSilentLogger(),
  });
  const io = testIO();
  const root = createRootHandler(core, {
    io: io.io,
    logger: createSilentLogger(),
    globalConfigAccessor: new TestGlobalConfigAccessor(),
  });
  return {
    core,
    io,
    root,
    run: (args: string[]) =>
      root.route(["node", "agentcore", "payment", ...args, "--region", "us-west-2"]),
  };
}

test("registers the payment command tree without TUI leaves", () => {
  const payment = compile(setup().root, ValueContext.EmptyContext()).commands.find(
    (c) => c.name() === "payment",
  )!;
  expect(
    Object.fromEntries(
      payment.commands.map((resource) => [resource.name(), resource.commands.map((c) => c.name())]),
    ),
  ).toEqual({
    manager: ["get", "list"],
    connector: ["get", "list", "rotate-credentials"],
    session: ["get", "list"],
    instrument: ["get", "list", "balance"],
    intent: [
      "create",
      "get",
      "create-buyer-approval-url",
      "initiate",
      "authorize",
      "capture",
      "cancel",
    ],
  });
  for (const resource of payment.commands) {
    for (const command of resource.commands) expect(isTuiCommandSupported(command)).toBe(false);
  }
});

test.each([
  { secrets: ["API_KEY"], clientToken: undefined },
  { secrets: ["WALLET_SECRET"], clientToken: "rotate-wallet" },
  { secrets: ["API_KEY", "WALLET_SECRET"], clientToken: "rotate-both" },
])("rotates the selected connector credentials: %j", async ({ secrets, clientToken }) => {
  const response = {
    paymentManagerId: MANAGER_ID,
    paymentConnectorId: CONNECTOR_ID,
    status: "READY",
    lastUpdatedAt: new Date("2026-09-18T00:00:00.000Z"),
  };
  const send = mock(async (_command: { input: unknown }) => response);
  const createControlClient = mock(() => ({ send }) as never);
  const { run, io } = setup("connector", { createControlClient });
  await run([
    ...rotationArgs,
    "--secrets",
    ...secrets,
    ...(clientToken ? ["--client-token", clientToken] : []),
    "--json",
  ]);
  expect(createControlClient).toHaveBeenCalledWith({
    region: "us-west-2",
  });
  expect(send).toHaveBeenCalledTimes(1);
  const command = send.mock.calls[0]![0];
  expect(command.constructor.name).toBe("RotatePaymentConnectorCredentialsCommand");
  expect(command.input).toEqual({
    paymentManagerId: MANAGER_ID,
    paymentConnectorId: CONNECTOR_ID,
    credentialsToRotate: { coinbaseCDP: { secrets } },
    clientToken,
  });
  expect(JSON.parse(io.stdout())).toEqual({
    ...response,
    lastUpdatedAt: response.lastUpdatedAt.toISOString(),
  });
});

test.each([
  ["manager", "get", ["--id", "mypaymentmanager-o4ks3qfgtb"]],
  ["manager", "list", []],
  ["connector", "get", ["--manager-id", MANAGER_ID, "--connector-id", CONNECTOR_ID]],
  ["connector", "list", ["--manager-id", MANAGER_ID]],
  ["session", "get", [...scope, "--session-id", SESSION_ID]],
  ["session", "list", scope],
  ["instrument", "get", [...scope, "--instrument-id", INSTRUMENT_ID]],
  ["instrument", "list", [...scope, "--connector-id", INSTRUMENT_CONNECTOR_ID]],
] as const)("%s %s renders the recorded response", async (resource, verb, flags) => {
  const { run, io } = setup(resource);
  await run([resource, verb, ...flags]);
  matchGolden(
    resource === "manager" ? FIXTURES : join(FIXTURES, resource),
    `${resource}-${verb}.golden.json`,
    io.stdout(),
  );
});

test.each([
  ["manager", [], {}],
  ["connector", ["--manager-id", MANAGER_ID], { paymentManagerId: MANAGER_ID }],
  ["session", scope, { userId: "agentcore-cli-e2e" }],
  [
    "instrument",
    [...scope, "--connector-id", INSTRUMENT_CONNECTOR_ID],
    { userId: "agentcore-cli-e2e", paymentConnectorId: INSTRUMENT_CONNECTOR_ID },
  ],
] as const)(
  "%s list forwards pagination without consuming further pages",
  async (resource, flags, expected) => {
    const response = { nextToken: "page-3" };
    const send = mock(async (_command: { input: unknown }) => response);
    const isData = resource === "session" || resource === "instrument";
    const { run, io } = setup(resource, {
      [isData ? "createDataClient" : "createControlClient"]: () => ({ send }) as never,
    });
    await run([
      resource,
      "list",
      ...flags,
      "--next-token",
      "page+2/=",
      "--max-results",
      "1",
      "--json",
    ]);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![0].input).toEqual({
      ...expected,
      ...(isData
        ? {
            paymentManagerArn: MANAGER_ARN,
          }
        : {}),
      nextToken: "page+2/=",
      maxResults: 1,
    });
    expect(JSON.parse(io.stdout())).toEqual(response);
  },
);

test("session and instrument reads forward user, agent, and optional connector scope", async () => {
  const { core, run } = setup();
  const session = spyOn(core.payment, "getPaymentSession").mockResolvedValue({
    paymentSession: undefined,
  });
  const instrument = spyOn(core.payment, "getPaymentInstrument").mockResolvedValue({
    paymentInstrument: undefined,
  });
  try {
    await run(["session", "get", ...scope, "--session-id", SESSION_ID, "--agent-name", "agent"]);
    expect(session).toHaveBeenCalledWith(
      {
        managerId: MANAGER_ID,
        userId: "agentcore-cli-e2e",
        paymentSessionId: SESSION_ID,
        agentName: "agent",
      },
      expect.objectContaining({ region: "us-west-2" }),
    );
    await run([
      "instrument",
      "get",
      ...scope,
      "--instrument-id",
      INSTRUMENT_ID,
      "--connector-id",
      INSTRUMENT_CONNECTOR_ID,
    ]);
    expect(instrument).toHaveBeenCalledWith(
      {
        managerId: MANAGER_ID,
        userId: "agentcore-cli-e2e",
        paymentInstrumentId: INSTRUMENT_ID,
        paymentConnectorId: INSTRUMENT_CONNECTOR_ID,
      },
      expect.objectContaining({ region: "us-west-2" }),
    );
  } finally {
    session.mockRestore();
    instrument.mockRestore();
  }
});

test.each([
  [["manager", "get"], "--id"],
  [["connector", "get", "--manager-id", MANAGER_ID], "--connector-id"],
  [["session", "get", ...scope], "--session-id"],
  [["instrument", "get", ...scope], "--instrument-id"],
  [["session", "list", "--manager-id", MANAGER_ID], "--user-id"],
  [
    ["session", "list", "--manager-id", MANAGER_ARN, "--user-id", "user"],
    "use a payment manager ID, not an ARN",
  ],
  [
    ["instrument", "get", ...scope, "--instrument-id", INSTRUMENT_ID, "--manager-arn", "arn:old"],
    "unknown option",
  ],
  [rotationArgs, "--secrets"],
  [[...rotationArgs, "--secrets", "INVALID"], "Invalid value for option '--secrets'"],
  [[...rotationArgs, "--secrets", "API_KEY", "API_KEY"], "must be unique"],
] as const)("rejects incomplete or obsolete selectors: %j", async (args, message) => {
  await expect(setup().run([...args])).rejects.toThrow(message);
});

test.each([
  [{ paymentManagerArn: MANAGER_ARN, authorizerType: "CUSTOM_JWT" }, "CUSTOM_JWT"],
  [{ authorizerType: "AWS_IAM" }, "returned no ARN"],
] as const)("rejects an unusable manager: %j", async (manager, message) => {
  const { run } = setup("session", {
    createControlClient: () => ({ send: async () => manager }) as never,
    createDataClient: () => {
      throw new Error("Unexpected data-plane access");
    },
  });
  await expect(run(["session", "list", ...scope])).rejects.toThrow(message);
});

test.each([
  ["createControlClient", ["session", "list", ...scope]],
  ["createDataClient", ["session", "list", ...scope]],
  ["createControlClient", [...rotationArgs, "--secrets", "API_KEY"]],
] as const)("preserves a payment service failure from %s for %j", async (factory, args) => {
  const error = new Error("Payment request denied");
  const send = mock(async () => {
    throw error;
  });
  const { run, io } = setup("session", { [factory]: () => ({ send }) as never });
  await expect(run([...args])).rejects.toBe(error);
  expect(send).toHaveBeenCalledTimes(1);
  expect(io.stdout()).toBe("");
});

test("intent get preserves the complete nested result and buyer identity", async () => {
  const response = {
    paymentIntent: {
      paymentIntentId: "intent-test",
      status: "INITIATED",
      version: 3,
      buyerApprovalStatus: "BUYER_APPROVAL_CONFIRMED",
      checkoutDetails: { totalAmount: { value: "10.01", currency: "EUR" } },
      captures: [{ status: "CAPTURE_PENDING", captureAmount: { value: "5.01", currency: "EUR" } }],
    },
  };
  const send = mock(async (_command: { input: unknown }) => response);
  const { run, io } = setup("intent", { createDataClient: () => ({ send }) as never });
  await run([
    "intent",
    "get",
    ...scope,
    "--intent-id",
    "intent-test",
    "--agent-name",
    "shopping-agent",
    "--json",
  ]);
  expect(send.mock.calls[0]![0].input).toEqual({
    paymentManagerArn: MANAGER_ARN,
    paymentIntentId: "intent-test",
    userId: "agentcore-cli-e2e",
    agentName: "shopping-agent",
  });
  expect(JSON.parse(io.stdout())).toEqual(response);
});

test("intent get requires buyer identity before reaching AWS", async () => {
  const send = mock(async () => ({}));
  const { run } = setup("intent", { createControlClient: () => ({ send }) as never });
  await expect(
    run(["intent", "get", "--manager-id", MANAGER_ID, "--intent-id", "intent-test", "--json"]),
  ).rejects.toThrow("user-id");
  expect(send).not.toHaveBeenCalled();
});

test("intent get rejects blank buyer identity before reaching AWS", async () => {
  const send = mock(async () => ({}));
  const { run } = setup("intent", { createControlClient: () => ({ send }) as never });
  await expect(
    run([
      "intent",
      "get",
      "--manager-id",
      MANAGER_ID,
      "--intent-id",
      "intent-test",
      "--user-id",
      "   ",
      "--json",
    ]),
  ).rejects.toThrow();
  expect(send).not.toHaveBeenCalled();
});

test("intent get leaves agent telemetry unset when omitted", async () => {
  const send = mock(async (_command: { input: unknown }) => ({ paymentIntent: {} }));
  const { run } = setup("intent", { createDataClient: () => ({ send }) as never });
  await run(["intent", "get", ...scope, "--intent-id", "intent-test", "--json"]);
  expect(send.mock.calls[0]![0].input).toEqual({
    paymentManagerArn: MANAGER_ARN,
    paymentIntentId: "intent-test",
    userId: "agentcore-cli-e2e",
  });
});
