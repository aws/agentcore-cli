import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { compile, ValueContext } from "../../../../../router";
import { createRootHandler } from "../../../../index";
import {
  createSilentLogger,
  TestCoreClient,
  TestGlobalConfigAccessor,
  testIO,
} from "../../../../../testing";
import { readEnvFile } from "../../../../../io/envFile";
import { createPaymentProjectTestHarness } from "../../payment-test-support";

const { cleanup, inProject, projectSpec } = createPaymentProjectTestHarness("typed-payment");
afterEach(cleanup);
function command(args: string[], stdin?: string) {
  const io = testIO({ stdin });
  const root = createRootHandler(new TestCoreClient(), {
    io: io.io,
    logger: createSilentLogger(),
    globalConfigAccessor: new TestGlobalConfigAccessor(),
  });
  return {
    io,
    root,
    run: () => root.route(["node", "agentcore", "add", "credentials", "payment", ...args]),
  };
}
const providers = [
  {
    leaf: "stripe",
    provider: "Stripe",
    secret: "restricted-key",
    reference: "restricted-key-secret-reference",
    suffix: "RESTRICTED_KEY",
    value: "rk_test_example",
    placeholders: ["RESTRICTED_KEY"],
  },
  {
    leaf: "paypal",
    provider: "PayPal",
    secret: "client-secret",
    reference: "client-secret-reference",
    suffix: "CLIENT_SECRET",
    value: "paypal-test-secret",
    placeholders: ["CLIENT_ID", "ENVIRONMENT", "CLIENT_SECRET"],
  },
  {
    leaf: "amazon-pay",
    provider: "AmazonPay",
    secret: "authorization-token",
    reference: "authorization-token-secret-reference",
    suffix: "AUTHORIZATION_TOKEN",
    value: "amazon-test-token",
    placeholders: [
      "MERCHANT_ID",
      "STORE_ID",
      "ENVIRONMENT",
      "AMAZON_PAY_REGION",
      "AUTHORIZATION_TOKEN",
    ],
  },
] as const;
test.each([...providers])(
  "$leaf name-only setup writes placeholders without defaults",
  async ({ leaf, provider, placeholders }) => {
    const project = await inProject();
    const { io, run } = command([leaf, "--name", "merchant"]);
    await run();
    expect((await projectSpec(project)).credentials).toEqual([
      { name: "merchant", authorizerType: "PaymentCredentialProvider", provider },
    ]);
    const env = await readEnvFile(join(project, "agentcore", ".env.local"));
    for (const suffix of placeholders) {
      expect(env[`AGENTCORE_CREDENTIAL_MERCHANT_${suffix}`]).toBe("");
      expect(io.stderr()).toContain(`Set AGENTCORE_CREDENTIAL_MERCHANT_${suffix}`);
    }
  },
);
test.each([...providers])(
  "$leaf maps provider reference to generic persisted secretRef",
  async ({ leaf, reference, suffix, placeholders }) => {
    const project = await inProject();
    const secretRef = { secretId: "merchant-secret", jsonKey: "key" };
    await command([leaf, "--name", "merchant", `--${reference}`, JSON.stringify(secretRef)]).run();
    expect((await projectSpec(project)).credentials[0].secretRef).toEqual(secretRef);
    const env = await readEnvFile(join(project, "agentcore", ".env.local"));
    expect(env[`AGENTCORE_CREDENTIAL_MERCHANT_${suffix}`]).toBeUndefined();
    for (const field of placeholders.filter((field) => field !== suffix))
      expect(env[`AGENTCORE_CREDENTIAL_MERCHANT_${field}`]).toBe("");
  },
);
test.each([...providers])(
  "$leaf reads one stdin source without storing secret in project",
  async ({ leaf, secret, suffix, value }) => {
    const project = await inProject();
    await command([leaf, "--name", "merchant", `--${secret}`, "-"], `${value}\n`).run();
    expect(
      (await readEnvFile(join(project, "agentcore", ".env.local")))[
        `AGENTCORE_CREDENTIAL_MERCHANT_${suffix}`
      ],
    ).toBe(value);
    expect(JSON.stringify(await projectSpec(project))).not.toContain(value);
  },
);
test.each(["NA", "EU"])("Amazon Pay accepts %s merchant region", async (region) => {
  const project = await inProject();
  await command([
    "amazon-pay",
    "--name",
    "merchant",
    "--merchant-id",
    "merchant-id",
    "--store-id",
    "store-id",
    "--environment",
    "LIVE",
    "--amazon-pay-region",
    region,
  ]).run();
  expect(await readEnvFile(join(project, "agentcore", ".env.local"))).toMatchObject({
    AGENTCORE_CREDENTIAL_MERCHANT_AMAZON_PAY_REGION: region,
    AGENTCORE_CREDENTIAL_MERCHANT_ENVIRONMENT: "LIVE",
  });
});
test("Amazon Pay rejects JP before reading secrets or writing project files", async () => {
  const project = await inProject();
  const before = JSON.stringify(await projectSpec(project));
  const envPath = join(project, "agentcore", ".env.local");
  const beforeEnv = await Bun.file(envPath).text();
  const { io, run } = command(
    [
      "amazon-pay",
      "--name",
      "merchant",
      "--merchant-id",
      "merchant-id",
      "--store-id",
      "store-id",
      "--environment",
      "SANDBOX",
      "--amazon-pay-region",
      "JP",
      "--authorization-token",
      "-",
    ],
    "example-token\n",
  );
  await expect(run()).rejects.toThrow("amazon-pay-region");
  expect(io.io.stdin.readableFlowing).toBeNull();
  expect(JSON.stringify(await projectSpec(project))).toBe(before);
  expect(await Bun.file(envPath).text()).toBe(beforeEnv);
}, 1000);
test.each([
  ["coinbase-cdp", "CoinbaseCDP"],
  ["stripe-privy", "StripePrivy"],
])("%s typed legacy leaf retains scaffold behavior", async (leaf, provider) => {
  const project = await inProject();
  await command([leaf!, "--name", "merchant"]).run();
  expect((await projectSpec(project)).credentials[0].provider).toBe(provider);
});
const invalid = [
  ["stripe", "--name", "merchant", "--provider", "CoinbaseCDP"],
  ["--provider", "CoinbaseCDP", "stripe", "--name", "merchant"],
  ["--name", "parent", "stripe", "--name", "merchant"],
  ["stripe", "--name", "merchant", "--client-secret", "-"],
  ["paypal", "--name", "merchant", "--client-secret", "-", "--environment", "invalid"],
  ["amazon-pay", "--name", "merchant", "--authorization-token", "-", "--amazon-pay-region", "US"],
  [
    "stripe",
    "--name",
    "merchant",
    "--restricted-key",
    "-",
    "--restricted-key-secret-reference",
    '{"secretId":"secret","jsonKey":"key"}',
  ],
  ["coinbase-cdp", "--name", "merchant", "--api-key-secret", "-", "--wallet-secret", "-"],
  [
    "--name",
    "merchant",
    "--provider",
    "CoinbaseCDP",
    "--api-key-secret",
    "-",
    "--wallet-secret",
    "-",
  ],
  ["coinbase-cdp", "--name", "merchant", "--api-key-secret", "-", "--wallet-secret", "literal"],
  ["stripe", "--name", "merchant", "--restricted-key", "literal"],
  [
    "stripe",
    "--name",
    "merchant",
    "--restricted-key-secret-reference",
    '{"secretId":" ","jsonKey":"key"}',
  ],
  ["--name", "merchant", "--provider", "Stripe"],
  ["unknown-child", "--restricted-key", "-"],
  ["--", "stripe", "--restricted-key", "-"],
];
test.each(invalid.map((args) => ({ args })))(
  "rejects invalid root arguments before reading stdin or writing project: $args",
  async ({ args }) => {
    const project = await inProject();
    const before = JSON.stringify(await projectSpec(project));
    // An idle stream would hang if validation consumed it. Inspect its readable state too.
    const { io, run } = command(args);
    await expect(run()).rejects.toThrow();
    expect(io.io.stdin.readableFlowing).toBeNull();
    expect(JSON.stringify(await projectSpec(project))).toBe(before);
    expect(await Bun.file(join(project, "agentcore", ".env.local")).text()).not.toContain(
      "AGENTCORE_CREDENTIAL_MERCHANT",
    );
  },
  1000,
);
test.each([...providers])(
  "$leaf malformed reference does not leak parser input or cause",
  async ({ leaf, reference }) => {
    await inProject();
    const { io, run } = command([
      leaf,
      "--name",
      "merchant",
      `--${reference}`,
      "SENSITIVE_REFERENCE_SENTINEL",
    ]);
    const error = await run().catch((error) => error);
    expect(error.message).toContain("expected JSON");
    expect(error.cause).toBeUndefined();
    expect(`${error.stack}${io.stderr()}${io.stdout()}`).not.toContain(
      "SENSITIVE_REFERENCE_SENTINEL",
    );
  },
);
test.each([...providers])("$leaf help excludes compatibility-only options", async ({ leaf }) => {
  const { io, root } = command([]);
  const compiled = compile(root, ValueContext.EmptyContext());
  function capture(cmd: typeof compiled) {
    cmd.configureOutput({
      writeOut: (text) => io.io.stdout.write(text),
      writeErr: (text) => io.io.stderr.write(text),
    });
    cmd.commands.forEach(capture);
  }
  capture(compiled);
  await expect(
    compiled.parseAsync(["node", "agentcore", "add", "credentials", "payment", leaf, "--help"]),
  ).rejects.toMatchObject({ exitCode: 0 });
  expect(io.stdout()).toContain(`payment ${leaf}`);
  expect(io.stdout()).not.toContain("--provider");
  expect(io.stdout()).not.toContain("--wallet-secret");
});
test("bare noninteractive group explains provider selection without mutation", async () => {
  const project = await inProject();
  const { io, run } = command([]);
  await expect(run()).rejects.toThrow("Choose a payment provider subcommand");
  expect(io.stderr()).toContain("amazon-pay");
  expect((await projectSpec(project)).credentials ?? []).toEqual([]);
});

test.each([...providers])(
  "$leaf file source preserves secret and strips one newline",
  async ({ leaf, secret, suffix, value }) => {
    const project = await inProject();
    const path = join(project, "secret.txt");
    await Bun.write(path, `${value}\r\n`);
    await command([leaf, "--name", "merchant", `--${secret}`, `file://${path}`]).run();
    expect(
      (await readEnvFile(join(project, "agentcore", ".env.local")))[
        `AGENTCORE_CREDENTIAL_MERCHANT_${suffix}`
      ],
    ).toBe(value);
  },
);
test("legacy values equal to subcommands are values, not routing instructions", async () => {
  const project = await inProject();
  await command(["--name", "stripe", "--provider", "CoinbaseCDP", "--api-key-id", "paypal"]).run();
  expect((await projectSpec(project)).credentials[0]).toMatchObject({
    name: "stripe",
    provider: "CoinbaseCDP",
  });
});

test.each(
  [
    ["stripe", "--name", "merchant", "--client-secret=SENSITIVE_UNKNOWN_SENTINEL"],
    ["stripe", "--name", "merchant", "--", "SENSITIVE_UNKNOWN_SENTINEL"],
    ["--", "stripe", "--restricted-key", "SENSITIVE_UNKNOWN_SENTINEL"],
  ].map((args) => ({ args })),
)("parser errors never echo unknown values: $args", async ({ args }) => {
  await inProject();
  const { io, run } = command(args);
  const error = await run().catch((error) => error);
  expect(error).toBeInstanceOf(Error);
  expect(`${error.stack}${io.stderr()}${io.stdout()}`).not.toContain("SENSITIVE_UNKNOWN_SENTINEL");
  expect(error.cause).toBeUndefined();
});

test.each([...providers])(
  "$leaf source errors identify the actual secret flag before changing the project",
  async ({ leaf, secret }) => {
    const project = await inProject();
    const before = JSON.stringify(await projectSpec(project));
    const { run } = command([
      leaf,
      "--name",
      "merchant",
      `--${secret}`,
      `file://${join(project, "missing-secret")}`,
    ]);
    await expect(run()).rejects.toThrow(`'--${secret}'`);
    expect(JSON.stringify(await projectSpec(project))).toBe(before);
  },
);
