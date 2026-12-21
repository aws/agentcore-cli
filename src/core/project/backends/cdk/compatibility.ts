import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import semver from "semver";
import { ProjectStateError } from "../../../../errors";
import { ProcessFailedError, runProcess, type ProcessRunner } from "../../../../io";
import type { WorkloadBuilds } from "../../../../handlers/project/types";
import type { ProjectSpec } from "../../../../projectSchemas/project";

export const MINIMUM_COMPATIBLE_CDK_VERSION = "1.0.0";

/** CDK package features a project can depend on beyond the minimum version. */
export type CdkFeature =
  | "ContainerLocal"
  | "Runtime containerUri"
  | "Runtime cpuConfigurations"
  | "Runtime without entrypoint"
  | "merchant payment credentials (Stripe, PayPal, Amazon Pay)"
  | "AwsBilling payment connectors";

/** The first @aws/agentcore-cdk release with each feature. */
export const CDK_FEATURE_RELEASES: Record<CdkFeature, string> = {
  ContainerLocal: "1.2.0",
  "Runtime containerUri": "1.3.0",
  "Runtime cpuConfigurations": "1.7.0",
  "Runtime without entrypoint": "1.8.0",
  "merchant payment credentials (Stripe, PayPal, Amazon Pay)": "1.4.0",
  "AwsBilling payment connectors": "1.4.0",
};

// Runs in Node, like the CDK app: a standalone CLI binary cannot reliably resolve
// the project's external modules through its compiled-in Bun resolver. Prints the
// features the installed @aws/agentcore-cdk lacks on its own stdout line after
// PROBE_RESULT_PREFIX, so Node warnings or preload output around it are ignored.
const PROBE_RESULT_PREFIX = "agentcore-cdk-probe-result:";
const FEATURE_PROBE = `
const { createRequire } = require("node:module");
const { join } = require("node:path");
const wanted = JSON.parse(process.argv[1]);
const loadError = (error) => ({ loadError: error instanceof Error ? error.message : String(error) });
function probe() {
  const projectRequire = createRequire(join(process.cwd(), "package.json"));
  let cdk = {};
  // Only a package that cannot be resolved at all falls through to "update the
  // dependency". A resolved package that fails to load (a dependency of it missing,
  // or it throws) is a broken install, which that advice would hide.
  let resolved = true;
  try {
    projectRequire.resolve("@aws/agentcore-cdk");
  } catch (error) {
    const code = error && error.code;
    if (code !== "MODULE_NOT_FOUND" && code !== "ERR_MODULE_NOT_FOUND") return loadError(error);
    resolved = false;
  }
  if (resolved) {
    try {
      cdk = projectRequire("@aws/agentcore-cdk");
    } catch (error) {
      return loadError(error);
    }
  }
  const supported = {
    ContainerLocal: () =>
      Boolean(cdk.BuildTypeSchema?.safeParse("ContainerLocal").success && cdk.LocalContainerImageAsset),
    // Older Runtime schemas strip containerUri, which would silently build with CodeBuild.
    "Runtime containerUri": () => {
      const containerUri = "123456789012.dkr.ecr.us-west-2.amazonaws.com/compatibility:probe";
      const parsed = cdk.AgentEnvSpecSchema?.safeParse({
        name: "compatibility_probe",
        build: "Container",
        entrypoint: "main.py",
        codeLocation: "app/compatibility_probe",
        containerUri,
      });
      return Boolean(parsed?.success && parsed.data.containerUri === containerUri);
    },
    // Older Runtime schemas require an entrypoint on every runtime.
    "Runtime without entrypoint": () =>
      Boolean(
        cdk.AgentEnvSpecSchema?.safeParse({
          name: "compatibility_probe",
          build: "Container",
          codeLocation: "app/compatibility_probe",
          dockerfile: "Dockerfile",
        }).success,
      ),
    "merchant payment credentials (Stripe, PayPal, Amazon Pay)": () =>
      ["Stripe", "PayPal", "AmazonPay"].every(
        (provider) => cdk.PaymentProviderSchema?.safeParse(provider).success,
      ),
    "Runtime cpuConfigurations": () => {
      const parsed = cdk.AgentEnvSpecSchema?.safeParse({
        name: "cpu_probe",
        build: "CodeZip",
        entrypoint: "main.py",
        codeLocation: "app/cpu_probe",
        runtimeVersion: "PYTHON_3_14",
        platformVersion: "V2",
        cpuConfigurations: [{ architecture: "X86_64" }],
      });
      return Boolean(parsed?.success && parsed.data.cpuConfigurations?.length === 1);
    },
    "AwsBilling payment connectors": () =>
      Boolean(
        cdk.PaymentConnectorSchema?.safeParse({ name: "probe", provider: "AwsBilling" }).success,
      ),
  };
  return {
    missing: wanted.filter((feature) => {
      try {
        return !supported[feature]();
      } catch {
        return true;
      }
    }),
  };
}
process.stdout.write("\\n${PROBE_RESULT_PREFIX}" + JSON.stringify(probe()) + "\\n");
`;

/** The CDK features a project uses. A Harness containerUri predates all of them. */
export function cdkFeaturesFor(
  builds: WorkloadBuilds,
  spec?: Pick<ProjectSpec, "credentials" | "payments" | "runtimes">,
): CdkFeature[] {
  const entries = Object.entries(builds);
  const merchantProviders = new Set(["Stripe", "PayPal", "AmazonPay"]);
  return [
    ...(entries.some(([, build]) => build === "ContainerLocal")
      ? (["ContainerLocal"] as const)
      : []),
    ...(entries.some(([key, build]) => key.startsWith("runtime/") && build === "ContainerUri")
      ? (["Runtime containerUri"] as const)
      : []),
    ...(spec?.runtimes?.some((r) => (r.cpuConfigurations?.length ?? 0) > 0)
      ? (["Runtime cpuConfigurations"] as const)
      : []),
    ...(spec?.runtimes?.some((runtime) => runtime.entrypoint === undefined)
      ? (["Runtime without entrypoint"] as const)
      : []),
    ...(spec?.credentials.some(
      (credential) =>
        credential.authorizerType === "PaymentCredentialProvider" &&
        merchantProviders.has(credential.provider),
    )
      ? (["merchant payment credentials (Stripe, PayPal, Amazon Pay)"] as const)
      : []),
    ...(spec?.payments?.some((manager) =>
      manager.connectors.some((connector) => connector.provider === "AwsBilling"),
    )
      ? (["AwsBilling payment connectors"] as const)
      : []),
  ];
}

/**
 * Verifies in one Node probe that the project's @aws/agentcore-cdk supports every
 * feature in `features`, so an older or missing package never silently drops a
 * setting. Detects support directly, so prereleases and local packages also work.
 * A package that is installed but fails to load is reported with its own error.
 * When the CLI manages the CDK dependencies it installs the version it vends and
 * rejects a newer pin, so the fix is a newer CLI; otherwise it is a newer package.
 */
export async function assertCdkFeatureSupport(
  cdkDirectory: string,
  features: readonly CdkFeature[],
  runner: ProcessRunner = runProcess,
  { dependenciesManaged = true }: { dependenciesManaged?: boolean } = {},
): Promise<void> {
  if (features.length === 0) return;
  let output = "";
  let result: { missing?: CdkFeature[]; loadError?: string };
  try {
    await runner(["node", "--input-type=commonjs", "-e", FEATURE_PROBE, JSON.stringify(features)], {
      cwd: cdkDirectory,
      onOutput: (chunk) => {
        output += chunk;
      },
    });
  } catch (error) {
    // Report the failure itself, never the command line (it holds the whole probe).
    const exitCode = error instanceof ProcessFailedError ? error.meta.exitCode : undefined;
    if (exitCode === null && (error as Error).message.includes("ENOENT")) {
      throw new ProjectStateError(
        "Node.js was not found on your PATH; it is required to check the @aws/agentcore-cdk " +
          `package installed in ${cdkDirectory}. Install Node.js, then rebuild or redeploy.`,
      );
    }
    throw new ProjectStateError(
      `Cannot load @aws/agentcore-cdk from ${cdkDirectory}: the Node.js check failed` +
        `${typeof exitCode === "number" ? ` (exit code ${exitCode})` : ""}.` +
        (output.trim() ? `\n\n${output.trim()}` : ""),
    );
  }
  const resultLine = output.split(/\r?\n/).findLast((line) => line.startsWith(PROBE_RESULT_PREFIX));
  try {
    result = JSON.parse(resultLine?.slice(PROBE_RESULT_PREFIX.length) ?? "") as typeof result;
  } catch {
    throw new ProjectStateError(
      `Cannot load @aws/agentcore-cdk from ${cdkDirectory}: the Node.js check printed no result.` +
        (output.trim() ? `\n\n${output.trim()}` : ""),
    );
  }
  if (result.loadError !== undefined) {
    throw new ProjectStateError(
      `Cannot load @aws/agentcore-cdk from ${cdkDirectory}: ${result.loadError}`,
    );
  }
  const missing = result.missing ?? [];
  if (missing.length === 0) return;
  const minimum = semver.sort(missing.map((feature) => CDK_FEATURE_RELEASES[feature])).at(-1)!;
  const unsupported =
    `This project uses ${missing.join(" and ")}, which its @aws/agentcore-cdk package does not ` +
    `support; ${missing.length === 1 ? "it needs" : "they need"} @aws/agentcore-cdk ${minimum} or newer.`;
  throw new ProjectStateError(
    dependenciesManaged
      ? `${unsupported} The CLI installs the @aws/agentcore-cdk version it ships with, so update ` +
          "the CLI (agentcore update), then rebuild or redeploy."
      : `${unsupported} Install @aws/agentcore-cdk ${minimum} or newer in ${cdkDirectory} ` +
          "(npm install), then rebuild or redeploy.",
  );
}

/** The `@aws/agentcore-cdk` version installed in `node_modules`, if it can be read. */
export async function installedCdkVersion(cdkDirectory: string): Promise<string | undefined> {
  const packagePath = join(cdkDirectory, "node_modules", "@aws", "agentcore-cdk", "package.json");
  try {
    const { version } = JSON.parse(await readFile(packagePath, "utf8")) as { version?: unknown };
    return typeof version === "string" ? version : undefined;
  } catch {
    return undefined;
  }
}

export async function cdkCompatibilityWarning(cdkDirectory: string): Promise<string | undefined> {
  const installedVersion = await installedCdkVersion(cdkDirectory);
  if (
    installedVersion === undefined ||
    semver.valid(installedVersion) === null ||
    !semver.lt(installedVersion, MINIMUM_COMPATIBLE_CDK_VERSION)
  ) {
    return undefined;
  }

  return (
    `This project uses @aws/agentcore-cdk ${installedVersion}, but this CLI requires ` +
    `${MINIMUM_COMPATIBLE_CDK_VERSION} or newer for full compatibility. ` +
    `Update the CDK dependency, then rebuild or redeploy.`
  );
}

/**
 * The script that asks the @aws/agentcore-cdk that the CDK app loads whether its schema takes a
 * passthrough target with `gateway` in place of `endpoint`, as build writes it. It parses a whole
 * target, because the library gives `gateway` a passthrough schema of its own. It loads
 * `dist/schema` of the package by path, and not its constructs, which are slow to load; a package
 * with no `dist/schema` is loaded whole. It prints `accepts`, `refuses`, `not-installed`, or
 * `failed` and the error.
 */
const PASSTHROUGH_GATEWAY_CHECK = `
const path = require("node:path");
let library;
try {
  const entry = require.resolve("@aws/agentcore-cdk");
  try {
    library = require(path.join(path.dirname(entry), "schema"));
  } catch (error) {
    if (!error || error.code !== "MODULE_NOT_FOUND") throw error;
    library = require(entry);
  }
} catch (error) {
  const missing = error && error.code === "MODULE_NOT_FOUND" && /@aws\\/agentcore-cdk/.test(String(error.message));
  process.stdout.write(missing ? "not-installed" : "failed " + (error && error.message));
  process.exit(0);
}
const schema = library.AgentCoreGatewayTargetSchema;
const accepts =
  schema !== undefined &&
  schema.safeParse({
    name: "egress-gateway-check",
    targetType: "passthrough",
    passthrough: { gateway: "check", protocolType: "CUSTOM" },
    outboundAuth: { type: "GATEWAY_IAM_ROLE", service: "bedrock-agentcore" },
  }).success === true;
process.stdout.write(accepts ? "accepts" : "refuses");
`;

/** The answer of {@link cdkAcceptsPassthroughGateway}, with the reason when it is not `accepts`. */
export type PassthroughGatewayCheck =
  | { readonly accepts: true }
  | {
      readonly accepts: false;
      readonly reason: "refuses" | "not-installed" | "no-node" | "timed-out" | "failed";
      readonly detail?: string;
    };

/**
 * Asks the @aws/agentcore-cdk of the CDK app in `cdkDirectory` whether it accepts
 * `passthrough.gateway`. Node runs the check in that folder, so it loads the same library as synth.
 * Each answer other than `accepts` says why: the library refuses the field, is not installed, the
 * check took more than `timeoutMs`, `node` is not there, or the check failed.
 */
export async function cdkAcceptsPassthroughGateway(
  cdkDirectory: string,
  options: { readonly node?: string; readonly timeoutMs?: number } = {},
): Promise<PassthroughGatewayCheck> {
  let stdout: string;
  try {
    ({ stdout } = await promisify(execFile)(
      options.node ?? "node",
      ["-e", PASSTHROUGH_GATEWAY_CHECK],
      { cwd: cdkDirectory, timeout: options.timeoutMs ?? 60_000 },
    ));
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & { killed?: boolean; stderr?: string };
    if (failure.code === "ENOENT") return { accepts: false, reason: "no-node" };
    if (failure.killed) return { accepts: false, reason: "timed-out" };
    const detail = (failure.stderr ?? failure.message).trim().split("\n")[0];
    return { accepts: false, reason: "failed", ...(detail && { detail }) };
  }
  const answer = stdout.trim();
  if (answer === "accepts") return { accepts: true };
  if (answer === "refuses" || answer === "not-installed") return { accepts: false, reason: answer };
  const detail = answer.replace(/^failed\s*/, "");
  return { accepts: false, reason: "failed", ...(detail && { detail }) };
}
