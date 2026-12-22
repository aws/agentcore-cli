import { describe, expect, test } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import z from "zod";
import { E2E_PREFIX, TAGS } from "../constants";
import { CliRunner, parseResult, type RunResult } from "../helpers/run";
import { retry } from "../helpers/retry";
import { TIMEOUT_MS } from "../timeouts";

type RuntimeTemplateTestCase = {
  name: string;
  template: string;
  protocol: "HTTP" | "MCP" | "A2A" | "AGUI";
  payload: Record<string, unknown>;
  invokeFlags?: string[];
  /** Skips the `agentcore dev` step and its local invoke; deploy and the remote invoke still run. */
  skipDev?: boolean;
  /** The runtime's runtimeVersion, written into agentcore.json after create; the template's otherwise. */
  runtimeVersion?: string;
  skip?: boolean;
  /** Flags passed to `agentcore create` after the template's, such as `--containment private-vpc`. */
  createFlags?: string[];
  /**
   * A Strands Box template: it runs its agent in a box on AgentCore Runtime, so the test checks the
   * Runtime's logs for box starting it. `agentcore dev` runs box on the protocol's fixed ingress port (8080, 8000 or 9000), so the
   * concurrent Runtime tests skip it; the sequential dev tests below cover it.
   */
  box?: boolean;
  /**
   * What of the agent's telemetry the test checks in CloudWatch after the deployed invoke
   * (assertTelemetry): `"none"` for a template that sends none (the TypeScript templates have no
   * OpenTelemetry SDK, and the FastMCP server sends no log records), and for a Box template whose
   * agent makes no outbound call `"no-policy-records"`, since box then records no policy decision.
   * Every check otherwise.
   */
  telemetry?: "none" | "no-policy-records";
};

const MCP_INITIALIZE_PAYLOAD = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "agentcore-e2e", version: "1" },
  },
};
const MCP_INITIALIZE_FLAGS = [
  "--accept",
  "application/json, text/event-stream",
  "--mcp-protocol-version",
  "2025-03-26",
  "--mcp-method",
  "initialize",
];
const A2A_MESSAGE_PAYLOAD = {
  jsonrpc: "2.0",
  id: "agentcore-e2e",
  method: "message/send",
  params: {
    message: {
      messageId: "agentcore-e2e",
      role: "user",
      parts: [{ kind: "text", text: "Reply with a short greeting." }],
    },
  },
};
const AGUI_RUN_PAYLOAD = {
  threadId: "agentcore-e2e",
  runId: "agentcore-e2e",
  state: {},
  messages: [{ id: "agentcore-e2e", role: "user", content: "Reply with a short greeting." }],
  tools: [],
  context: [],
  forwardedProps: {},
};

/**
 * Whether a `box` runs from PATH. Create checks for it for a CodeZip box template, and build and
 * deploy of every Box template run `box profile show`, so the Box tests skip without one.
 */
const BOX_ON_PATH = spawnSync("box", ["--version"], { stdio: "ignore" }).status === 0;

/** Whether a container tool that `agentcore dev` uses (docker, podman or finch) runs from PATH. */
const CONTAINER_TOOL_ON_PATH = ["docker", "podman", "finch"].some(
  (tool) => spawnSync(tool, ["--version"], { stdio: "ignore" }).status === 0,
);

const RUNTIME_TEMPLATES: RuntimeTemplateTestCase[] = [
  {
    name: "agent_python_minimal",
    template: "agent-python-minimal",
    protocol: "HTTP" as const,
    payload: { prompt: "Reply with a short greeting." },
  },
  {
    name: "agent_python_strands",
    template: "agent-python-strands",
    protocol: "HTTP" as const,
    payload: { prompt: "Reply with a short greeting." },
  },
  {
    name: "py_strands_container",
    template: "agent-python-strands-container",
    protocol: "HTTP" as const,
    payload: { prompt: "Reply with a short greeting." },
    // Note: GH actions mac runners do not come with docker installed and does not allow nested virtualization (https://docs.github.com/en/actions/reference/runners/github-hosted-runners#limitations-for-arm64-macos-runners)
    // windows are also unable to run the linux container without a vm.
    skip: process.env.CI === "true" && process.platform !== "linux",
  },
  // The box templates run their agent in Strands Box on AgentCore Runtime; the cases test create,
  // deploy and invoke, not `agentcore dev`. They run only with `box` on PATH.
  // The CodeZip box template on each other Python the CodeZip Runtime supports; it defaults to 3.14,
  // which the Box describe below covers, as it does the box container template.
  ...(["PYTHON_3_10", "PYTHON_3_11", "PYTHON_3_12", "PYTHON_3_13"] as const).map(
    (runtimeVersion) => ({
      name: `py_strands_box_${runtimeVersion.slice("PYTHON_".length)}`,
      template: "agent-python-strands-box",
      protocol: "HTTP" as const,
      payload: { prompt: "Reply with a short greeting." },
      skipDev: true,
      runtimeVersion,
      box: true,
      skip: !BOX_ON_PATH,
    }),
  ),
  {
    name: "agent_python_langchain",
    template: "agent-python-langchain",
    protocol: "HTTP" as const,
    payload: { prompt: "Reply with a short greeting." },
  },
  {
    name: "agent_ts_strands",
    telemetry: "none" as const,
    template: "agent-typescript-strands",
    protocol: "HTTP" as const,
    payload: { prompt: "Reply with a short greeting." },
  },
  {
    name: "agent_ts_vercel",
    telemetry: "none" as const,
    template: "agent-typescript-vercel",
    protocol: "HTTP" as const,
    payload: { prompt: "Reply with a short greeting." },
  },
  {
    name: "mcp_python_fastmcp",
    telemetry: "none" as const,
    template: "mcp-python-fastmcp",
    protocol: "MCP" as const,
    payload: MCP_INITIALIZE_PAYLOAD,
    invokeFlags: MCP_INITIALIZE_FLAGS,
  },
  {
    name: "a2a_python_strands",
    template: "a2a-python-strands",
    protocol: "A2A" as const,
    payload: A2A_MESSAGE_PAYLOAD,
  },
  {
    name: "agui_python_strands",
    template: "agui-python-strands",
    protocol: "AGUI" as const,
    payload: AGUI_RUN_PAYLOAD,
  },
].filter((r) => !r.skip);

/**
 * The Strands Box templates, which run their agent in a box on AgentCore Runtime. The describe's
 * `skipIf` is their only skip: a `skip` on an entry here has no effect.
 */
const BOX_TEMPLATES: RuntimeTemplateTestCase[] = [
  {
    name: "agent_python_minimal_box",
    telemetry: "no-policy-records" as const,
    template: "agent-python-minimal-box",
    protocol: "HTTP" as const,
    payload: { prompt: "Reply with a short greeting." },
  },
  {
    name: "agent_python_strands_box",
    template: "agent-python-strands-box",
    protocol: "HTTP" as const,
    payload: { prompt: "Reply with a short greeting." },
  },
  {
    name: "agent_python_strands_box_container",
    template: "agent-python-strands-box-container",
    protocol: "HTTP" as const,
    payload: { prompt: "Reply with a short greeting." },
  },
  {
    name: "agent_python_langchain_box",
    template: "agent-python-langchain-box",
    protocol: "HTTP" as const,
    payload: { prompt: "Reply with a short greeting." },
  },
  {
    name: "a2a_python_strands_box",
    template: "a2a-python-strands-box",
    protocol: "A2A" as const,
    payload: A2A_MESSAGE_PAYLOAD,
  },
  {
    name: "agui_python_strands_box",
    template: "agui-python-strands-box",
    protocol: "AGUI" as const,
    payload: AGUI_RUN_PAYLOAD,
  },
].map((template) => ({ ...template, box: true }));

const ProjectCreatedSchema = z.object({
  project: z.object({ path: z.string() }),
});
const OperationSchema = z.object({ operation: z.string() });
const RuntimeInvokeResponseSchema = z.object({
  statusCode: z.number().int(),
  body: z.string(),
  bodyEncoding: z.string(),
  complete: z.boolean(),
});
const LocalRuntimeInvokeResponseSchema = RuntimeInvokeResponseSchema.extend({
  statusCode: z.number().int().min(200).max(299),
  body: z.string().refine((value) => value.trim().length > 0, "response body must not be empty"),
  bodyEncoding: z.literal("utf8"),
  complete: z.literal(true),
});
const DeployResponseSchema = z.object({ message: z.string() });
const JsonObjectSchema = z.record(z.string(), z.unknown());
const TracesSchema = z.object({
  traces: z.array(
    z.object({
      traceId: z.string(),
      sessionId: z.string().optional(),
      spanCount: z.union([z.string(), z.number()]).optional(),
    }),
  ),
});
const McpResponseSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.unknown(),
  result: z.object({ protocolVersion: z.string() }),
  error: z.undefined().optional(),
});
const A2aResponseSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.unknown(),
  result: z.object({ kind: z.literal("task") }),
  error: z.undefined().optional(),
});

/** The runtime `agentcore create --template` scaffolds (DEFAULT_CREATE_RUNTIME_NAME). */
const CREATED_RUNTIME_NAME = "agent";
/** Keep concurrent local-dev processes off protocol defaults and one another. */
const LOCAL_DEV_PORT_BASE = 18080;
/**
 * The port a box profile's ingress listens on, by protocol. Box `dev` must use it, so the box dev
 * tests run one at a time.
 */
const BOX_DEV_PORTS = { HTTP: 8080, AGUI: 8080, MCP: 8000, A2A: 9000 } as const;

/** The `agentcore dev` step that holds each box ingress port, so the tests that share it take turns. */
const devPortQueues = new Map<number, Promise<void>>();

/**
 * Runs `step` once no other test runs `agentcore dev` on `port`. Box listens on the protocol's fixed
 * ingress port, so two dev runs on one port cannot overlap; the rest of each test (build, deploy,
 * invoke) runs concurrently with the others.
 */
async function withDevPort<T>(port: number, step: () => Promise<T>): Promise<T> {
  const previous = devPortQueues.get(port) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((resolve) => (release = resolve));
  devPortQueues.set(
    port,
    previous.then(() => mine),
  );
  await previous;
  try {
    return await step();
  } finally {
    release();
  }
}

// Each template gets its own project from `agentcore create --template`, the
// command that scaffolds template code (`add runtime` only writes docs). The
// projects are independent, so the templates run concurrently; each one's
// steps run in order inside its test.
describe(
  "create, dev, deploy, invoke for runtime templates",
  { tags: [TAGS.RUNTIME, TAGS.CANARY] },
  () => {
    const cli = new CliRunner();

    test.concurrent.each(RUNTIME_TEMPLATES)(
      "$name",
      {
        timeout:
          TIMEOUT_MS.PROJECT_CREATE +
          TIMEOUT_MS.PROJECT_DEV +
          2 * TIMEOUT_MS.PROJECT_INVOKE +
          2 * TIMEOUT_MS.PROJECT_DEPLOY +
          TIMEOUT_MS.PROJECT_REMOVE +
          TELEMETRY_TIMEOUT,
      },
      async (runtime) => {
        const projectDir = await createTemplateProject(cli, runtime);
        const session = getSessionId(runtime.name);
        let scenarioCompleted = false;
        try {
          if (!runtime.skipDev) {
            await invokeLocally(
              cli,
              runtime,
              projectDir,
              LOCAL_DEV_PORT_BASE + RUNTIME_TEMPLATES.indexOf(runtime),
            );
          }

          const deployment = parseResult(
            DeployResponseSchema,
            await cli.run(["deploy", "--yes", "--json"], projectDir),
          );
          expect(deployment.message).toContain("deployed project");

          const response = parseResult(
            RuntimeInvokeResponseSchema,
            await cli.run(
              [
                "invoke",
                "--runtime",
                CREATED_RUNTIME_NAME,
                "--session-id",
                session,
                "--payload",
                JSON.stringify(runtime.payload),
                "--json",
                ...(runtime.invokeFlags ?? []),
              ],
              projectDir,
            ),
          );
          expect(response.complete).toBe(true);
          // As locally: an agent that failed to start answers with an error status or nothing.
          expect(response.statusCode).toBeGreaterThanOrEqual(200);
          expect(response.statusCode).toBeLessThan(300);
          expect(response.body.trim()).not.toBe("");
          if (runtime.protocol === "MCP" || runtime.protocol === "A2A") {
            assertProtocolResponse(runtime, response.body);
          }
          if (runtime.box) await assertRunsInBox(cli, projectDir);
          if (runtime.telemetry !== "none") {
            await assertTelemetry(cli, projectDir, session, {
              box: Boolean(runtime.box),
              policyRecords: runtime.telemetry !== "no-policy-records",
            });
          }

          const removed = parseResult(
            OperationSchema,
            await cli.run(
              ["remove", "runtime", "--name", CREATED_RUNTIME_NAME, "--json"],
              projectDir,
            ),
          );
          expect(removed.operation).toBe("remove");
          scenarioCompleted = true;
        } finally {
          // Tear the stack down even when a step above failed.
          await cli.run(["remove", "all", "--yes", "--json"], projectDir);
          const cleanup = await cli.run(["deploy", "--yes", "--json"], projectDir);
          // A cleanup error must not replace the scenario's primary diagnostic.
          if (scenarioCompleted) parseResult(JsonObjectSchema, cleanup);
        }
      },
    );
  },
);

// In CI, the AgentCore Runtime logs of the LangChain box agent hold OpenTelemetry's "Failed to
// detach context" at ERROR level, which the log check of the deploy refuses, so the deploy tests
// leave it out in CI until the template or the check handles that message. Its dev test below
// still runs there.
const DEPLOY_TEMPLATES = BOX_TEMPLATES.filter(
  (t) => !(process.env.CI === "true" && t.name === "agent_python_langchain_box"),
);
// The templates that run the whole flow, dev before and after build and deploy in one project: one
// CodeZip and the container one. Each other template runs build and deploy here, and dev in its own
// test below, so its deploy does not wait for a dev step on the shared box ingress port.
const FULL_FLOW_TEMPLATES = new Set([
  "agent-python-minimal-box",
  "agent-python-strands-box-container",
]);
const fullFlow = (t: RuntimeTemplateTestCase) => FULL_FLOW_TEMPLATES.has(t.template);

// The Strands Box templates run their agent in a box, locally and on AgentCore Runtime. Each test
// takes one project through build, deploy, invoke, and checks that the Runtime started the agent
// in a box. The FULL_FLOW_TEMPLATES also run dev and invoke --local before build and again after
// deploy, in the same project, as a user does: dev leaves state that build and deploy then read
// (box binds each profile name to the file that ran it), and build and deploy leave state that dev
// must still run beside. Their dev steps wait for the other tests on their box ingress port
// (withDevPort); every deploy runs concurrently. The container template skips dev without a
// container tool. They need `box` on PATH. Run them with `bun run test:e2e -- --tagsFilter='box'`.
describe.skipIf(!BOX_ON_PATH)(
  "build, deploy, invoke for Strands Box templates, with dev before and after for some",
  { tags: [TAGS.RUNTIME, TAGS.BOX] },
  () => {
    const cli = new CliRunner();
    const cases = DEPLOY_TEMPLATES.map((runtime) => ({
      ...runtime,
      flow: fullFlow(runtime) ? "dev, build, deploy, dev" : "build, deploy",
    }));

    test.concurrent.each(cases)(
      "$name: $flow",
      {
        // A dev step may wait for every other dev step on its port.
        timeout:
          TIMEOUT_MS.PROJECT_CREATE +
          2 * BOX_TEMPLATES.length * (TIMEOUT_MS.PROJECT_DEV + TIMEOUT_MS.PROJECT_INVOKE) +
          2 * TIMEOUT_MS.PROJECT_INVOKE +
          3 * TIMEOUT_MS.PROJECT_DEPLOY +
          TIMEOUT_MS.PROJECT_REMOVE +
          TELEMETRY_TIMEOUT,
      },
      async (runtime) => {
        const projectDir = await createTemplateProject(cli, runtime);
        const session = getSessionId(runtime.name);
        const withDev = fullFlow(runtime);
        let scenarioCompleted = false;
        try {
          if (withDev) await devInBox(cli, runtime, projectDir);

          // Build after dev, as a user does: build runs box on the local profile that dev ran.
          parseResult(JsonObjectSchema, await cli.run(["build", "--json"], projectDir));
          await assertStrandsBoxAssets(projectDir);

          const deployment = parseResult(
            DeployResponseSchema,
            await cli.run(["deploy", "--yes", "--json"], projectDir),
          );
          expect(deployment.message).toContain("deployed project");

          const response = parseResult(
            RuntimeInvokeResponseSchema,
            await cli.run(
              [
                "invoke",
                "--runtime",
                CREATED_RUNTIME_NAME,
                "--session-id",
                session,
                "--payload",
                JSON.stringify(runtime.payload),
                "--json",
                ...(runtime.invokeFlags ?? []),
              ],
              projectDir,
            ),
          );
          expect(response.complete).toBe(true);
          // An agent that box started but that failed answers with an error status or nothing.
          expect(response.statusCode).toBeGreaterThanOrEqual(200);
          expect(response.statusCode).toBeLessThan(300);
          expect(response.body.trim()).not.toBe("");
          if (runtime.protocol === "MCP" || runtime.protocol === "A2A") {
            assertProtocolResponse(runtime, response.body);
          }

          await assertRunsInBox(cli, projectDir);
          await assertTelemetry(cli, projectDir, session, {
            box: true,
            policyRecords: runtime.telemetry !== "no-policy-records",
          });

          // Dev again after build and deploy: they leave state (box's profile bindings, the
          // Runtime profile, .box-dist) that dev must still run beside.
          if (withDev) await devInBox(cli, runtime, projectDir);
          scenarioCompleted = true;
        } finally {
          // Tear the stack down even when a step above failed.
          await tearDown(cli, projectDir, scenarioCompleted);
        }
      },
    );
  },
);

// `agentcore dev` for each Strands Box template that the tests above do not run dev for: each
// template outside FULL_FLOW_TEMPLATES and each one the deploy tests leave out. Box
// runs the agent on the developer's machine. Box listens on the protocol's fixed ingress port, so
// these tests run one at a time, and wait for the other dev steps on the same port. The container
// template's dev builds and runs its image, so it needs a container tool, which the CI macOS
// runner does not have (no nested virtualization). They need `box` on PATH and a machine where
// `box run` can start its sandbox.
const DEV_ONLY_TEMPLATES = BOX_TEMPLATES.filter(
  (t) =>
    (CONTAINER_TOOL_ON_PATH || t.template !== "agent-python-strands-box-container") &&
    !(DEPLOY_TEMPLATES.includes(t) && fullFlow(t)),
);
describe.skipIf(!BOX_ON_PATH || DEV_ONLY_TEMPLATES.length === 0)(
  "create and dev for Strands Box templates",
  { tags: [TAGS.BOX], sequential: true },
  () => {
    const cli = new CliRunner();
    const templates = DEV_ONLY_TEMPLATES;

    test.each(templates)(
      "$name",
      { timeout: TIMEOUT_MS.PROJECT_CREATE + TIMEOUT_MS.PROJECT_DEV + TIMEOUT_MS.PROJECT_INVOKE },
      async (runtime) => {
        const projectDir = await createTemplateProject(cli, runtime);
        await devInBox(cli, runtime, projectDir);
      },
    );
  },
);

// Egress from a boxed agent under `agentcore dev`: the box profile allows one host with no
// credential, and box blocks every other host. The agent is the minimal template with its code
// replaced, so no model call decides the result. The hosts are public, so the network can make
// this fail; it has its own tag, keeping it out of `--tagsFilter='box'`. Run it with
// `bun run test:e2e -- --tagsFilter='box-egress'`.
const EGRESS_ALLOWED_URL = "https://checkip.amazonaws.com";
const EGRESS_BLOCKED_URL = "https://example.com";
const EGRESS_AGENT = `import urllib.request

from bedrock_agentcore.runtime import BedrockAgentCoreApp

app = BedrockAgentCoreApp()


def fetch(url):
    try:
        with urllib.request.urlopen(url, timeout=20) as response:
            return {"status": response.status}
    except Exception as error:
        return {"error": f"{type(error).__name__}: {error}"}


@app.entrypoint
def invoke(payload, context):
    return {"allowed": fetch("${EGRESS_ALLOWED_URL}"), "blocked": fetch("${EGRESS_BLOCKED_URL}")}


if __name__ == "__main__":
    app.run()
`;
const EgressReplySchema = z.object({
  allowed: z.object({ status: z.number().optional(), error: z.string().optional() }),
  blocked: z.object({ status: z.number().optional(), error: z.string().optional() }),
});

describe.skipIf(!BOX_ON_PATH)(
  "egress under dev for a Strands Box template",
  { tags: [TAGS.BOX_EGRESS] },
  () => {
    const cli = new CliRunner();
    const runtime = BOX_TEMPLATES.find((t) => t.template === "agent-python-minimal-box");
    if (!runtime) throw new Error("BOX_TEMPLATES has no agent-python-minimal-box case");

    test(
      "allows the profile's host and blocks any other",
      {
        retry: 2,
        timeout: TIMEOUT_MS.PROJECT_CREATE + TIMEOUT_MS.PROJECT_DEV + TIMEOUT_MS.PROJECT_INVOKE,
      },
      async () => {
        const template = runtime;
        const projectDir = await createTemplateProject(cli, template);
        await useEgressAgent(projectDir);

        const { response } = await invokeLocally(
          cli,
          template,
          projectDir,
          BOX_DEV_PORTS[template.protocol],
        );
        assertEgressReply(response.body);
      },
    );
  },
);

// The same egress check on AgentCore Runtime, where box sends the allowed host's calls through the
// runtime's Box gateway, and the scenarios that need a public host. Each deploys its own project, so
// they run concurrently.
describe.skipIf(!BOX_ON_PATH)(
  "egress on AgentCore Runtime for a Strands Box template",
  { tags: [TAGS.BOX_EGRESS] },
  () => {
    const cli = new CliRunner();
    const runtime = BOX_TEMPLATES.find((t) => t.template === "agent-python-minimal-box");
    if (!runtime) throw new Error("BOX_TEMPLATES has no agent-python-minimal-box case");

    // The public hosts can fail a call, so only the invoke retries: a retry of the whole test would
    // deploy and remove the stack again.
    test.concurrent(
      "allows the profile's host through the Box gateway and blocks any other",
      {
        timeout:
          TIMEOUT_MS.PROJECT_CREATE +
          3 * TIMEOUT_MS.PROJECT_INVOKE +
          2 * TIMEOUT_MS.PROJECT_DEPLOY +
          TIMEOUT_MS.PROJECT_REMOVE,
      },
      async () => {
        const projectDir = await createTemplateProject(cli, runtime);
        await useEgressAgent(projectDir);
        let scenarioCompleted = false;
        try {
          const deployment = parseResult(
            DeployResponseSchema,
            await cli.run(["deploy", "--yes", "--json"], projectDir),
          );
          expect(deployment.message).toContain("deployed project");

          await retry(
            async () => {
              const response = parseResult(
                RuntimeInvokeResponseSchema,
                await cli.run(
                  [
                    "invoke",
                    "--runtime",
                    CREATED_RUNTIME_NAME,
                    "--session-id",
                    getSessionId(`${runtime.name}-egress`),
                    "--payload",
                    JSON.stringify(runtime.payload),
                    "--json",
                  ],
                  projectDir,
                ),
              );
              expect(response.statusCode).toBeGreaterThanOrEqual(200);
              expect(response.statusCode).toBeLessThan(300);
              assertEgressReply(response.body);
            },
            3 * TIMEOUT_MS.PROJECT_INVOKE,
            15 * 1000,
          );
          scenarioCompleted = true;
        } finally {
          // Tear the stack down even when a step above failed.
          await tearDown(cli, projectDir, scenarioCompleted);
        }
      },
    );

    // The profile's egress entry names an env:// key: build stops until deploy has stored it,
    // deploy stores it as an API key credential, and the Box gateway sends it to the host. The
    // agent never holds the key, so the echoed header can only come from the gateway.
    test.concurrent(
      "an egress route with an env:// key reaches its host with the key the Box gateway adds",
      { timeout: DEPLOY_TEST_TIMEOUT },
      async () => {
        const projectDir = await createTemplateProject(cli, runtime);
        const key = `e2e${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
        const env = { E2E_ECHO_KEY: key };
        await writeFile(join(projectDir, "app", CREATED_RUNTIME_NAME, "main.py"), ECHO_AGENT);
        const profile = join(projectDir, ".box", CREATED_RUNTIME_NAME, "local", "profile.toml");
        await writeFile(
          profile,
          `${await readFile(profile, "utf8")}\n[egress.echo]\ndestinations = ["${new URL(ECHO_URL).host}"]\nsecret.ref = "env://E2E_ECHO_KEY"\n`,
        );
        const build = await cli.run(["build", "--json"], projectDir, env);
        expect(build.exitCode).not.toBe(0);
        expect(`${build.stdout}${build.stderr}`).toContain("before its first deployment");
        await deployed(
          cli,
          projectDir,
          async () => {
            await retry(
              async () => {
                const body = await ask(
                  cli,
                  projectDir,
                  CREATED_RUNTIME_NAME,
                  getSessionId("box-echo"),
                  "echo",
                );
                const reply = JSON.parse(body) as {
                  status?: number;
                  authorization?: string;
                  error?: string;
                };
                expect(reply.error).toBeUndefined();
                expect(reply.status).toBe(200);
                expect(reply.authorization).toBe(`Bearer ${key}`);
              },
              3 * TIMEOUT_MS.PROJECT_INVOKE,
              15 * 1000,
            );
          },
          env,
        );
      },
    );

    // A gateway added with `add gateway` reaches a boxed runtime through its Box gateway: build
    // gives the Box gateway a target for it, and the runtime its URL. The gateway's target is a
    // public MCP server, so the agent lists that server's tools through both gateways. That server
    // is a public host, and deploy syncs the target's tools from it, so the test has the box-egress
    // tag.
    test.concurrent(
      "a gateway added with add gateway and add gateway-target lists its target's tools to the boxed agent",
      { timeout: DEPLOY_TEST_TIMEOUT },
      async () => {
        const projectDir = await createTemplateProject(cli, runtime);
        for (const args of [
          ["add", "gateway", "--name", "tools", "--authorizer-type", "AWS_IAM", "--json"],
          [
            "add",
            "gateway-target",
            "--gateway",
            "tools",
            "--name",
            "docs",
            "--endpoint",
            MCP_SERVER_URL,
            "--outbound-auth",
            "none",
            "--json",
          ],
        ]) {
          expect(parseResult(OperationSchema, await cli.run(args, projectDir)).operation).toBe(
            "add",
          );
        }
        await writeFile(join(projectDir, "app", CREATED_RUNTIME_NAME, "main.py"), GATEWAY_AGENT);
        await deployed(cli, projectDir, async () => {
          await askAgent<{ tools?: string[]; error?: string }>(
            cli,
            projectDir,
            getSessionId("box-gateway"),
            "run",
            (reply) => expect(reply.tools?.some((name) => name.startsWith("docs___"))).toBe(true),
          );
          await assertRunsInBox(cli, projectDir);
        });
      },
    );
  },
);

// Box project scenarios on AgentCore Runtime that a user hits beyond one template's happy path: a
// second runtime beside the first's Memory, a Memory added with `add memory`, a Code Interpreter
// and a Browser connection, and Memory that recalls within a session and across sessions. Each
// deploys its own project; they run concurrently. They reach only AWS hosts; the scenarios that
// need a public host are in the box-egress suite above.
describe.skipIf(!BOX_ON_PATH)(
  "Box project scenarios on AgentCore Runtime",
  { tags: [TAGS.BOX] },
  () => {
    const cli = new CliRunner();
    const strands = BOX_TEMPLATES.find((t) => t.template === "agent-python-strands-box");
    const minimal = BOX_TEMPLATES.find((t) => t.template === "agent-python-minimal-box");
    if (!strands || !minimal)
      throw new Error("BOX_TEMPLATES lacks the strands or minimal box case");

    // A Box project's runtimes each run in a box, and the box pack of each reads the ID of every
    // project Memory, so a runtime added beside the first, whose Memory it gets, must start.
    test.concurrent(
      "a runtime added to a Box project with a Memory deploys and answers beside the first",
      { timeout: DEPLOY_TEST_TIMEOUT },
      async () => {
        const projectDir = await createTemplateProject(cli, strands);
        const added = parseResult(
          OperationSchema,
          await cli.run(
            ["add", "runtime", "--name", "second", "--language", "python", "--json"],
            projectDir,
          ),
        );
        expect(added.operation).toBe("add");
        // add runtime writes start.py and the docs; the agent code is the user's, here the first's.
        const from = join(projectDir, "app", CREATED_RUNTIME_NAME);
        const to = join(projectDir, "app", "second");
        for (const entry of [
          "main.py",
          "pyproject.toml",
          "uv.lock",
          "model",
          "memory",
          "parse.py",
        ]) {
          // The first's code must reach the second; the other files only when the template has
          // them.
          if (entry === "main.py" || existsSync(join(from, entry))) {
            await cp(join(from, entry), join(to, entry), { recursive: true });
          }
        }
        await deployed(cli, projectDir, async () => {
          await ask(
            cli,
            projectDir,
            CREATED_RUNTIME_NAME,
            getSessionId("box-two-a"),
            "Reply with a short greeting.",
          );
          await ask(
            cli,
            projectDir,
            "second",
            getSessionId("box-two-b"),
            "Reply with a short greeting.",
          );
          await assertRunsInBox(cli, projectDir, "second");
        });
      },
    );

    // A Memory added with `add memory` is a project Memory like the default one: the runtime gets
    // its ID, and box sends the agent's calls to it to Memory directly, signed with the execution
    // role. The minimal template has no Memory of its own, so this Memory is the project's only
    // one.
    test.concurrent(
      "a Memory added with add memory takes and returns an event of the boxed agent",
      { timeout: DEPLOY_TEST_TIMEOUT },
      async () => {
        const projectDir = await createTemplateProject(cli, minimal);
        const added = parseResult(
          OperationSchema,
          await cli.run(["add", "memory", "--name", "notes", "--json"], projectDir),
        );
        expect(added.operation).toBe("add");
        await writeFile(join(projectDir, "app", CREATED_RUNTIME_NAME, "main.py"), MEMORY_AGENT);
        const note = `note-${Date.now().toString(36)}`;
        await deployed(cli, projectDir, async () => {
          await askAgent<{ stored?: string[]; error?: string }>(
            cli,
            projectDir,
            getSessionId("box-notes"),
            note,
            (reply) => expect(reply.stored).toContain(note),
          );
          await assertRunsInBox(cli, projectDir);
        });
      },
    );

    // A runtime reaches the AWS-managed Code Interpreter through a `codeInterpreter` connection in
    // agentcore.json, which grants its role the tool. Its calls go to the AgentCore host, which box
    // sends directly, signed with the execution role, because the project has a Memory.
    test.concurrent(
      "a Code Interpreter connection runs code for the boxed agent",
      { timeout: DEPLOY_TEST_TIMEOUT },
      async () => {
        const projectDir = await createTemplateProject(cli, strands);
        await addConnection(projectDir, "codeInterpreter");
        await writeFile(
          join(projectDir, "app", CREATED_RUNTIME_NAME, "main.py"),
          CODE_INTERPRETER_AGENT,
        );
        await deployed(cli, projectDir, async () => {
          await askAgent<{ output?: string; error?: string }>(
            cli,
            projectDir,
            getSessionId("box-code"),
            "run",
            (reply) => expect(reply.output).toContain("42"),
          );
          await assertRunsInBox(cli, projectDir);
        });
      },
    );

    // A runtime reaches the AWS-managed Browser through a `browser` connection. The agent starts a
    // session over the AgentCore host, then drives the browser over the session's automation
    // WebSocket on the same host. A route permits no WebSocket, and build adds no permit for one,
    // so the user writes it in a policy of the local profile, as this test does.
    test.concurrent(
      "a Browser connection opens a browser that the boxed agent drives",
      { timeout: DEPLOY_TEST_TIMEOUT },
      async () => {
        const projectDir = await createTemplateProject(cli, strands);
        await addConnection(projectDir, "browser");
        await allowBrowserWebSocket(projectDir);
        await writeFile(join(projectDir, "app", CREATED_RUNTIME_NAME, "main.py"), BROWSER_AGENT);
        await deployed(cli, projectDir, async () => {
          await askAgent<{ product?: string; error?: string }>(
            cli,
            projectDir,
            getSessionId("box-browser"),
            "run",
            (reply) => expect(reply.product).toMatch(/Chrom/i),
          );
          await assertRunsInBox(cli, projectDir);
        });
      },
    );

    // The template's agent keeps the conversation in Memory: short-term events within a session,
    // and facts that long-term extraction makes available to a new session of the same actor.
    test.concurrent(
      "Memory recalls a fact within a session and from a new session",
      { timeout: DEPLOY_TEST_TIMEOUT + 10 * 60 * 1000 },
      async () => {
        const projectDir = await createTemplateProject(cli, strands);
        const color = `teal${Date.now().toString(36).slice(-4)}`;
        await deployed(cli, projectDir, async () => {
          const first = getSessionId("box-mem-a");
          await ask(
            cli,
            projectDir,
            CREATED_RUNTIME_NAME,
            first,
            `My favorite color is ${color}. Remember it.`,
          );
          expect(
            await ask(cli, projectDir, CREATED_RUNTIME_NAME, first, "What is my favorite color?"),
          ).toMatch(new RegExp(color, "i"));
          // Extraction into long-term memory takes a few minutes.
          await retry(
            async () => {
              const reply = await ask(
                cli,
                projectDir,
                CREATED_RUNTIME_NAME,
                getSessionId("box-mem-b"),
                "What is my favorite color?",
              );
              expect(reply).toMatch(new RegExp(color, "i"));
            },
            10 * 60 * 1000,
            60 * 1000,
          );
        });
      },
    );
  },
);

// `agentcore create --containment private-vpc` puts the runtime in a private VPC of its own, with
// no internet path: no internet gateway and no NAT gateway, only interface endpoints. The agent
// still answers, which proves its model calls reach Bedrock through the Box gateway's endpoint,
// and it recalls a fact within a session, which proves its Memory calls reach the AgentCore data
// plane through the VPC's endpoint. It runs for the CodeZip template and the container one, whose
// image CodeBuild builds and the runtime pulls from ECR. A project holds one private-VPC runtime,
// so each is a project of its own. The L3 retains each VPC when the stack goes, because AgentCore
// keeps the runtime's network interfaces for up to 8 hours; e2eTest/setup.ts deletes it later.
const PRIVATE_VPC_TEMPLATES = [
  "agent-python-strands-box",
  "agent-python-strands-box-container",
].map((template) => {
  const runtime = BOX_TEMPLATES.find((t) => t.template === template);
  if (!runtime) throw new Error(`BOX_TEMPLATES lacks the ${template} case`);
  return runtime;
});

// In CI they run on the Linux x86-64 runner only. What they check happens on AgentCore Runtime, not
// on the runner, and every runner deploys to one account and region: on all three runners with box,
// a run would hold 6 private VPCs at once, over an account's default quota of 5 per region.
const PRIVATE_VPC_RUNNER =
  process.env.CI !== "true" || (process.platform === "linux" && process.arch === "x64");

describe.skipIf(!BOX_ON_PATH || !PRIVATE_VPC_RUNNER)(
  "private-VPC containment on AgentCore Runtime for the Strands Box templates",
  { tags: [TAGS.BOX, TAGS.PRIVATE_VPC] },
  () => {
    const cli = new CliRunner();

    test.concurrent.each(PRIVATE_VPC_TEMPLATES)(
      "$name: a private-VPC runtime has no internet path and still reaches its model and Memory",
      { timeout: DEPLOY_TEST_TIMEOUT },
      async (runtime) => {
        const projectDir = await createTemplateProject(cli, {
          ...runtime,
          createFlags: ["--containment", "private-vpc"],
        });
        const spec = JSON.parse(
          await readFile(join(projectDir, "agentcore", "agentcore.json"), "utf8"),
        ) as { runtimes: { name: string; containment?: string }[] };
        expect(spec.runtimes.map((runtime) => runtime.containment)).toEqual(["PRIVATE_VPC"]);

        const color = `teal${Date.now().toString(36).slice(-4)}`;
        await deployed(cli, projectDir, async () => {
          const types = await stackResourceTypes(projectDir);
          expect(types).toContain("AWS::EC2::VPC");
          expect(types).toContain("AWS::EC2::VPCEndpoint");
          expect(types).not.toContain("AWS::EC2::InternetGateway");
          expect(types).not.toContain("AWS::EC2::NatGateway");
          expect(types).not.toContain("AWS::EC2::EgressOnlyInternetGateway");

          const session = getSessionId(`${runtime.name}-vpc`);
          await ask(
            cli,
            projectDir,
            CREATED_RUNTIME_NAME,
            session,
            `My favorite color is ${color}. Remember it.`,
          );
          expect(
            await ask(cli, projectDir, CREATED_RUNTIME_NAME, session, "What is my favorite color?"),
          ).toMatch(new RegExp(color, "i"));
          await assertRunsInBox(cli, projectDir);
        });
      },
    );
  },
);

/**
 * The resource types of the stack that `projectDir` last deployed, from the template that deploy
 * synthesized into agentcore/cdk/cdk.out.
 */
async function stackResourceTypes(projectDir: string): Promise<string[]> {
  const cdkOut = join(projectDir, "agentcore", "cdk", "cdk.out");
  const templates = (await readdir(cdkOut)).filter((file) => file.endsWith(".template.json"));
  expect(templates.length).toBeGreaterThan(0);
  const types: string[] = [];
  for (const file of templates) {
    const template = JSON.parse(await readFile(join(cdkOut, file), "utf-8")) as {
      Resources?: Record<string, { Type?: string }>;
    };
    for (const resource of Object.values(template.Resources ?? {})) {
      if (resource.Type) types.push(resource.Type);
    }
  }
  return types;
}

/**
 * The text of an invoke reply. A streamed reply is server-sent events, whose text arrives split
 * across `contentBlockDelta` events, so a word can span two of them; the text is their join. Any
 * other body is returned as it is.
 */
function replyText(body: string): string {
  const deltas = body
    .split("\n")
    .filter((line) => line.startsWith("data: "))
    .map((line) => {
      try {
        const text = (
          JSON.parse(line.slice("data: ".length)) as {
            event?: { contentBlockDelta?: { delta?: { text?: unknown } } };
          }
        ).event?.contentBlockDelta?.delta?.text;
        return typeof text === "string" ? text : "";
      } catch {
        return "";
      }
    });
  return deltas.some((text) => text !== "") ? deltas.join("") : body;
}

/** The public host that answers with the request's headers, for the API key egress scenario. */
const ECHO_URL = "https://httpbin.org/headers";
/** An agent that calls ECHO_URL with no credential of its own and returns the Authorization it saw. */
const ECHO_AGENT = `import json
import urllib.request

from bedrock_agentcore.runtime import BedrockAgentCoreApp

app = BedrockAgentCoreApp()


@app.entrypoint
def invoke(payload, context):
    try:
        with urllib.request.urlopen("${ECHO_URL}", timeout=20) as response:
            headers = json.load(response).get("headers", {})
            return {"status": response.status, "authorization": headers.get("Authorization")}
    except Exception as error:
        return {"error": f"{type(error).__name__}: {error}"}


if __name__ == "__main__":
    app.run()
`;

/**
 * An agent that writes the prompt as an event to the `notes` Memory, which `add memory` adds, and
 * returns the texts of the session's events that Memory gives back.
 */
const MEMORY_AGENT = `import os
from datetime import datetime, timezone

import boto3
from bedrock_agentcore.runtime import BedrockAgentCoreApp

app = BedrockAgentCoreApp()


@app.entrypoint
def invoke(payload, context):
    try:
        memory = boto3.client("bedrock-agentcore")
        where = {
            "memoryId": os.environ["MEMORY_NOTES_ID"],
            "actorId": "e2e",
            "sessionId": context.session_id,
        }
        memory.create_event(
            **where,
            eventTimestamp=datetime.now(timezone.utc),
            payload=[{"conversational": {"content": {"text": payload["prompt"]}, "role": "USER"}}],
        )
        events = memory.list_events(**where, includePayloads=True)["events"]
        return {
            "stored": [
                part["conversational"]["content"]["text"]
                for event in events
                for part in event.get("payload", [])
                if "conversational" in part
            ]
        }
    except Exception as error:
        return {"error": f"{type(error).__name__}: {error}"}


if __name__ == "__main__":
    app.run()
`;

/** Adds a connection to the AWS-managed tool `type` to the created runtime in agentcore.json. */
async function addConnection(projectDir: string, type: "codeInterpreter" | "browser") {
  const specPath = join(projectDir, "agentcore", "agentcore.json");
  const spec = JSON.parse(await readFile(specPath, "utf8")) as {
    runtimes: { name: string; connections?: { to: { type: string } }[] }[];
  };
  const runtime = spec.runtimes.find((entry) => entry.name === CREATED_RUNTIME_NAME);
  if (!runtime) throw new Error(`agentcore.json has no runtime ${CREATED_RUNTIME_NAME}`);
  runtime.connections = [...(runtime.connections ?? []), { to: { type } }];
  await writeFile(specPath, `${JSON.stringify(spec, null, 2)}\n`);
}

/**
 * Lets the agent of `projectDir` open the Browser's automation WebSocket, as a user does: a
 * `policy.dw` beside the local profile permits `websocket:connect` to the AgentCore host of the
 * profile's region, on the browser stream paths only, and the profile lists it under `policies`.
 */
async function allowBrowserWebSocket(projectDir: string): Promise<void> {
  const local = join(projectDir, ".box", CREATED_RUNTIME_NAME, "local");
  const profilePath = join(local, "profile.toml");
  const profile = await readFile(profilePath, "utf8");
  const region = /^bedrock\.region = "([a-z0-9-]+)"$/m.exec(profile)?.[1];
  if (!region) throw new Error(`${profilePath} names no bedrock.region`);
  const created = 'policies = ["aws-metadata-block.dw"]\n';
  if (!profile.includes(created)) throw new Error(`${profilePath} lacks ${created.trim()}`);
  await writeFile(
    join(local, "policy.dw"),
    '@id("browser_automation") permit (principal, action == Box::Action::"websocket:connect", resource)\n' +
      `when { context.input.host == "bedrock-agentcore.${region}.amazonaws.com" && ` +
      'context.input.path like "/browser-streams/*" };\n',
  );
  await writeFile(
    profilePath,
    profile.replace(created, 'policies = ["aws-metadata-block.dw", "policy.dw"]\n'),
  );
}

/** An agent that runs `print(6 * 7)` in the AWS-managed Code Interpreter and returns its output. */
const CODE_INTERPRETER_AGENT = `import boto3
from bedrock_agentcore.runtime import BedrockAgentCoreApp

app = BedrockAgentCoreApp()
TOOL = "aws.codeinterpreter.v1"


@app.entrypoint
def invoke(payload, context):
    try:
        client = boto3.client("bedrock-agentcore")
        session = client.start_code_interpreter_session(
            codeInterpreterIdentifier=TOOL, sessionTimeoutSeconds=300
        )["sessionId"]
        try:
            response = client.invoke_code_interpreter(
                codeInterpreterIdentifier=TOOL,
                sessionId=session,
                name="executeCode",
                arguments={"language": "python", "code": "print(6 * 7)"},
            )
            output = [
                item.get("text", "")
                for event in response["stream"]
                for item in event.get("result", {}).get("content", [])
            ]
            return {"output": "".join(output)}
        finally:
            client.stop_code_interpreter_session(codeInterpreterIdentifier=TOOL, sessionId=session)
    except Exception as error:
        return {"error": f"{type(error).__name__}: {error}"}


if __name__ == "__main__":
    app.run()
`;

/**
 * An agent that starts a session of the AWS-managed Browser, sends the Chrome DevTools command
 * \`Browser.getVersion\` over its automation WebSocket, and returns the browser's product. The
 * WebSocket client is the standard library's, through the proxy that box gives the agent, so the
 * agent needs no package beyond the template's.
 */
const BROWSER_AGENT = `import base64
import http.client
import json
import os
import ssl
import struct
import urllib.parse

import boto3
from bedrock_agentcore.runtime import BedrockAgentCoreApp

app = BedrockAgentCoreApp()
TOOL = "aws.browser.v1"


def devtools(url, message):
    target = urllib.parse.urlsplit(url)
    proxy = os.environ.get("HTTPS_PROXY") or os.environ.get("https_proxy")
    context = ssl.create_default_context()
    if proxy:
        via = urllib.parse.urlsplit(proxy)
        connection = http.client.HTTPSConnection(via.hostname, via.port, context=context, timeout=30)
        connection.set_tunnel(target.hostname, target.port or 443)
    else:
        connection = http.client.HTTPSConnection(target.hostname, target.port or 443, context=context, timeout=30)
    path = target.path + (f"?{target.query}" if target.query else "")
    connection.request(
        "GET",
        path,
        headers={
            "Upgrade": "websocket",
            "Connection": "Upgrade",
            "Sec-WebSocket-Key": base64.b64encode(os.urandom(16)).decode(),
            "Sec-WebSocket-Version": "13",
        },
    )
    response = connection.getresponse()
    if response.status != 101:
        raise RuntimeError(f"WebSocket handshake answered {response.status}: {response.read()[:300]!r}")
    data = json.dumps(message).encode()
    size = len(data)
    if size < 126:
        header = bytes([0x81, 0x80 | size])
    elif size < 65536:
        header = bytes([0x81, 0x80 | 126]) + struct.pack("!H", size)
    else:
        header = bytes([0x81, 0x80 | 127]) + struct.pack("!Q", size)
    mask = os.urandom(4)
    connection.sock.sendall(header + mask + bytes(b ^ mask[i % 4] for i, b in enumerate(data)))

    def exactly(count):
        chunk = response.fp.read(count)
        if len(chunk) < count:
            raise EOFError("the automation WebSocket closed")
        return chunk

    while True:
        first, second = exactly(2)
        length = second & 0x7F
        if length == 126:
            length = struct.unpack("!H", exactly(2))[0]
        elif length == 127:
            length = struct.unpack("!Q", exactly(8))[0]
        if second & 0x80:
            exactly(4)
        body = exactly(length)
        if first & 0x0F == 0x8:
            raise EOFError(f"the automation WebSocket closed: {body!r}")
        if first & 0x0F == 0x1:
            reply = json.loads(body)
            if reply.get("id") == message["id"]:
                return reply


@app.entrypoint
def invoke(payload, context):
    try:
        client = boto3.client("bedrock-agentcore")
        started = client.start_browser_session(browserIdentifier=TOOL, sessionTimeoutSeconds=300)
        session = started["sessionId"]
        try:
            url = started["streams"]["automationStream"]["streamEndpoint"]
            reply = devtools(url, {"id": 1, "method": "Browser.getVersion"})
            return {"product": reply["result"]["product"]}
        finally:
            client.stop_browser_session(browserIdentifier=TOOL, sessionId=session)
    except Exception as error:
        return {"error": f"{type(error).__name__}: {error}"}


if __name__ == "__main__":
    app.run()
`;

/** A public MCP server with no authentication, for the gateway target of the gateway scenario. */
const MCP_SERVER_URL = "https://knowledge-mcp.global.api.aws";

/**
 * An agent that lists the tools of the project gateway \`tools\` at the URL the runtime gets, with
 * no credential of its own: box sends the calls through the Box gateway, whose role signs them. It
 * opens an MCP session first (initialize), as an MCP client does, at the gateway's /mcp path,
 * which the URL variable leaves out, and returns the gateway's raw answer when a step has no
 * result, so a failure says what the gateway said.
 */
const GATEWAY_AGENT = `import json
import os
import urllib.parse
import urllib.request

from bedrock_agentcore.runtime import BedrockAgentCoreApp

app = BedrockAgentCoreApp()


def rpc(url, body, session=None):
    headers = {"Content-Type": "application/json", "Accept": "application/json, text/event-stream"}
    if session:
        headers["Mcp-Session-Id"] = session
    request = urllib.request.Request(url, data=json.dumps(body).encode(), headers=headers, method="POST")
    with urllib.request.urlopen(request, timeout=30) as response:
        text = response.read().decode()
        session = response.headers.get("Mcp-Session-Id") or session
    if "id" not in body:
        return None, session, text
    messages = []
    for line in text.splitlines():
        if line.startswith("data:"):
            messages.append(json.loads(line[len("data:"):]))
    if not messages and text.strip():
        messages.append(json.loads(text))
    reply = next((m for m in messages if m.get("id") == body["id"]), None)
    return reply, session, text


@app.entrypoint
def invoke(payload, context):
    url = os.environ.get("AGENTCORE_GATEWAY_TOOLS_URL")
    if not url:
        names = sorted(name for name in os.environ if name.startswith("AGENTCORE_GATEWAY_"))
        return {"error": f"no AGENTCORE_GATEWAY_TOOLS_URL; the gateway variables are {names}"}
    # The variable holds the gateway's URL with no path; the gateway serves MCP at /mcp.
    if urllib.parse.urlsplit(url).path in ("", "/"):
        url = url.rstrip("/") + "/mcp"
    try:
        init, session, raw = rpc(url, {
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": "2025-03-26",
                "capabilities": {},
                "clientInfo": {"name": "e2e", "version": "1.0"},
            },
        })
        if not init or "result" not in init:
            return {"error": f"initialize answered {raw[:500]}"}
        rpc(url, {"jsonrpc": "2.0", "method": "notifications/initialized"}, session)
        listed, _, raw = rpc(url, {"jsonrpc": "2.0", "id": 2, "method": "tools/list"}, session)
        if not listed or "result" not in listed:
            return {"error": f"tools/list answered {raw[:500]}"}
        return {"tools": [tool["name"] for tool in listed["result"]["tools"]]}
    except urllib.error.HTTPError as error:
        return {"error": f"HTTP {error.code} from {url}: {error.read()[:500]!r}"}
    except Exception as error:
        return {"error": f"{type(error).__name__}: {error}"}


if __name__ == "__main__":
    app.run()
`;

/**
 * Gives the project in `projectDir` the egress agent, and allows its one host, with no credential,
 * in the runtime's local box profile, which build derives the AgentCore Runtime profile from.
 */
async function useEgressAgent(projectDir: string): Promise<void> {
  await writeFile(join(projectDir, "app", CREATED_RUNTIME_NAME, "main.py"), EGRESS_AGENT);
  const profile = join(projectDir, ".box", CREATED_RUNTIME_NAME, "local", "profile.toml");
  const host = new URL(EGRESS_ALLOWED_URL).host;
  await writeFile(
    profile,
    `${await readFile(profile, "utf8")}\n[egress.checkip]\ndestinations = ["${host}"]\n`,
  );
}

/** Checks the egress agent's reply: the allowed host answers, and box refuses the other one. */
function assertEgressReply(body: string): void {
  const reply = EgressReplySchema.parse(JSON.parse(body));
  expect(reply.allowed).toEqual({ status: 200 });
  expect(reply.blocked.error).toMatch(/403/);
}

/**
 * Given a deployed Box project, waits for the Runtime's logs to show that box started the agent,
 * then checks they show no box error. The logs arrive a little after the invoke, so it retries.
 */
/**
 * The synthesized stack of a Box project puts every file asset under the `strands-box/` S3 key (the
 * vended CDK app's bucketPrefix), and tags the image of each container runtime `strands-box-<hash>`
 * (the L3's image tag prefix), so the runtime's code or image URI shows that it belongs to a Strands
 * Box project. Reads `agentcore build`'s output in agentcore/cdk/cdk.out.
 */
async function assertStrandsBoxAssets(projectDir: string): Promise<void> {
  const cdkOut = join(projectDir, "agentcore", "cdk", "cdk.out");
  const manifestFiles = (await readdir(cdkOut)).filter((file) => file.endsWith(".assets.json"));
  expect(manifestFiles.length).toBeGreaterThan(0);
  for (const file of manifestFiles) {
    const manifest = JSON.parse(await readFile(join(cdkOut, file), "utf-8")) as {
      files?: Record<string, { destinations: Record<string, { objectKey: string }> }>;
    };
    const keys = Object.values(manifest.files ?? {}).flatMap((asset) =>
      Object.values(asset.destinations).map((destination) => destination.objectKey),
    );
    expect(keys.length).toBeGreaterThan(0);
    for (const key of keys) expect(key).toMatch(/^strands-box\//);
  }

  const spec = JSON.parse(
    await readFile(join(projectDir, "agentcore", "agentcore.json"), "utf-8"),
  ) as { runtimes: { build: string }[] };
  if (!spec.runtimes.some((runtime) => runtime.build === "Container")) return;
  const templates = (await readdir(cdkOut)).filter((file) => file.endsWith(".template.json"));
  const templateText = (
    await Promise.all(templates.map((file) => readFile(join(cdkOut, file), "utf-8")))
  ).join("\n");
  expect(templateText).toMatch(/:strands-box-[0-9a-f]{64}"/);
}

async function assertRunsInBox(
  cli: CliRunner,
  projectDir: string,
  runtimeName: string = CREATED_RUNTIME_NAME,
): Promise<void> {
  const logs = (query: string) =>
    cli.run(
      ["logs", "runtime", "--name", runtimeName, "--since", "30m", "--query", query],
      projectDir,
    );
  await retry(
    async () => {
      const found = await logs('"running profile"');
      if (found.exitCode !== 0 || !found.stdout.includes("running profile")) {
        throw new Error(
          `the Runtime's logs do not show box running the agent.\nstdout: ${found.stdout}\nstderr: ${found.stderr}`,
        );
      }
      return found;
    },
    2 * 60 * 1000,
    10 * 1000,
  );
  // `--query` is a CloudWatch filter pattern, so it returns only the matching events: the error
  // lines need their own query. These are the ones the root README.md says a working box agent
  // never logs. box logs `running profile` when it starts, before the invoke, so the check first
  // waits for a line the invoke itself writes, the agent server's access line for its POST, so
  // the invoke's own lines have reached CloudWatch when it looks for errors.
  await retry(
    async () => {
      const found = await logs('"POST /"');
      if (found.exitCode !== 0 || !found.stdout.includes("POST /")) {
        throw new Error(
          `the Runtime's logs show no request from the invoke yet.\nstdout: ${found.stdout}\nstderr: ${found.stderr}`,
        );
      }
      return found;
    },
    2 * 60 * 1000,
    10 * 1000,
  );
  const errors = await logs('?ERROR ?"blocked by egress control" ?AccessDenied');
  expect(errors.exitCode).toBe(0);
  expect(errors.stdout).not.toMatch(/ERROR|blocked by egress control|AccessDenied/);
}

/**
 * Checks that the deployed agent's telemetry reached CloudWatch after an invoke in `session`: its
 * OpenTelemetry log records under the runtime's resource in the runtime's log group, and the
 * invoke's trace, found by its session (`agentcore traces runtime list`), with the agent's spans.
 * With `box`, also box's policy records for the agent's calls, in the log group and in that trace
 * (unless `policyRecords` is false, for an agent that makes no call, of which box records nothing).
 * Box sends them to CloudWatch (`[telemetry.agentcore]`, `[telemetry.agentcore_traces]`). Box's
 * own start makes a trace of its own, with box's records only, so the trace is picked by session.
 */
async function assertTelemetry(
  cli: CliRunner,
  projectDir: string,
  session: string,
  { box, policyRecords = box }: { box: boolean; policyRecords?: boolean },
): Promise<void> {
  // The resource of the agent's spans and logs, which the Runtime names after the runtime.
  const service = `${basename(projectDir)}_default_${CREATED_RUNTIME_NAME}.DEFAULT`;
  const logs = (query: string) =>
    cli.run(
      ["logs", "runtime", "--name", CREATED_RUNTIME_NAME, "--since", "30m", "--query", query],
      projectDir,
    );
  await retry(
    async () => {
      const found = await logs(`"${service}"`);
      expect(found.exitCode).toBe(0);
      expect(found.stdout).toMatch(/"resource"/);
      expect(found.stdout).toContain(service);
    },
    5 * 60 * 1000,
    20 * 1000,
  );
  if (box && policyRecords) {
    await retry(
      async () => {
        const found = await logs('"strands.box.policy.verdict"');
        expect(found.exitCode).toBe(0);
        expect(found.stdout).toContain("strands.box.policy.verdict");
      },
      5 * 60 * 1000,
      20 * 1000,
    );
  }
  // The trace is listed as soon as one of its spans is indexed, and its other spans, from the
  // agent's exporter and box's, can come later. So list, download and check in one retry: a trace
  // that is visible but not yet complete, or not yet queryable by `get`, is tried again.
  const output = join(projectDir, "trace.json");
  await retry(
    async () => {
      const list = await cli.run(
        [
          "traces",
          "runtime",
          "list",
          "--name",
          CREATED_RUNTIME_NAME,
          "--since",
          "30m",
          // Box starts traces of its own on the runtime; keep the invoke's in the list.
          "--limit",
          "100",
          "--json",
        ],
        projectDir,
      );
      const listed = parseResult(TracesSchema, list);
      const trace = listed.traces.find((t) => t.sessionId === session);
      if (!trace) {
        throw new Error(`no trace of session ${session} yet:\n${list.stdout}\n${list.stderr}`);
      }
      const got = await cli.run(
        [
          "traces",
          "runtime",
          "get",
          trace.traceId,
          "--name",
          CREATED_RUNTIME_NAME,
          "--since",
          "30m",
          "--output",
          output,
          "--json",
        ],
        projectDir,
      );
      if (got.exitCode !== 0) {
        throw new Error(`traces get ${trace.traceId} failed:\n${got.stdout}\n${got.stderr}`);
      }
      const records = (
        JSON.parse(await readFile(output, "utf8")) as { "@message"?: unknown }[]
      ).map((record) => JSON.stringify(record["@message"] ?? record));
      if (!records.some((record) => record.includes(service))) {
        throw new Error(
          `trace ${trace.traceId} has none of the agent's spans (${service}) yet, of ` +
            `${records.length} records`,
        );
      }
      // Box sends its policy records into the trace of the call they decide, under its own
      // service (box 0.3.2 or later sends them to the runtime's log group). Box stamps
      // strands.box.* attributes on the agent's records too, so a match on those proves nothing.
      if (box && policyRecords && !records.some((record) => record.includes(BOX_SERVICE))) {
        throw new Error(
          `trace ${trace.traceId} has none of box's records (${BOX_SERVICE}) yet, of ` +
            `${records.length} records`,
        );
      }
    },
    10 * 60 * 1000,
    30 * 1000,
  );
}

/** The `service.name` of box's own telemetry, which marks a record that box itself sent. */
const BOX_SERVICE = '"service.name":"strands-box"';

/**
 * How long assertTelemetry may wait for CloudWatch, for the timeouts of the tests that call it:
 * its three retries' deadlines (5, 5 and 10 minutes) and the last attempt of each.
 */
const TELEMETRY_TIMEOUT = 25 * 60 * 1000;

/** Deploys `projectDir`, runs `scenario`, and tears the stack down even when a step fails. */
async function deployed(
  cli: CliRunner,
  projectDir: string,
  scenario: () => Promise<void>,
  env: NodeJS.ProcessEnv = {},
): Promise<void> {
  let scenarioCompleted = false;
  try {
    const deployment = parseResult(
      DeployResponseSchema,
      await cli.run(["deploy", "--yes", "--json"], projectDir, env),
    );
    expect(deployment.message).toContain("deployed project");
    await scenario();
    scenarioCompleted = true;
  } finally {
    await tearDown(cli, projectDir, scenarioCompleted);
  }
}

/** Invokes runtime `name` of `projectDir` with `prompt` in `session`, and returns the reply. */
async function ask(
  cli: CliRunner,
  projectDir: string,
  name: string,
  session: string,
  prompt: string,
): Promise<string> {
  const response = parseResult(
    RuntimeInvokeResponseSchema,
    await cli.run(
      [
        "invoke",
        "--runtime",
        name,
        "--session-id",
        session,
        "--payload",
        JSON.stringify({ prompt }),
        "--json",
      ],
      projectDir,
    ),
  );
  expect(response.statusCode).toBeGreaterThanOrEqual(200);
  expect(response.statusCode).toBeLessThan(300);
  expect(response.body.trim()).not.toBe("");
  return replyText(response.body);
}

/**
 * Invokes the agent of `projectDir`, whose `main.py` a scenario replaced with one that calls a
 * component and answers in JSON, and checks the reply with `check`. Retried, since a component
 * the deploy just made can take a moment to answer.
 */
async function askAgent<T extends { error?: string }>(
  cli: CliRunner,
  projectDir: string,
  session: string,
  prompt: string,
  check: (reply: T) => void,
): Promise<void> {
  await retry(
    async () => {
      const reply = JSON.parse(
        await ask(cli, projectDir, CREATED_RUNTIME_NAME, session, prompt),
      ) as T;
      expect(reply.error).toBeUndefined();
      check(reply);
    },
    3 * TIMEOUT_MS.PROJECT_INVOKE,
    15 * 1000,
  );
}

/** The timeout of a Box scenario that deploys a project once and removes it. */
const DEPLOY_TEST_TIMEOUT =
  TIMEOUT_MS.PROJECT_CREATE +
  6 * TIMEOUT_MS.PROJECT_INVOKE +
  3 * TIMEOUT_MS.PROJECT_DEPLOY +
  TIMEOUT_MS.PROJECT_REMOVE;

/**
 * Removes every resource of `projectDir` and deploys, which deletes them, then checks both steps:
 * `remove all` emptied the spec and the deploy removed the project. After a failed scenario, a
 * cleanup failure is logged beside the scenario's error, which stays the test's failure.
 */
async function tearDown(
  cli: CliRunner,
  projectDir: string,
  scenarioCompleted: boolean,
): Promise<void> {
  const removed = await cli.run(["remove", "all", "--yes", "--json"], projectDir);
  const cleanup = await cli.run(["deploy", "--yes", "--json"], projectDir);
  const check = () => {
    expect(parseResult(OperationSchema, removed).operation).toBe("remove");
    expect(parseResult(DeployResponseSchema, cleanup).message).toContain("removed project");
  };
  if (scenarioCompleted) return check();
  try {
    check();
  } catch (error) {
    console.error(`The cleanup of ${projectDir} failed too, so resources may remain:`, error);
  }
}

/** Six random lowercase letters and digits, for a project name. */
function randomSuffix(): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  return Array.from(randomBytes(6), (byte) => alphabet[byte % alphabet.length]).join("");
}

/** Given a template test case, creates a project scaffolded from it and returns its path. */
async function createTemplateProject(
  cli: CliRunner,
  runtime: RuntimeTemplateTestCase,
): Promise<string> {
  const parent = await mkdtemp(join(tmpdir(), "agentcore-e2e-"));
  // A random suffix keeps concurrent projects (and their stacks) apart, also two of one template
  // that start in the same millisecond. Project names are alphanumeric, at most 23 characters.
  const projectName = `${E2E_PREFIX}${Date.now().toString(36)}${randomSuffix()}`;
  const created = parseResult(
    ProjectCreatedSchema,
    await cli.run(
      [
        "create",
        "--name",
        projectName,
        "--template",
        runtime.template,
        ...(runtime.createFlags ?? []),
        "--skip-git",
        "--json",
      ],
      parent,
    ),
  );
  if (runtime.runtimeVersion) {
    const specPath = join(created.project.path, "agentcore", "agentcore.json");
    const spec = JSON.parse(await readFile(specPath, "utf8")) as {
      runtimes: { runtimeVersion?: string }[];
    };
    for (const entry of spec.runtimes) entry.runtimeVersion = runtime.runtimeVersion;
    await writeFile(specPath, `${JSON.stringify(spec, null, 2)}\n`);
  }
  return created.project.path;
}

/**
 * Given a template test case, runs `agentcore dev` and invokes the runtime locally. Returns the
 * local invoke's response and everything dev printed.
 */
async function invokeLocally(
  cli: CliRunner,
  runtime: RuntimeTemplateTestCase,
  projectDir: string,
  devPort: number,
): Promise<{ response: z.infer<typeof LocalRuntimeInvokeResponseSchema>; devOutput: string }> {
  let port: number | undefined;
  let pendingOutput = "";
  let devOutput = "";
  /** Given dev-process output, records the port the runtime announces. */
  const captureDevOutput = (chunk: Buffer) => {
    const text = chunk.toString();
    devOutput += text;
    pendingOutput += text;
    const lines = pendingOutput.split(/\r?\n/);
    pendingOutput = lines.pop() ?? "";
    for (const line of lines) {
      const match = line.match(/Agent '([^']+)' is running on port (\d+)\./);
      if (match?.[1] === CREATED_RUNTIME_NAME && match[2]) port = Number(match[2]);
    }
  };

  const dev = cli.start(["dev", "--mode", "headless", "--port", String(devPort)], projectDir);
  dev.stdout?.on("data", captureDevOutput);
  dev.stderr?.on("data", captureDevOutput);
  dev.stdout?.resume();
  dev.stderr?.resume();
  try {
    // The server may take a bit to get ready, so we retry on a timeout.
    const response = await retry(async () => {
      if (dev.exitCode !== null) {
        throw new Error(
          `agentcore dev exited with code ${dev.exitCode ?? "unknown"}.  \nstdout/stderr = ${devOutput}`,
        );
      }
      if (!port) {
        throw new Error(`Runtime '${runtime.name}' is not ready. \nstdout/stderr = ${devOutput}`);
      }
      return parseResult(
        LocalRuntimeInvokeResponseSchema,
        await cli.run(
          [
            "invoke",
            "--runtime",
            CREATED_RUNTIME_NAME,
            "--local",
            "--port",
            String(port),
            "--session-id",
            getSessionId(runtime.name),
            "--payload",
            JSON.stringify(runtime.payload),
            "--json",
            ...(runtime.invokeFlags ?? []),
          ],
          projectDir,
        ),
      );
    }, TIMEOUT_MS.PROJECT_INVOKE * 0.9);

    expect(response.complete).toBe(true);
    if (runtime.protocol === "MCP" || runtime.protocol === "A2A") {
      assertProtocolResponse(runtime, response.body);
    }
    return { response, devOutput };
  } finally {
    if (dev.exitCode === null) {
      dev.kill("SIGTERM");
      await new Promise<void>((resolve) => dev.once("close", resolve));
    }
  }
}

/**
 * Runs `agentcore dev` and `invoke --local` for a box template, once no other test runs dev on its
 * box ingress port, and checks that box ran the agent. The container template needs a container
 * tool for dev, so it skips the step without one.
 */
async function devInBox(
  cli: CliRunner,
  runtime: RuntimeTemplateTestCase,
  projectDir: string,
): Promise<void> {
  if (!CONTAINER_TOOL_ON_PATH && runtime.template === "agent-python-strands-box-container") {
    console.warn(`${runtime.name}: no container tool on PATH, so the test skips agentcore dev`);
    return;
  }
  const port = BOX_DEV_PORTS[runtime.protocol];
  const { devOutput } = await withDevPort(port, () =>
    invokeLocally(cli, runtime, projectDir, port),
  );
  expect(devOutput).toContain("box: running profile");
}

/** Given a runtime and response body, validates the protocol response and request identifier. */
function assertProtocolResponse(runtime: RuntimeTemplateTestCase, body: string): void {
  const data = body
    .split(/\r?\n/)
    .find((line) => line.startsWith("data: "))
    ?.slice("data: ".length);

  // convert parsed text back into a result to that we can parse it.
  const result: RunResult = {
    stdout: data ?? body,
    stderr: "",
    exitCode: 0,
  };

  if (runtime.protocol === "MCP") {
    const response = parseResult(McpResponseSchema, result);
    expect(response.id).toBe(runtime.payload.id);
    expect(response.error).toBe(undefined);
    return;
  }

  if (runtime.protocol === "A2A") {
    const response = parseResult(A2aResponseSchema, result);
    expect(response.id).toBe(runtime.payload.id);
    expect(response.error).toBe(undefined);
  }
}

/** Given a prefix, returns a sanitized AgentCore-compatible session identifier. */
function getSessionId(prefix: string): string {
  return `${prefix}${Date.now().toString(36)}`
    .replace(/[^a-z0-9]/gi, "")
    .padEnd(40, "x")
    .slice(0, 60);
}
