import { describe, expect, test } from "vitest";
import spawn from "cross-spawn";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import z from "zod";
import { fileURLToPath } from "node:url";
import { E2E_PREFIX, TAGS } from "../constants";
import { CliRunner, parseResult, type RunResult } from "../helpers/run";
import { retry } from "../helpers/retry";
import { TIMEOUT_MS } from "../timeouts";

// The model choices of the interactive create wizard, made through the wizard's own code
// (e2eTest/helpers/create-with-model-provider.ts), since `agentcore create` takes no model flags: for each template the wizard asks a model provider of, each provider, with a
// model ID, an API key (a test value) and, for OpenAICompatible, a base URL. Each test creates the
// project and checks what the wizard's answer must leave in it: the runtime's model provider in
// agentcore.json, the key as a project credential and never in agentcore.json, and the model ID in
// the agent's code. Nothing deploys. Run them with `bun run test:e2e -- --tagsFilter='tui'`.

/** The opt-in build of @aws/agentcore-cdk that can deploy a Box project, as the Box suites use. */
const BOX_CDK = process.env.AGENTCORE_E2E_BOX_CDK?.trim() || undefined;
const BOX_DEPLOYS =
  BOX_CDK !== undefined && spawnSync("box", ["--version"], { stdio: "ignore" }).status === 0;
/** Box's fixed ingress port for an HTTP agent under `agentcore dev`. */
const BOX_DEV_PORTS = { HTTP: 8080 } as const;
const CREATED_RUNTIME_NAME = "agent";
const OperationSchema = z.object({ operation: z.string() });
const DeployResponseSchema = z.object({ message: z.string() });
const JsonObjectSchema = z.record(z.string(), z.unknown());

/** A runtime session ID that AgentCore accepts: at least 33 characters. */
function getSessionId(prefix: string): string {
  return `${prefix}${Date.now().toString(36)}`
    .replace(/[^a-z0-9]/gi, "")
    .padEnd(40, "x")
    .slice(0, 60);
}

/** Runs `executable` in `cwd` and captures its result. */
function runCommand(executable: string, args: string[], cwd: string): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout!.on("data", (chunk) => (stdout += chunk));
    child.stderr!.on("data", (chunk) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (exitCode) => resolve({ stdout, stderr, exitCode: exitCode ?? -1 }));
  });
}

/** How long a dev-port lock may stand before a test takes it as left by a process that died. */
const DEV_PORT_LOCK_STALE_MS = 20 * 60 * 1000;

/**
 * Runs `step` once no other test of this file runs `agentcore dev` on `port`, box's fixed ingress
 * port. The lock is a directory in the temporary folder, so it holds across test processes too.
 */
async function withDevPort<T>(port: number, step: () => Promise<T>): Promise<T> {
  const lock = join(tmpdir(), `agentcore-e2e-dev-port-${port}.lock`);
  for (;;) {
    try {
      await mkdir(lock);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const since = await stat(lock).then(
        ({ mtimeMs }) => Date.now() - mtimeMs,
        () => 0,
      );
      if (since > DEV_PORT_LOCK_STALE_MS) await rm(lock, { recursive: true, force: true });
      else await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }
  try {
    return await step();
  } finally {
    await rm(lock, { recursive: true, force: true });
  }
}

/**
 * Removes every resource of `projectDir` and deploys, which deletes them, then checks both steps.
 * After a failed scenario, a cleanup failure is logged beside the scenario's error.
 */
async function tearDown(cli: CliRunner, projectDir: string, scenarioCompleted: boolean) {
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

/** The templates whose create wizard asks for a model provider. */
const MODEL_TEMPLATES = [
  { template: "agent-python-strands" },
  { template: "agent-python-strands-container" },
  { template: "agent-typescript-strands" },
  { template: "agent-typescript-mastra" },
  { template: "a2a-python-strands" },
  { template: "agui-python-strands" },
  { template: "agent-python-strands-box", box: true },
  { template: "agent-python-strands-box-container", box: true },
  { template: "a2a-python-strands-box", box: true },
  { template: "agui-python-strands-box", box: true },
] as const;

/** The providers the wizard offers, and the flags their answer takes. */
const PROVIDERS = [
  { provider: "Bedrock", key: false },
  { provider: "Anthropic", key: true },
  { provider: "OpenAI", key: true },
  { provider: "OpenAICompatible", key: true, apiBase: "https://models.example.com/v1" },
  { provider: "Gemini", key: true },
  { provider: "LiteLLM", key: true },
] as const;

/** Whether a `box` runs from PATH; create checks for it for a CodeZip box template. */
const BOX_ON_PATH = spawnSync("box", ["--version"], { stdio: "ignore" }).status === 0;

const CreatedSchema = z.object({ project: z.object({ path: z.string() }) });

/** The script that creates a project through the wizard's code; see its header. */
const CREATE_WITH_MODEL_PROVIDER = fileURLToPath(
  new URL("../helpers/create-with-model-provider.ts", import.meta.url),
);

/**
 * Creates a project in `parent` as the create wizard does when the user picks `modelProvider`, and
 * returns its path. `agentcore create` takes no model flags, so this runs the wizard's own code.
 */
async function createWithModelProvider(
  parent: string,
  request: {
    template: string;
    modelProvider: string;
    modelId?: string;
    apiKeyFile?: string;
    apiBase?: string;
    skipInstall?: boolean;
  },
): Promise<string> {
  const name = `${E2E_PREFIX}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const created = await runCommand(
    "bun",
    [CREATE_WITH_MODEL_PROVIDER, JSON.stringify({ name, region: REGION, ...request })],
    parent,
  );
  if (created.exitCode !== 0) {
    throw new Error(`create failed.\nstdout: ${created.stdout}\nstderr: ${created.stderr}`);
  }
  return CreatedSchema.parse(JSON.parse(created.stdout.trim().split("\n").pop() ?? "{}")).project
    .path;
}

/** The region the projects are created for, as the CLI resolves it. */
const REGION = process.env.AWS_REGION ?? "us-east-1";

/** Every file under `dir`, for the model ID check, without `.venv` and `node_modules`. */
async function filesUnder(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const nested = await Promise.all(
    entries
      .filter((entry) => entry.name !== ".venv" && entry.name !== "node_modules")
      .map((entry) =>
        entry.isDirectory() ? filesUnder(join(dir, entry.name)) : [join(dir, entry.name)],
      ),
  );
  return nested.flat();
}

describe("create with the model choices of the create wizard", { tags: [TAGS.TUI] }, () => {
  // The wizard offers LiteLLM only for Python templates.
  const cases = MODEL_TEMPLATES.flatMap((t) =>
    PROVIDERS.filter((p) => !(p.provider === "LiteLLM" && t.template.includes("typescript"))).map(
      (p) => ({ ...t, ...p, name: `${t.template} with ${p.provider}` }),
    ),
  );

  test.concurrent.each(cases)("$name", { timeout: TIMEOUT_MS.PROJECT_CREATE }, async (c) => {
    if ("box" in c && c.box && !BOX_ON_PATH) return;
    const parent = await mkdtemp(join(tmpdir(), "agentcore-e2e-tui-"));
    const modelId = `e2e-model-${c.provider.toLowerCase()}`;
    const secret = `e2e-test-key-${Math.random().toString(36).slice(2, 10)}`;
    const keyFile = join(parent, "key.txt");
    await writeFile(keyFile, secret);
    const root = await createWithModelProvider(parent, {
      template: c.template,
      modelProvider: c.provider,
      modelId,
      ...(c.key && { apiKeyFile: keyFile }),
      ...("apiBase" in c && { apiBase: c.apiBase }),
      skipInstall: true,
    });
    const specText = await readFile(join(root, "agentcore", "agentcore.json"), "utf8");
    const spec = JSON.parse(specText) as {
      runtimes: { modelProvider?: string }[];
      credentials?: unknown[];
    };
    expect(spec.runtimes[0]?.modelProvider).toBe(c.provider);
    expect(specText).not.toContain(secret);
    expect((spec.credentials ?? []).length).toBe(c.key ? 1 : 0);
    const code = await Promise.all(
      (await filesUnder(join(root, "app"))).map((file) => readFile(file, "utf8").catch(() => "")),
    );
    expect(code.some((text) => text.includes(modelId))).toBe(true);
  });
});

// The Box template on each model provider the create wizard offers but Bedrock, which the other
// suites cover, through dev, build, deploy and invoke. CI has no keys for these providers, so each
// project takes a test key, and the test expects the provider's own refusal of it: that shows the
// agent's model call left the box through its egress route, with the key, and reached the provider.
// "blocked by egress control" or no refusal at all fails the test. OpenAICompatible points at the
// OpenAI API, so its refusal is OpenAI's. They need box on PATH and the AGENTCORE_E2E_BOX_CDK opt-in.

/** What a provider answers to a key it does not know, in the words each one uses. */
const INVALID_KEY =
  /invalid[^\n]{0,40}api[ _-]?key|incorrect api key|api key not valid|authentication_?error|invalid_api_key|unauthori[sz]ed|\b401\b/i;

const DEPLOY_PROVIDERS = [
  { provider: "Anthropic" },
  { provider: "OpenAI" },
  { provider: "OpenAICompatible", apiBase: "https://api.openai.com/v1", modelId: "gpt-4o-mini" },
  { provider: "Gemini" },
  // LiteLLM's default model is on Bedrock, which takes no key in a box: a model of another
  // provider takes the key, so the refusal is that provider's.
  { provider: "LiteLLM", modelId: "openai/gpt-4o-mini" },
] as const;

/** Runs `agentcore dev` on the box port, invokes it once, and returns all that both printed. */
async function devInvokeOutput(cli: CliRunner, projectDir: string): Promise<string> {
  const port = BOX_DEV_PORTS.HTTP;
  return withDevPort(port, async () => {
    let output = "";
    let agentPort: number | undefined;
    const dev = cli.start(["dev", "--mode", "headless", "--port", String(port)], projectDir);
    const capture = (chunk: Buffer) => {
      const text = chunk.toString();
      output += text;
      const match = /Agent '([^']+)' is running on port (\d+)\./.exec(output);
      if (match?.[1] === CREATED_RUNTIME_NAME) agentPort = Number(match[2]);
    };
    dev.stdout?.on("data", capture);
    dev.stderr?.on("data", capture);
    try {
      const deadline = Date.now() + TIMEOUT_MS.PROJECT_DEV;
      while (agentPort === undefined) {
        if (dev.exitCode !== null) throw new Error(`agentcore dev exited.\n${output}`);
        if (Date.now() > deadline) throw new Error(`agentcore dev did not start.\n${output}`);
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
      // Dev reports the agent once box's ingress listens, which can be before the agent's own
      // server answers behind it, so the invoke retries while the server cannot be reached.
      const invokeLocal = () =>
        cli.run(
          [
            "invoke",
            "--runtime",
            CREATED_RUNTIME_NAME,
            "--local",
            "--port",
            String(agentPort),
            "--session-id",
            getSessionId("tui-dev"),
            "--payload",
            JSON.stringify({ prompt: "Reply with a short greeting." }),
            "--json",
          ],
          projectDir,
        );
      let invoked = await invokeLocal();
      for (
        let attempt = 1;
        attempt < 20 && /Could not reach local dev server/.test(invoked.stderr);
        attempt++
      ) {
        await new Promise((resolve) => setTimeout(resolve, 3000));
        invoked = await invokeLocal();
      }
      // The agent logs the model's refusal through dev's output a moment after it answers.
      await new Promise((resolve) => setTimeout(resolve, 3000));
      return `${invoked.stdout}\n${invoked.stderr}\n${output}`;
    } finally {
      if (dev.exitCode === null) {
        dev.kill("SIGTERM");
        await new Promise<void>((resolve) => dev.once("close", resolve));
      }
    }
  });
}

describe.skipIf(!BOX_DEPLOYS)(
  "dev, build, deploy, invoke the Box template with each model provider and a test key",
  { tags: [TAGS.TUI] },
  () => {
    const cli = new CliRunner();

    test.concurrent.each(DEPLOY_PROVIDERS)(
      "$provider",
      {
        timeout:
          TIMEOUT_MS.PROJECT_CREATE +
          5 * (TIMEOUT_MS.PROJECT_DEV + TIMEOUT_MS.PROJECT_INVOKE) +
          3 * TIMEOUT_MS.PROJECT_INVOKE +
          2 * TIMEOUT_MS.PROJECT_DEPLOY +
          TIMEOUT_MS.PROJECT_REMOVE,
      },
      async (c) => {
        const parent = await mkdtemp(join(tmpdir(), "agentcore-e2e-tui-"));
        const keyFile = join(parent, "key.txt");
        await writeFile(keyFile, `e2e-invalid-key-${Math.random().toString(36).slice(2, 10)}`);
        const projectDir = await createWithModelProvider(parent, {
          template: "agent-python-strands-box",
          modelProvider: c.provider,
          apiKeyFile: keyFile,
          ...("apiBase" in c && { apiBase: c.apiBase }),
          ...("modelId" in c && { modelId: c.modelId }),
        });
        const installed = await runCommand(
          "npm",
          ["install", "--no-audit", "--no-fund", `@aws/agentcore-cdk@${BOX_CDK}`],
          join(projectDir, "agentcore", "cdk"),
        );
        expect(installed.exitCode).toBe(0);

        const dev = await devInvokeOutput(cli, projectDir);
        expect(dev).not.toMatch(/blocked by egress control/);
        expect(dev).toMatch(INVALID_KEY);

        let scenarioCompleted = false;
        try {
          // The key is stored as a credential by the first deploy, so build runs after it.
          const deployment = parseResult(
            DeployResponseSchema,
            await cli.run(["deploy", "--yes", "--json"], projectDir),
          );
          expect(deployment.message).toContain("deployed project");
          parseResult(JsonObjectSchema, await cli.run(["build", "--json"], projectDir));

          await retry(
            async () => {
              const invoked = await cli.run(
                [
                  "invoke",
                  "--runtime",
                  CREATED_RUNTIME_NAME,
                  "--session-id",
                  getSessionId(`tui-${c.provider.toLowerCase()}`),
                  "--payload",
                  JSON.stringify({ prompt: "Reply with a short greeting." }),
                  "--json",
                ],
                projectDir,
              );
              const logs = await cli.run(
                ["logs", "runtime", "--name", CREATED_RUNTIME_NAME, "--since", "30m"],
                projectDir,
              );
              const text = `${invoked.stdout}\n${invoked.stderr}\n${logs.stdout}`;
              expect(text).not.toMatch(/blocked by egress control/);
              expect(text).toMatch(INVALID_KEY);
            },
            3 * TIMEOUT_MS.PROJECT_INVOKE,
            30 * 1000,
          );
          scenarioCompleted = true;
        } finally {
          await tearDown(cli, projectDir, scenarioCompleted);
        }
      },
    );
  },
);
