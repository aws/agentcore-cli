import { readFileSync } from "node:fs";
import { copyFile, mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join, posix } from "node:path";
import type { Project } from "../../../handlers/project/types";
import type { ProjectRuntime } from "../../../projectSchemas/runtime";
import { buildsImage } from "../../../projectSchemas/constants";
import type { BoxNetwork } from "../boxNetwork";
import { isFile } from "../runtimeBuild";
import { runtimeRunsInBox } from "../templates/boxProfile";
import { BOX_RELEASE, type BoxRelease } from "./boxRelease";
import { assertImageCopiesPolicyFiles, stagedRuntimeProfiles } from "./boxStaging";

/** The folder a box image's Dockerfile copies its box profile and policy files from. */
export const BOX_IMAGE_DIST = ".box-dist";

/**
 * The folder `agentcore dev` stages a box image into, when the Dockerfile names its folder with
 * {@link BOX_DIST_ARG}, so dev never overwrites the Runtime profile build and deploy stage in
 * {@link BOX_IMAGE_DIST}. Dev removes it once the image is built.
 */
export const BOX_DEV_DIST = ".box-dev";

/** The build argument that names the folder a box image copies, in a Dockerfile that declares it. */
export const BOX_DIST_ARG = "BOX_DIST";

/** A Dockerfile line that copies the folder {@link BOX_DIST_ARG} names. */
const COPIES_DIST_ARG = new RegExp(
  `^\\s*COPY\\s+(?:--\\S+\\s+)*\\$\\{${BOX_DIST_ARG}\\}\\/?\\s`,
  "m",
);
const DECLARES_DIST_ARG = new RegExp(`^\\s*ARG\\s+${BOX_DIST_ARG}\\b`, "m");

/** The folder a container runtime's image builds from. */
export function containerBuildContext(projectRoot: string, runtime: ProjectRuntime): string {
  return join(projectRoot, runtime.buildContextPath ?? runtime.codeLocation);
}

/** A Dockerfile line that copies `.box-dist/` by name; a comment that names it does not count. */
const COPIES_DIST_FOLDER = new RegExp(
  `^\\s*(?:COPY|ADD)\\b[^\\n]*${BOX_IMAGE_DIST.replace(".", "\\.")}/`,
  "im",
);

/** Whether a container runtime's Dockerfile copies the staged box in. */
export function imageCopiesBox(projectRoot: string, runtime: ProjectRuntime): boolean {
  if (!buildsImage(runtime.build)) return false;
  const dockerfile = dockerfileOf(projectRoot, runtime);
  if (!isFile(dockerfile)) return false;
  const text = readFileSync(dockerfile, "utf8");
  return COPIES_DIST_FOLDER.test(text) || COPIES_DIST_ARG.test(text);
}

/**
 * Whether a box image's Dockerfile takes the folder it copies from {@link BOX_DIST_ARG}, so dev
 * can stage into {@link BOX_DEV_DIST}. A Dockerfile from an older template copies `.box-dist/`
 * by name, and dev stages there as before.
 */
export function imageTakesBoxDistArg(projectRoot: string, runtime: ProjectRuntime): boolean {
  if (!imageCopiesBox(projectRoot, runtime)) return false;
  const text = readFileSync(dockerfileOf(projectRoot, runtime), "utf8");
  return DECLARES_DIST_ARG.test(text) && COPIES_DIST_ARG.test(text);
}

/** The Dockerfile a container runtime's image builds from. */
function dockerfileOf(projectRoot: string, runtime: ProjectRuntime): string {
  return join(containerBuildContext(projectRoot, runtime), runtime.dockerfile ?? "Dockerfile");
}

/** A policy file to copy into an image's `.box-dist/`: the file, and its path from `.box/`. */
export interface PolicyFileCopy {
  readonly from: string;
  readonly relative: string;
}

/** The file that tells the image's Dockerfile which box release to download, and its checksum. */
const BOX_RELEASE_ENV = "box-release.env";

function boxReleaseEnv({ repo, version, linux }: BoxRelease): string {
  return `BOX_REPO=${repo}\nBOX_VERSION=${version}\nBOX_ASSET=${linux.asset}\nBOX_SHA256=${linux.sha256}\n`;
}

/**
 * The AWS CLI v2 for Linux arm64 that a box image installs when its Runtime profile reads a key
 * from AWS Secrets Manager: Box runs `aws` outside the sandbox to read it. The checksum is of the
 * archive at `url`.
 */
export const AWS_CLI_RELEASE = {
  version: "2.41.1",
  url: "https://awscli.amazonaws.com/awscli-exe-linux-aarch64-2.41.1.zip",
  sha256: "83f3bb8440cf6a05e6289f8024126b8c8e15e9513adfe0d6c059747350cdb1e2",
} as const;

/** The lines of {@link BOX_RELEASE_ENV} that make the image install {@link AWS_CLI_RELEASE}. */
export function awsCliReleaseEnv(): string {
  return `AWS_CLI_URL=${AWS_CLI_RELEASE.url}\nAWS_CLI_SHA256=${AWS_CLI_RELEASE.sha256}\n`;
}

/** Whether the Runtime profile of `network` reads a key from AWS Secrets Manager. */
function readsSecretsManager(network: BoxNetwork | undefined): boolean {
  return (network?.thirdPartyTelemetry ?? []).some(({ secret }) => secret !== undefined);
}

/** A Dockerfile line, not a comment, that names `AWS_CLI_URL`. */
const NAMES_AWS_CLI_URL = /^(?![ \t]*#).*\bAWS_CLI_URL\b/m;

/** A warning for each box container runtime that reads a key with the AWS CLI that its Dockerfile does not install. */
export function awsCliWarnings(project: Project, networks: readonly BoxNetwork[]): string[] {
  return project.spec.runtimes.flatMap((runtime) => {
    if (!buildsImage(runtime.build) || !runtimeRunsInBox(project.spec, runtime)) return [];
    const network = networks.find((candidate) => candidate.runtime === runtime.name);
    const targets = (network?.thirdPartyTelemetry ?? []).filter(
      ({ secret }) => secret !== undefined,
    );
    const dockerfile = dockerfileOf(project.rootPath, runtime);
    if (targets.length === 0 || !isFile(dockerfile)) return [];
    if (NAMES_AWS_CLI_URL.test(readFileSync(dockerfile, "utf8"))) return [];
    const names = targets.map(({ name }) => `[telemetry.${name}]`).join(", ");
    const path = posix.join(
      runtime.buildContextPath ?? runtime.codeLocation,
      runtime.dockerfile ?? "Dockerfile",
    );
    return [
      `Runtime '${runtime.name}' reads the key of ${names} from AWS Secrets Manager on AgentCore ` +
        `Runtime. Box reads that key with the AWS CLI (aws), which ${path} does not install. ` +
        "Thus box cannot read the key, and it does not start the agent. Add the AWS CLI lines " +
        "(the lines that read AWS_CLI_URL) of the agent-python-strands-box Dockerfile.template " +
        "of this CLI to that Dockerfile. Or replace the runtime with a new runtime from the " +
        "template of this CLI.",
    ];
  });
}

/**
 * Writes `<context>/<folder>` for a box image: `profileText`, the profile the image runs, each
 * policy file of `policies` at its path from the agent's local box folder, and the box release the Dockerfile downloads.
 * The folder is rewritten each time.
 */
export async function stageBoxImage(
  context: string,
  profileText: string,
  policies: readonly PolicyFileCopy[],
  folder: string = BOX_IMAGE_DIST,
): Promise<void> {
  const dist = join(context, folder);
  await rm(dist, { recursive: true, force: true });
  await mkdir(dist, { recursive: true });
  await writeFile(join(dist, "profile.toml"), profileText);
  await writeFile(join(dist, BOX_RELEASE_ENV), boxReleaseEnv(BOX_RELEASE));
  for (const { from, relative } of policies) {
    const to = join(dist, ...relative.split("/"));
    await mkdir(dirname(to), { recursive: true });
    await copyFile(from, to);
  }
}

/**
 * Stages box for build and deploy into each container runtime that runs in a box
 * ({@link runtimeRunsInBox}): the build context's `.box-dist/` gets the pinned box (and the AWS
 * CLI, when the Runtime profile reads a key from AWS Secrets Manager), and what the runtime
 * profile writer writes from the runtime's Box network model (the Runtime profile and a byte copy
 * of each policy file it names). `.box/<name>/aws/` gets only what the writer writes, for people to
 * read. Returns the names of the runtimes it staged.
 */
export async function stageBoxContainers(
  project: Project,
  networks: readonly BoxNetwork[],
): Promise<string[]> {
  const runtimes = project.spec.runtimes.filter(
    (runtime) => buildsImage(runtime.build) && runtimeRunsInBox(project.spec, runtime),
  );
  if (runtimes.length === 0) return [];
  const staged = runtimes.map((runtime) => ({
    runtime: runtime.name,
    dist: posix.join(runtime.buildContextPath ?? runtime.codeLocation, BOX_IMAGE_DIST),
    kind: "container" as const,
  }));
  const writeProfile = stagedRuntimeProfiles(project, networks, staged);
  for (const runtime of runtimes) {
    const policyFiles = networks.find((n) => n.runtime === runtime.name)?.policyFiles ?? [];
    assertImageCopiesPolicyFiles(
      dockerfileOf(project.rootPath, runtime),
      runtime.name,
      policyFiles,
    );
  }
  for (const stage of staged) {
    const folder = join(project.rootPath, ...stage.dist.split("/"));
    await rm(folder, { recursive: true, force: true });
    await mkdir(folder, { recursive: true });
    const network = networks.find((candidate) => candidate.runtime === stage.runtime);
    await writeFile(
      join(folder, BOX_RELEASE_ENV),
      boxReleaseEnv(BOX_RELEASE) + (readsSecretsManager(network) ? awsCliReleaseEnv() : ""),
    );
    writeProfile(stage);
  }
  return runtimes.map((runtime) => runtime.name);
}
