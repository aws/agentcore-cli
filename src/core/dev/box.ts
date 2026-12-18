import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { copyFile, mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join, posix } from "node:path";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";
import { InputValidationError, ProjectStateError, ResourceNotFoundError } from "../../errors";
import type { DevEvent, DevRunner, DevServerInput } from "../../handlers/project/dev/types";
import { runProcess, streamProcess, type ProcessRunner, type ProcessStreamer } from "../../io";
import { requireTool } from "../../io/exec";
import { BOX_INSTALL_HINT } from "../project/backends/boxRelease";
import { boxDevPolicyFileCopies } from "../project/boxNetworkSource";
import { boxDevSecrets, missingBoxSecretWarning, shadowedBoxSecretNote } from "./boxDevSecrets";
import {
  boxDevNamedProfile,
  boxDevProfileFolder,
  boxDevTelemetryProfile,
  type BoxDevTelemetryOptions,
} from "./boxDevTelemetry";
import { findOtelSitecustomizeDir, NO_AUTO_INSTRUMENTATION } from "./codezip";
import {
  boxIngressPort,
  boxLocalProfileFile,
  boxLocalProfilePath,
  boxProfilePorts,
  boxStartFolder,
  observabilityOff,
  runsInBox,
} from "../project/templates/boxProfile";
import type { ProjectRuntime } from "../../projectSchemas/runtime";
import type { BoxDevPorts } from "./port";

type BoxDevRunnerConfig = {
  /** The runner used when the project has no box profile. */
  fallback: DevRunner;
  streamProcess?: ProcessStreamer;
  /** Runs the venv's Python to find its OTEL auto-instrumentation; tests inject one. */
  runProcess?: ProcessRunner;
  /** Fails when `box` is not on PATH, with the install hint; tests inject one. */
  checkTool?: (tool: string, installHint: string) => Promise<void>;
  /** The environment `box run` starts from, the shell's by default; tests inject one. */
  processEnv?: NodeJS.ProcessEnv;
  /** The platform, whose rules for variable names apply to `processEnv`; tests inject one. */
  platform?: NodeJS.Platform;
  /**
   * The host's system library folders the agent gets, from hostLibraryFolders(). Required, so a
   * caller picks them and a profile does not vary by machine without anyone choosing it.
   */
  hostLibraries: readonly string[];
};

/** The multiarch folders Debian and Ubuntu keep their shared libraries in. */
const MULTIARCH_LIBRARY_FOLDERS = [
  "/usr/lib/x86_64-linux-gnu",
  "/usr/lib/aarch64-linux-gnu",
] as const;

/** The folder Amazon Linux and Fedora keep their shared libraries in. */
const LIB64_LIBRARY_FOLDER = "/usr/lib64";

/** Whether `folder` is a directory on this machine by its real path: box refuses a link. */
function isRealDirectory(folder: string): boolean {
  try {
    return statSync(folder).isDirectory() && realpathSync(folder) === folder;
  } catch {
    return false;
  }
}

/**
 * The folders this Linux machine keeps its shared libraries in, which a CodeZip agent reads under
 * `agentcore dev`: the multiarch folders on Debian and Ubuntu, else /usr/lib64 (Amazon Linux,
 * Fedora). Not both: Ubuntu also has a /usr/lib64, which holds only the loader, and a grant on it
 * there stops the agent's start (H0401). None off Linux.
 */
export function hostLibraryFolders(
  platform: NodeJS.Platform = process.platform,
  isDirectory: (folder: string) => boolean = isRealDirectory,
): string[] {
  if (platform !== "linux") return [];
  const multiarch = MULTIARCH_LIBRARY_FOLDERS.filter(isDirectory);
  if (multiarch.length > 0) return multiarch;
  return isDirectory(LIB64_LIBRARY_FOLDER) ? [LIB64_LIBRARY_FOLDER] : [];
}

/**
 * `profileText`, a dev-time box profile, with a read grant for the agent on each of `folders`. A
 * CodeZip agent runs on the host's Python, and a native module of its venv, such as tokenizers
 * (which LiteLLM imports) or grpc, loads the host's system libraries, such as libstdc++, which box
 * shows the agent only when the profile grants their folder. Read is enough to load them; box
 * refuses exec on /usr/lib64 (B0102). A folder the agent already reads is left as it is. The local
 * and Runtime profiles do not change.
 */
export function withHostLibraries(profileText: string, folders: readonly string[]): string {
  if (folders.length === 0) return profileText;
  const profile = parseToml(profileText) as Record<string, any>;
  const agent = (profile.agent ??= {});
  const filesystem = (agent.filesystem ??= {});
  const read: unknown[] = Array.isArray(filesystem.read) ? filesystem.read : [];
  const present = new Set(
    read.map((grant) => (typeof grant === "string" ? grant : (grant as any)?.path)),
  );
  const added = folders.filter((folder) => !present.has(folder));
  if (added.length === 0) return profileText;
  filesystem.read = [...read, ...added.map((path) => ({ path, optional: true }))];
  return stringifyToml(profile);
}

/**
 * Runs a CodeZip agent with `box run` in the runtime's folder when the project has the agent's
 * box profile, `.box/<agentName>/local/profile.toml`, and with the fallback runner otherwise.
 * `box` is the one on PATH, which the user installs from the box release. The box listens on the
 * profile's ingress port and relays to the agent, so the dev port must be that port.
 */
export class BoxDevRunner implements DevRunner {
  private readonly fallback: DevRunner;
  private readonly streamProcess: ProcessStreamer;
  private readonly runProcess: ProcessRunner;
  private readonly checkTool: NonNullable<BoxDevRunnerConfig["checkTool"]>;
  private readonly processEnv: NodeJS.ProcessEnv;
  private readonly platform: NodeJS.Platform;
  private readonly hostLibraries: readonly string[];

  constructor(config: BoxDevRunnerConfig) {
    this.fallback = config.fallback;
    this.streamProcess = config.streamProcess ?? streamProcess;
    this.runProcess = config.runProcess ?? runProcess;
    this.checkTool = config.checkTool ?? requireTool;
    this.processEnv = config.processEnv ?? process.env;
    this.platform = config.platform ?? process.platform;
    this.hostLibraries = config.hostLibraries;
  }

  public async *run(input: DevServerInput): AsyncGenerator<DevEvent, void> {
    const profileFile = boxLocalProfileFile(input.runtime.name);
    const profile = boxLocalProfilePath(input.projectRoot, input.runtime.name);
    // As build and deploy, dev decides whether a runtime is boxed from runsInBox alone.
    if (!runsInBox(input.boxProject, input.runtime)) {
      if (input.runtime.box !== undefined) {
        throw new ProjectStateError(notBoxProjectMessage(input.runtime.name));
      }
      // A box profile here was written for a box runtime, so say why dev does not use it.
      if (existsSync(profile)) {
        yield {
          type: "status",
          message: input.boxProject
            ? `Running without a box: runtime "${input.runtime.name}" has no box.version in agentcore.json`
            : 'Running without a box: agentcore.json has no "projectType": "box"',
        };
      }
      yield* this.fallback.run(input);
      return;
    }
    if (!existsSync(profile)) {
      throw new ResourceNotFoundError(
        `runtime "${input.runtime.name}" runs its agent in a box (it has box.version in ` +
          `agentcore.json), but ${profile} does not exist. ` +
          "Restore the profile that `agentcore create` or `agentcore add runtime` wrote.",
      );
    }
    const profileText = readFileSync(profile, "utf8");
    const listen = boxProfilePorts(profileText)?.ingress ?? boxIngressPort(input.runtime.protocol);
    if (input.port !== listen) {
      throw new InputValidationError(
        `the box profile ${profile} listens on port ${listen}, but dev chose port ` +
          `${input.port}. Free port ${listen}, then retry.`,
      );
    }
    // `create --skip-install` leaves an empty .venv, which `uv sync` fills; the profile runs its
    // Python.
    const venv = join(input.projectRoot, input.runtime.codeLocation, ".venv");
    if (!existsSync(join(venv, "bin", "python"))) {
      throw new ResourceNotFoundError(
        `${venv} has no Python. Run \`uv sync\` in ${input.runtime.codeLocation}, then retry.`,
      );
    }
    await this.checkTool("box", BOX_INSTALL_HINT);
    // Box always runs a dev-time copy of the profile under a name of its own, so the local
    // profile's name stays free for the user's own `box run`. With dev's collector on, the copy
    // also sends the agent's spans and logs, and box's own records, to the collector
    // (boxDevTelemetry.ts).
    const collector = input.env?.OTEL_EXPORTER_OTLP_ENDPOINT;
    let runProfileFile: string;
    if (collector && !observabilityOff(input.runtime)) {
      const sitecustomizeDir = await findOtelSitecustomizeDir(
        this.runProcess,
        join(input.projectRoot, input.runtime.codeLocation),
        input.signal,
      );
      if (sitecustomizeDir === undefined) {
        yield { type: "status", message: NO_AUTO_INSTRUMENTATION };
      }
      const options: BoxDevTelemetryOptions = {
        destination: collector,
        serviceName: input.runtime.name,
        sitecustomizeDir,
        ownName: true,
        localProfileFile: profile,
      };
      runProfileFile = await writeBoxDevProfile(
        input.projectRoot,
        input.runtime.name,
        withHostLibraries(boxDevTelemetryProfile(profileText, options).text, this.hostLibraries),
      );
      const sent =
        sitecustomizeDir === undefined
          ? "Box's records go"
          : "Traces of the agent and box's records go";
      yield {
        type: "status",
        message: `${sent} to the dev collector (box profile ${runProfileFile})`,
      };
    } else {
      runProfileFile = await writeBoxDevProfile(
        input.projectRoot,
        input.runtime.name,
        withHostLibraries(boxDevNamedProfile(profileText, profile), this.hostLibraries),
      );
    }
    const fileEnv = credentialEnvironment(input.env);
    // box reads each env:// key of the profile from its own environment, picked as build picks it:
    // the shell's value when set and not blank, else agentcore/.env.local's. Dev writes neither.
    const secrets = boxDevSecrets(
      profileText,
      { env: this.processEnv, envLocal: fileEnv },
      this.platform,
    );
    for (const missing of secrets.missing) {
      yield { type: "status", message: missingBoxSecretWarning(profileFile, missing) };
    }
    for (const shadowed of secrets.shadowed) {
      yield { type: "status", message: shadowedBoxSecretNote(shadowed) };
    }
    // box starts in the runtime's code folder for a CodeZip runtime (the project root for a
    // container), so the agent reaches no other folder of the project; box finds the profile from
    // there.
    const startFolder = boxStartFolder(input.runtime);
    const cwd =
      startFolder === ""
        ? input.projectRoot
        : join(input.projectRoot, ...startFolder.split("/").filter(Boolean));
    const profileArg = posix.relative(startFolder, runProfileFile);
    yield {
      type: "status",
      message: `Starting the agent in a box (box run ${profileArg})`,
    };
    yield* this.streamProcess(["box", "run", profileArg, "--no-banner"], {
      cwd,
      env: { ...this.processEnv, ...fileEnv, ...secrets.env },
      signal: input.signal,
    });
  }
}

/**
 * Writes `devProfileText`, the dev-time box profile of agent `agentName`, and a copy of each policy
 * file the local profile names, into the git-ignored `agentcore/.cli/box-dev/<agentName>/`, and
 * returns the profile's path from the project root.
 */
async function writeBoxDevProfile(
  projectRoot: string,
  agentName: string,
  devProfileText: string,
): Promise<string> {
  const folder = boxDevProfileFolder(agentName);
  const directory = join(projectRoot, ...folder.split("/"));
  await rm(directory, { recursive: true, force: true });
  await mkdir(directory, { recursive: true });
  const header =
    `# Written by agentcore dev from ${boxLocalProfileFile(agentName)} for this run, which it\n` +
    "# rewrites each time. Change the local profile instead.\n";
  await writeFile(join(directory, "profile.toml"), header + devProfileText);
  for (const { from, relative } of boxDevPolicyFileCopies(projectRoot, agentName)) {
    const to = join(directory, ...relative.split("/"));
    await mkdir(dirname(to), { recursive: true });
    await copyFile(from, to);
  }
  return posix.join(folder, "profile.toml");
}

/**
 * Why dev cannot run a box runtime: agentcore.json lost its `"projectType": "box"`, so build and
 * deploy would give it no Box gateway, and dev does not run it in a box either.
 */
export function notBoxProjectMessage(runtimeName: string): string {
  return (
    `runtime "${runtimeName}" runs its agent in a box (it has box.version), but agentcore.json ` +
    `has no "projectType": "box". Add "projectType": "box" back to agentcore.json, then retry.`
  );
}

/**
 * The dev environment without its OTEL variables: the `agentcore/.env.local`
 * values, such as a model provider's API key. `box run` reads a profile's
 * `env://` credential from its own environment, and the agent gets only a
 * stand-in value. The OTEL variables point at dev's collector, which the box
 * does not reach.
 */
function credentialEnvironment(env: Record<string, string> | undefined): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env ?? {}).filter(([name]) => !name.startsWith("OTEL_")),
  );
}

export function boxDevPorts(
  projectRoot: string,
  boxProject: boolean,
  runtimes: readonly ProjectRuntime[],
): BoxDevPorts {
  const ports = new Map<string, { ingress: number; workload: number }>();
  for (const runtime of runtimes) {
    if (runtime.build !== "CodeZip" || !runsInBox(boxProject, runtime)) continue;
    const path = boxLocalProfilePath(projectRoot, runtime.name);
    const declared = existsSync(path) ? boxProfilePorts(readFileSync(path, "utf8")) : undefined;
    const ingress = declared?.ingress ?? boxIngressPort(runtime.protocol);
    ports.set(runtime.name, { ingress, workload: declared?.workload ?? ingress + 1 });
  }
  return ports;
}

export function sharedBoxPortError(ports: BoxDevPorts): string | undefined {
  const entries = [...ports];
  const clashes: string[] = [];
  for (let first = 0; first < entries.length; first++) {
    for (let second = first + 1; second < entries.length; second++) {
      const [a, pa] = entries[first]!;
      const [b, pb] = entries[second]!;
      const shared = [pa.ingress, pa.workload].filter(
        (port) => port === pb.ingress || port === pb.workload,
      );
      if (shared.length > 0) clashes.push(`'${a}' and '${b}' on port ${shared.join(" and ")}`);
    }
  }
  if (clashes.length === 0) return undefined;
  return (
    `The box profiles of ${clashes.join(", ")} listen on the same port, so agentcore dev cannot ` +
    "run them at the same time. Run one with `agentcore dev --agent <name>`, or give one of them " +
    "two free ports in its .box/<name>/local/profile.toml: [[agent.ingress]] listen and " +
    "workload_port, and the agent's own port in [agent] command and [agent.env]."
  );
}
