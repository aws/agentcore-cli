import { afterEach, expect, test } from "bun:test";
import { createRootHandler } from "../../../index";
import {
  createSilentLogger,
  TestCoreClient,
  TestGlobalConfigAccessor,
  testIO,
} from "../../../../testing";
import { createPaymentProjectTestHarness } from "../payment-test-support";

const { cleanup, inProject, projectSpec } = createPaymentProjectTestHarness("shared-secret-ref");
afterEach(cleanup);
const credentials = [
  { kind: "api-key", reference: "api-key-secret-reference", secret: "api-key" },
  { kind: "oauth", reference: "client-secret-reference", secret: "client-secret" },
];
function command(args: string[]) {
  const io = testIO();
  const root = createRootHandler(new TestCoreClient(), {
    io: io.io,
    logger: createSilentLogger(),
    globalConfigAccessor: new TestGlobalConfigAccessor(),
  });
  return { io, run: () => root.route(["node", "agentcore", "add", "credentials", ...args]) };
}
const invalidReferences = [
  "",
  " ",
  "SENSITIVE_REFERENCE_SENTINEL",
  '{"secretId":" ","jsonKey":"key"}',
  '{"secretId":"secret","jsonKey":"\\t"}',
  '{"secretId":"secret","jsonKey":""}',
  '{"secretId":"secret"}',
  '{"secretId":"secret","jsonKey":"key","extra":"SENSITIVE_REFERENCE_SENTINEL"}',
];
test.each(
  credentials.flatMap((credential) => invalidReferences.map((value) => ({ ...credential, value }))),
)(
  "$kind rejects malformed reference $value without writes or sensitive diagnostics",
  async ({ kind, reference, value }) => {
    const project = await inProject();
    const before = JSON.stringify(await projectSpec(project));
    const { io, run } = command([kind, "--name", "credential", `--${reference}`, value]);
    const error = await run().catch((error) => error);
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toBe(
      `Invalid --${reference}: expected JSON with nonempty secretId and jsonKey`,
    );
    expect(error.cause).toBeUndefined();
    expect(`${error.stack}${io.stderr()}${io.stdout()}`).not.toContain(
      "SENSITIVE_REFERENCE_SENTINEL",
    );
    expect(JSON.stringify(await projectSpec(project))).toBe(before);
  },
);
test.each(credentials)(
  "$kind rejects an empty reference alongside a secret before reading stdin",
  async ({ kind, reference, secret }) => {
    await inProject();
    const { io, run } = command([
      kind,
      "--name",
      "credential",
      `--${reference}`,
      "",
      `--${secret}`,
      "-",
    ]);
    await expect(run()).rejects.toThrow(`--${secret} and --${reference} are mutually exclusive`);
    expect(io.io.stdin.readableFlowing).toBeNull();
  },
);
test("shared parser preserves nonblank JSON keys without trimming", async () => {
  const project = await inProject();
  const secretRef = { secretId: "secret", jsonKey: " key with spaces " };
  await command([
    "api-key",
    "--name",
    "credential",
    "--api-key-secret-reference",
    JSON.stringify(secretRef),
  ]).run();
  expect((await projectSpec(project)).credentials[0].secretRef).toEqual(secretRef);
});
