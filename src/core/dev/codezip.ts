import { existsSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { ResourceNotFoundError } from "../../errors";
import type { DevEvent, DevRunner, DevServerInput } from "../../handlers/project/dev/types";
import {
  runProcess,
  streamProcess,
  type ProcessRunner,
  type ProcessStreamer,
  type StreamProcessOptions,
} from "../../io";
import { isDirectory, isFile, resolvePathWithinProject } from "./path";

type CodeZipDevRunnerConfig = {
  streamProcess?: ProcessStreamer;
  runProcess?: ProcessRunner;
};

const SITECUSTOMIZE_MARKER = "AGENTCORE_OTEL_SITECUSTOMIZE=";
// Windows Python defaults piped stdout to the ANSI code page and block buffering.
export const PYTHON_ENV = { PYTHONUTF8: "1", PYTHONUNBUFFERED: "1" } as const;

export class CodeZipDevRunner implements DevRunner {
  private readonly streamProcess: ProcessStreamer;
  private readonly runProcess: ProcessRunner;

  constructor(config: CodeZipDevRunnerConfig = {}) {
    this.streamProcess = config.streamProcess ?? streamProcess;
    this.runProcess = config.runProcess ?? runProcess;
  }

  public async *run(input: DevServerInput): AsyncGenerator<DevEvent, void> {
    const directory = resolve(input.projectRoot, input.runtime.codeLocation);
    if (!isDirectory(directory)) {
      throw new ResourceNotFoundError(`no runtime code directory exists at ${directory}`);
    }
    resolvePathWithinProject(input.projectRoot, directory, "runtime code directory");

    // The schema requires an entrypoint for CodeZip builds, the only ones run here.
    if (input.runtime.entrypoint === undefined) {
      throw new ResourceNotFoundError(`runtime "${input.runtime.name}" has no entrypoint`);
    }
    const [entrypoint] = input.runtime.entrypoint.split(":");
    // the spec stores `.js` to be compatible with deploy, but dev uses `tsx watch` on the source code.
    // therefore we take the `.ts` version of the entrypoint if it exists for dev, and fallback to the
    // `.js` in case a project has a pure js entrypoint.
    const devEntrypoint =
      entrypoint!.endsWith(".js") && isFile(resolve(directory, entrypoint!.replace(/\.js$/, ".ts")))
        ? entrypoint!.replace(/\.js$/, ".ts")
        : entrypoint!;
    const entrypointPath = resolve(directory, devEntrypoint);
    if (!isFile(entrypointPath)) {
      throw new ResourceNotFoundError(`no runtime entrypoint exists at ${entrypointPath}`);
    }
    resolvePathWithinProject(input.projectRoot, entrypointPath, "runtime entrypoint");

    if (!devEntrypoint.endsWith(".py") && !existsSync(join(directory, "node_modules"))) {
      yield { type: "status", message: "Installing Node dependencies with npm" };
      yield* this.streamProcess(["npm", "install"], {
        cwd: directory,
        signal: input.signal,
      });
    }

    yield { type: "status", message: "Starting development server" };
    const serverProcess = commandForRuntime(devEntrypoint, directory, input);
    if (devEntrypoint.endsWith(".py") && input.env?.OTEL_EXPORTER_OTLP_ENDPOINT) {
      // CodeZip runs project code on the host; prepare its venv before the isolated lookup.
      // Box requires an existing venv and must never sync agent-writable metadata here.
      try {
        await this.runProcess(["uv", "sync", "--inexact"], {
          cwd: directory,
          env: serverProcess.options.env,
          signal: input.signal,
        });
      } catch {
        // Optional tracing preparation must not prevent startup with an existing environment.
        input.signal.throwIfAborted();
      }
      const sitecustomizeDir = await findOtelSitecustomizeDir(
        this.runProcess,
        directory,
        input.signal,
      );
      if (sitecustomizeDir) {
        const existing = serverProcess.options.env?.PYTHONPATH;
        serverProcess.options.env = {
          ...serverProcess.options.env,
          PYTHONPATH: existing ? `${sitecustomizeDir}${delimiter}${existing}` : sitecustomizeDir,
        };
      } else {
        yield { type: "status", message: NO_AUTO_INSTRUMENTATION };
      }
    }
    yield* this.streamProcess(serverProcess.command, serverProcess.options);
  }
}

/** Why dev collects no traces of an agent whose venv lacks the OTEL auto-instrumentation. */
export const NO_AUTO_INSTRUMENTATION =
  "OTEL auto-instrumentation is not installed in the agent environment; traces will not be collected. Add aws-opentelemetry-distro to the agent's dependencies to enable them.";

/**
 * Locate the auto-instrumentation sitecustomize.py directory inside the agent's
 * uv environment. Prepending it to PYTHONPATH instruments every Python process —
 * an `opentelemetry-instrument` wrapper would only instrument uvicorn's reloader
 * parent, leaving the re-spawned worker processes untraced.
 */
export async function findOtelSitecustomizeDir(
  runProcess: ProcessRunner,
  directory: string,
  signal: AbortSignal,
): Promise<string | undefined> {
  const output: string[] = [];
  // Subprocess diagnostics merge into onOutput, so read the path behind a marker.
  const script = `import opentelemetry.instrumentation.auto_instrumentation as m, os; print("${SITECUSTOMIZE_MARKER}" + os.path.dirname(m.__file__))`;
  try {
    // Discovery runs on the host before Box starts. Ignore project imports and Python
    // environment settings, and do not sync dependencies from agent-writable metadata.
    await runProcess(["uv", "run", "--no-sync", "python", "-I", "-X", "utf8", "-u", "-c", script], {
      cwd: directory,
      env: { ...process.env, ...PYTHON_ENV },
      onOutput: (chunk) => output.push(chunk),
      signal,
    });
  } catch {
    return undefined;
  }
  const marked = output
    .join("")
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line.startsWith(SITECUSTOMIZE_MARKER));
  const sitecustomizeDir = marked?.slice(SITECUSTOMIZE_MARKER.length);
  if (!sitecustomizeDir || !existsSync(join(sitecustomizeDir, "sitecustomize.py")))
    return undefined;
  return sitecustomizeDir;
}

function commandForRuntime(
  entrypoint: string,
  directory: string,
  input: DevServerInput,
): { command: string[]; options: StreamProcessOptions } {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...(entrypoint.endsWith(".py") ? PYTHON_ENV : {}),
    ...input.env,
    PORT: String(input.port),
    LOCAL_DEV: "1",
  };

  if (input.runtime.protocol === "MCP") {
    env.FASTMCP_PORT = String(input.port);
  }
  if (input.runtime.protocol === "A2A") {
    env.A2A_PORT = String(input.port);
  }

  if (!entrypoint.endsWith(".py")) {
    return {
      command: ["npm", "exec", "--", "tsx", "watch", entrypoint],
      options: { cwd: directory, env, signal: input.signal },
    };
  }

  if ((input.runtime.protocol ?? "HTTP") !== "HTTP") {
    return {
      command: ["uv", "run", "python", entrypoint],
      options: { cwd: directory, env, signal: input.signal },
    };
  }

  const [, handler = "app"] = (input.runtime.entrypoint ?? "").split(":");
  const module = entrypoint.replace(/\.py$/, "").replaceAll("/", ".");
  return {
    command: [
      "uv",
      "run",
      "uvicorn",
      `${module}:${handler}`,
      "--reload",
      "--host",
      "127.0.0.1",
      "--port",
      String(input.port),
    ],
    options: { cwd: directory, env, signal: input.signal },
  };
}
