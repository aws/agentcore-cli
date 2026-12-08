import { expect, test } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID, createHash } from "node:crypto";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parse, stringify } from "yaml";

const execute = promisify(execFile);
const enabled = process.env.AGENTCORE_HARNESS_ENV_CAP === "1";

test.skipIf(!enabled)(
  "built project deploys a Harness value above the former 2048-character cap",
  async () => {
    const region = process.env.AWS_REGION ?? "us-west-2";
    const run = `he${Date.now().toString(36)}${randomUUID().slice(0, 6)}`;
    const work = process.env.AGENTCORE_HARNESS_ENV_WORK ?? join(tmpdir(), run);
    const project = join(work, run);
    const stack = `AgentCore-${run}-default`;
    const artifact = process.env.AGENTCORE_CDK_PACKAGE;
    const [node, entry] = (process.env.AGENTCORE_CLI_PATH ?? "").split(/\s+/);
    if (node !== "node" || !entry?.endsWith("/dist/index.js") || !artifact)
      throw new Error("Set built Node AGENTCORE_CLI_PATH and exact AGENTCORE_CDK_PACKAGE tarball");
    await mkdir(work, { recursive: true });
    const env = {
      ...process.env,
      HOME: join(work, "home"),
      AWS_REGION: region,
      AWS_SHARED_CREDENTIALS_FILE:
        process.env.AWS_SHARED_CREDENTIALS_FILE ?? join(homedir(), ".aws", "credentials"),
      AWS_CONFIG_FILE: process.env.AWS_CONFIG_FILE ?? join(homedir(), ".aws", "config"),
      AWS_MAX_ATTEMPTS: "2",
      AWS_PAGER: "",
      AGENTCORE_TELEMETRY_DISABLED: "1",
      FORCE_COLOR: "0",
    };
    let sequence = 0;
    async function command(executable: string, args: string[], cwd = work, timeout = 90_000) {
      const id = String(++sequence).padStart(3, "0");
      await writeFile(join(work, `${id}-command.json`), JSON.stringify({ executable, args, cwd }));
      try {
        const result = await execute(executable, args, {
          cwd,
          env,
          timeout,
          maxBuffer: 8 * 1024 * 1024,
        });
        await writeFile(join(work, `${id}-result.json`), JSON.stringify(result));
        return result.stdout.trim() ? JSON.parse(result.stdout) : {};
      } catch (error) {
        const failure = error as Error & { stdout?: string; stderr?: string; code?: number };
        await writeFile(
          join(work, `${id}-error.json`),
          JSON.stringify({
            message: failure.message,
            stdout: failure.stdout,
            stderr: failure.stderr,
            code: failure.code,
          }),
        );
        throw error;
      }
    }
    const cli = (args: string[], cwd = project, timeout = 180_000) =>
      command(node!, [entry!, ...args, "--region", region, "--json"], cwd, timeout);
    const aws = (args: string[]) =>
      command("aws", [...args, "--region", region, "--output", "json", "--no-cli-pager"]);
    async function poll<T>(
      read: () => Promise<T | undefined>,
      label: string,
      timeout = 600_000,
    ): Promise<T> {
      const deadline = Date.now() + timeout;
      while (Date.now() < deadline) {
        const value = await read();
        if (value !== undefined) return value;
        await new Promise((done) => setTimeout(done, 5000));
      }
      throw new Error(`Timed out: ${label}`);
    }
    const missing = (error: unknown) =>
      /does not exist|ResourceNotFoundException/.test(String(error));
    const identity = await aws(["sts", "get-caller-identity"]);
    expect(identity.Account).toBe(process.env.AGENTCORE_HARNESS_ACCOUNT);
    const ledger: Record<string, unknown> = {
      run,
      account: identity.Account,
      region,
      stack,
      project,
      artifact,
      resources: [],
      cleanup: [],
    };
    const saveLedger = () => writeFile(join(work, "ledger.json"), JSON.stringify(ledger, null, 2));
    await saveLedger();
    let runtimeId: string | undefined;
    let stackAttempted = false;
    const cleanupFailures: string[] = [];
    const failures: unknown[] = [];
    try {
      await cli(["create", "--name", run, "--template", "empty", "--skip-git"], work, 300_000);
      const cdk = join(project, "agentcore", "cdk");
      await command(
        "npm",
        ["install", resolve(artifact.replace(/^file:/, "")), "--no-audit", "--no-fund", "--json"],
        cdk,
        300_000,
      );
      const lock = JSON.parse(await readFile(join(cdk, "package-lock.json"), "utf8"));
      const integrity = `sha512-${createHash("sha512")
        .update(await readFile(artifact.replace(/^file:/, "")))
        .digest("base64")}`;
      expect(lock.packages["node_modules/@aws/agentcore-cdk"].integrity).toBe(integrity);
      ledger.artifacts = {
        l3: lock.packages["node_modules/@aws/agentcore-cdk"],
        library: lock.packages["node_modules/aws-cdk-lib"].version,
        cdk: lock.packages["node_modules/aws-cdk"].version,
        cliSha256: createHash("sha256")
          .update(await readFile(join(resolve(entry!), "..", "main.js")))
          .digest("hex"),
      };
      await saveLedger();
      await cli(["config", "transactionSearch", "false"]);
      await cli([
        "add",
        "harness",
        "--name",
        "check",
        "--model",
        JSON.stringify({
          provider: "bedrock",
          modelId: "us.anthropic.claude-haiku-4-5-20251001-v1:0",
        }),
        "--memory",
        '{"mode":"disabled"}',
      ]);
      const yamlPath = join(project, "app", "check", "harness.yaml");
      const spec = parse(await readFile(yamlPath, "utf8"));
      // The per-value schema permits 5000, but the live Runtime also caps the
      // aggregate environment at 4000 including managed settings. Use 3000 for
      // the success case; 5000 reproduces the service's aggregate rejection.
      const valueLength = Number(process.env.AGENTCORE_HARNESS_ENV_LENGTH ?? "3000");
      if (!Number.isSafeInteger(valueLength) || valueLength < 1 || valueLength > 5000) {
        throw new Error("AGENTCORE_HARNESS_ENV_LENGTH must be an integer from 1 to 5000");
      }
      const value = "x".repeat(valueLength);
      spec.environmentVariables = { PARITY_LONG: value };
      spec.environment = {
        agentCoreRuntimeEnvironment: {
          lifecycleConfiguration: { idleRuntimeSessionTimeout: 60, maxLifetime: 600 },
        },
      };
      await writeFile(yamlPath, stringify(spec));
      stackAttempted = true;
      await cli(["deploy", "--yes", "--skip-bootstrap"], project, 900_000);
      const stackInfo = await aws(["cloudformation", "describe-stacks", "--stack-name", stack]);
      ledger.resources = (
        await aws(["cloudformation", "list-stack-resources", "--stack-name", stack])
      ).StackResourceSummaries;
      await saveLedger();
      const id = stackInfo.Stacks[0].Outputs.find((o: { ExportName?: string }) =>
        o.ExportName?.endsWith("-Harness-check-Id"),
      ).OutputValue;
      const detail = await cli(["harness", "get", "--id", id]);
      expect(detail.harness.environmentVariables.PARITY_LONG).toBe(value);
      runtimeId = detail.harness.environment.agentCoreRuntimeEnvironment.agentRuntimeId;
      ledger.harnessId = id;
      ledger.runtimeId = runtimeId;
      await saveLedger();
      const result = await cli([
        "harness",
        "exec",
        "--id",
        id,
        "--session-id",
        randomUUID(),
        "--command",
        "python -c 'import os; print(len(os.environ[\"PARITY_LONG\"]))'",
        "--timeout",
        "30",
      ]);
      expect(result.exitCode).toBe(0);
      expect(result.output.trim()).toBe(String(valueLength));
      ledger.passed = true;
      await saveLedger();
    } catch (error) {
      failures.push(error);
    } finally {
      const assets: { bucket: string; key: string; deleted?: boolean }[] = [];
      const assembly = join(project, "agentcore", "cdk", "cdk.out");
      try {
        for (const file of await readdir(assembly)) {
          if (!file.endsWith(".assets.json")) continue;
          const manifest = JSON.parse(await readFile(join(assembly, file), "utf8"));
          for (const asset of Object.values(manifest.files ?? {}) as {
            source: { path: string };
            destinations: Record<string, { bucketName: string; objectKey: string }>;
          }[]) {
            // Only the template for this uniquely named test stack, never shared assets.
            if (!asset.source.path.includes(stack) || !asset.source.path.endsWith(".template.json"))
              continue;
            for (const destination of Object.values(asset.destinations))
              assets.push({ bucket: destination.bucketName, key: destination.objectKey });
          }
        }
        ledger.templateAssets = assets;
        await saveLedger();
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") cleanupFailures.push(String(error));
      }
      if (stackAttempted) {
        try {
          ledger.resources = (
            await aws(["cloudformation", "list-stack-resources", "--stack-name", stack])
          ).StackResourceSummaries;
          await saveLedger();
          await aws(["cloudformation", "delete-stack", "--stack-name", stack]);
          await poll(
            async () => {
              try {
                const result = await aws([
                  "cloudformation",
                  "describe-stacks",
                  "--stack-name",
                  stack,
                ]);
                if (result.Stacks[0].StackStatus === "DELETE_FAILED")
                  throw new Error(`${stack} DELETE_FAILED`);
              } catch (error) {
                if (missing(error)) return true;
                throw error;
              }
              return undefined;
            },
            "stack deletion",
            720_000,
          );
          ledger.stackDeleted = true;
        } catch (error) {
          if (missing(error)) ledger.stackDeleted = true;
          else cleanupFailures.push(String(error));
        }
      }
      if (runtimeId) {
        try {
          await poll(async () => {
            try {
              await aws([
                "bedrock-agentcore-control",
                "get-agent-runtime",
                "--agent-runtime-id",
                runtimeId!,
              ]);
            } catch (error) {
              if (missing(error)) return true;
              throw error;
            }
            return undefined;
          }, "managed runtime deletion");
          const groups = await aws([
            "logs",
            "describe-log-groups",
            "--log-group-name-prefix",
            `/aws/bedrock-agentcore/runtimes/${runtimeId}`,
          ]);
          ledger.logGroups = groups.logGroups.map((g: { logGroupName: string }) => g.logGroupName);
          await saveLedger();
          for (const group of groups.logGroups)
            await aws(["logs", "delete-log-group", "--log-group-name", group.logGroupName]);
          await poll(async () => {
            try {
              await aws([
                "bedrock-agentcore-control",
                "get-workload-identity",
                "--name",
                runtimeId!,
              ]);
            } catch (error) {
              if (missing(error)) return true;
              throw error;
            }
            return undefined;
          }, "managed workload identity deletion");
          ledger.runtimeDeleted = true;
          ledger.workloadIdentityDeleted = true;
        } catch (error) {
          cleanupFailures.push(String(error));
        }
      }
      if (ledger.stackDeleted === true) {
        for (const asset of assets) {
          try {
            const versions = async () => {
              const result = await aws([
                "s3api",
                "list-object-versions",
                "--bucket",
                asset.bucket,
                "--prefix",
                asset.key,
              ]);
              return [...(result.Versions ?? []), ...(result.DeleteMarkers ?? [])].filter(
                (value: { Key: string }) => value.Key === asset.key,
              );
            };
            for (const version of await versions())
              await aws([
                "s3api",
                "delete-object",
                "--bucket",
                asset.bucket,
                "--key",
                asset.key,
                "--version-id",
                version.VersionId,
              ]);
            if ((await versions()).length) {
              cleanupFailures.push(`Retained template asset ${asset.bucket}/${asset.key}`);
            } else {
              asset.deleted = true;
            }
          } catch (error) {
            cleanupFailures.push(String(error));
          }
        }
      }
      ledger.cleanupFailures = cleanupFailures;
      await saveLedger();
    }
    if (failures.length || cleanupFailures.length) {
      throw new AggregateError(
        [...failures, ...cleanupFailures.map((message) => new Error(message))],
        `Harness environment verification failed; see ${join(work, "ledger.json")}`,
      );
    }
  },
);
