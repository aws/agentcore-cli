import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join, relative } from "node:path";
import { InputValidationError } from "../../errors";
import type { ProjectRuntime } from "../../projectSchemas/runtime";
import type { DevEvent, DevServerInput } from "../../handlers/project/dev/types";
import type { ProcessEvent, ProcessRunner, ProcessStreamer, StreamProcessOptions } from "../../io";
import { resolveExecutable, runProcess } from "../../io/exec";
import { CodeZipDevRunner, findOtelSitecustomizeDir, NO_AUTO_INSTRUMENTATION } from "./codezip";

type ProcessCall = {
  command: string[];
  options: StreamProcessOptions;
};

const tempDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

function runtime(
  overrides: {
    codeLocation?: string;
    entrypoint?: string;
    protocol?: ProjectRuntime["protocol"];
  } = {},
): ProjectRuntime {
  return {
    name: "hello_world",
    build: "CodeZip",
    entrypoint: "main.py",
    codeLocation: "app/hello-world",
    protocol: "HTTP",
    ...overrides,
  } as ProjectRuntime;
}

async function projectRoot(withNodeModules = false): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "agentcore-codezip-"));
  tempDirectories.push(root);
  await mkdir(join(root, "app", "hello-world"), { recursive: true });
  await mkdir(join(root, "app", "hello-world", "src"));
  await Promise.all(
    ["main.py", "index.js", "src/main.py", "src/index.ts"].map((path) =>
      writeFile(join(root, "app", "hello-world", path), ""),
    ),
  );
  if (withNodeModules) {
    await mkdir(join(root, "app", "hello-world", "node_modules"));
  }
  return root;
}

function harness(
  output: ProcessEvent[] = [],
  site: { dir?: string; fail?: boolean; noise?: string[] } = {},
) {
  const calls: ProcessCall[] = [];
  const discoverCalls: string[][] = [];
  const discoverEnvs: (NodeJS.ProcessEnv | undefined)[] = [];
  const fakeStreamProcess: ProcessStreamer = async function* (command, options) {
    calls.push({ command, options });
    yield* output;
  };
  const fakeRunProcess: ProcessRunner = async (command, options) => {
    if (command[1] === "sync") return;
    discoverCalls.push(command);
    discoverEnvs.push(options.env);
    if (site.fail) throw new Error("discovery failed");
    for (const line of site.noise ?? []) options.onOutput?.(`${line}\n`);
    if (site.dir !== undefined) options.onOutput?.(`AGENTCORE_OTEL_SITECUSTOMIZE=${site.dir}\n`);
  };
  return {
    calls,
    discoverCalls,
    discoverEnvs,
    runner: new CodeZipDevRunner({ streamProcess: fakeStreamProcess, runProcess: fakeRunProcess }),
  };
}

function input(root: string, projectRuntime: ProjectRuntime): DevServerInput {
  return {
    runtime: projectRuntime,
    projectRoot: root,
    boxProject: false,
    port: 9000,
    env: { CUSTOM_ENV: "value" },
    signal: new AbortController().signal,
  };
}

async function collect(events: AsyncIterable<DevEvent>): Promise<DevEvent[]> {
  const collected: DevEvent[] = [];
  for await (const event of events) collected.push(event);
  return collected;
}

describe("CodeZipDevRunner", () => {
  test("rejects a missing runtime code directory", async () => {
    const root = await mkdtemp(join(tmpdir(), "agentcore-codezip-"));
    tempDirectories.push(root);

    await expect(collect(harness().runner.run(input(root, runtime())))).rejects.toThrow(
      /no runtime code directory exists at/,
    );
  });

  test("rejects code and entrypoint paths outside the project root", async () => {
    const root = await projectRoot();
    const outside = await mkdtemp(join(tmpdir(), "agentcore-codezip-outside-"));
    tempDirectories.push(outside);
    await writeFile(join(outside, "main.py"), "");
    await symlink(outside, join(root, "linked"), process.platform === "win32" ? "junction" : "dir");
    await symlink(
      outside,
      join(root, "app", "hello-world", "linked"),
      process.platform === "win32" ? "junction" : "dir",
    );
    const directory = join(root, "app", "hello-world");

    const unsafeRuntimes = [
      runtime({ codeLocation: relative(root, outside) }),
      runtime({ codeLocation: "linked" }),
      runtime({ entrypoint: relative(directory, join(outside, "main.py")) }),
      runtime({ entrypoint: join("linked", "main.py") }),
    ];

    for (const projectRuntime of unsafeRuntimes) {
      const { calls, runner } = harness();
      const result = collect(runner.run(input(root, projectRuntime)));
      await expect(result).rejects.toBeInstanceOf(InputValidationError);
      await expect(result).rejects.toThrow("must be within the project root");
      expect(calls).toHaveLength(0);
    }
  });

  test("runs HTTP Python entrypoints with uvicorn", async () => {
    const root = await projectRoot();
    const { calls, runner } = harness([{ type: "stdout", line: "server output" }]);
    const events = await collect(
      runner.run(input(root, runtime({ entrypoint: "src/main.py:application" }))),
    );

    expect(calls).toHaveLength(1);
    expect(calls[0]?.command).toEqual([
      "uv",
      "run",
      "uvicorn",
      "src.main:application",
      "--reload",
      "--host",
      "127.0.0.1",
      "--port",
      "9000",
    ]);
    expect(calls[0]?.options).toMatchObject({
      cwd: join(root, "app", "hello-world"),
      env: {
        CUSTOM_ENV: "value",
        PORT: "9000",
        LOCAL_DEV: "1",
        PYTHONUTF8: "1",
        PYTHONUNBUFFERED: "1",
      },
    });
    expect(events).toEqual([
      { type: "status", message: "Starting development server" },
      { type: "stdout", line: "server output" },
    ]);
  });

  test("lets the project's own env override the Python defaults", async () => {
    const root = await projectRoot();
    const { calls, runner } = harness();

    await collect(runner.run({ ...input(root, runtime()), env: { PYTHONUTF8: "0" } }));

    expect(calls[0]?.options.env).toMatchObject({ PYTHONUTF8: "0", PYTHONUNBUFFERED: "1" });
  });

  test.each(["MCP", "A2A", "AGUI"] as const)(
    "runs %s Python entrypoints directly",
    async (protocol) => {
      const root = await projectRoot();
      const { calls, runner } = harness();

      await collect(runner.run(input(root, runtime({ protocol, entrypoint: "main.py:handler" }))));

      expect(calls[0]?.command).toEqual(["uv", "run", "python", "main.py"]);
      expect(calls[0]?.options.env?.FASTMCP_PORT).toBe(protocol === "MCP" ? "9000" : undefined);
      expect(calls[0]?.options.env?.A2A_PORT).toBe(protocol === "A2A" ? "9000" : undefined);
    },
  );

  test("installs missing Node dependencies before starting tsx", async () => {
    const root = await projectRoot();
    const { calls, runner } = harness([{ type: "stderr", line: "0 errors" }]);
    const events = await collect(
      runner.run(input(root, runtime({ entrypoint: "src/index.ts:handler" }))),
    );

    expect(calls.map(({ command }) => command)).toEqual([
      ["npm", "install"],
      ["npm", "exec", "--", "tsx", "watch", "src/index.ts"],
    ]);
    expect(events).toEqual([
      { type: "status", message: "Installing Node dependencies with npm" },
      { type: "stderr", line: "0 errors" },
      { type: "status", message: "Starting development server" },
      { type: "stderr", line: "0 errors" },
    ]);
  });

  test("starts tsx directly when Node dependencies exist", async () => {
    const root = await projectRoot(true);
    const { calls, runner } = harness();

    await collect(runner.run(input(root, runtime({ entrypoint: "index.js" }))));

    expect(calls.map(({ command }) => command)).toEqual([
      ["npm", "exec", "--", "tsx", "watch", "index.js"],
    ]);
    expect(calls[0]?.options.env?.PYTHONUTF8).toBeUndefined();
  });

  test("runs the .ts source when a TypeScript runtime's entrypoint is the compiled .js", async () => {
    const root = await projectRoot(true);
    await writeFile(join(root, "app", "hello-world", "main.ts"), "");
    const { calls, runner } = harness();

    await collect(runner.run(input(root, runtime({ entrypoint: "main.js" }))));

    expect(calls.map(({ command }) => command)).toEqual([
      ["npm", "exec", "--", "tsx", "watch", "main.ts"],
    ]);
  });
});

describe("CodeZipDevRunner OTEL instrumentation", () => {
  test("prepares a fresh environment before discovering instrumentation and starting the server", async () => {
    const root = await projectRoot();
    const directory = await sitecustomizeDir();
    const commands: string[][] = [];
    let synced = false;
    const runner = new CodeZipDevRunner({
      runProcess: async (command, options) => {
        commands.push(command);
        if (command[1] === "sync") {
          expect(options.cwd).toBe(join(root, "app", "hello-world"));
          expect(options.env?.CUSTOM_ENV).toBe("value");
          synced = true;
        } else if (synced) {
          options.onOutput?.(`AGENTCORE_OTEL_SITECUSTOMIZE=${directory}\n`);
        }
      },
      streamProcess: async function* (command, options) {
        commands.push(command);
        expect(options.env?.PYTHONPATH).toBe(directory);
        yield { type: "stdout", line: "server started" };
      },
    });

    await collect(runner.run(otelInput(root)));

    expect(commands.map((command) => command.slice(0, 3))).toEqual([
      ["uv", "sync", "--inexact"],
      ["uv", "run", "--no-sync"],
      ["uv", "run", "uvicorn"],
    ]);
  });

  test.each([true, false])(
    "continues after preparation fails when installed instrumentation is %s",
    async (installed) => {
      const root = await projectRoot();
      const directory = installed ? await sitecustomizeDir() : undefined;
      const calls: ProcessCall[] = [];
      const runner = new CodeZipDevRunner({
        runProcess: async (command, options) => {
          if (command[1] === "sync") throw new Error("cannot prepare the environment");
          if (directory) options.onOutput?.(`AGENTCORE_OTEL_SITECUSTOMIZE=${directory}\n`);
        },
        streamProcess: async function* (command, options) {
          calls.push({ command, options });
          yield { type: "stdout", line: "server started" };
        },
      });

      const events = await collect(runner.run(otelInput(root)));

      expect(calls[0]?.command).toEqual([
        "uv",
        "run",
        "uvicorn",
        "main:app",
        "--reload",
        "--host",
        "127.0.0.1",
        "--port",
        "9000",
      ]);
      expect(calls[0]?.options.env?.PYTHONPATH).toBe(directory);
      expect(events).toContainEqual({ type: "stdout", line: "server started" });
      expect(
        events.some(
          (event) => event.type === "status" && event.message === NO_AUTO_INSTRUMENTATION,
        ),
      ).toBe(!installed);
    },
  );

  test("cancellation during preparation stops discovery and server startup", async () => {
    const root = await projectRoot();
    const controller = new AbortController();
    const cancelled = new Error("cancelled during preparation");
    const commands: string[][] = [];
    const runner = new CodeZipDevRunner({
      runProcess: async (command) => {
        commands.push(command);
        controller.abort(cancelled);
        throw controller.signal.reason;
      },
      streamProcess: async function* (command) {
        commands.push(command);
        yield { type: "stdout", line: "server started" };
      },
    });

    await expect(
      collect(runner.run({ ...otelInput(root), signal: controller.signal })),
    ).rejects.toBe(cancelled);
    expect(commands).toEqual([["uv", "sync", "--inexact"]]);
  });

  const python = resolveExecutable("python3") ?? resolveExecutable("python");
  test.skipIf(!python || !resolveExecutable("uv"))(
    "isolates discovery and preserves installed instrumentation during CodeZip preparation",
    async () => {
      const root = await projectRoot();
      const directory = join(root, "runtime-é");
      await mkdir(directory);
      const env = {
        ...process.env,
        VIRTUAL_ENV: undefined,
        UV_CACHE_DIR: join(root, "uv-cache"),
        UV_PYTHON_DOWNLOADS: "never",
        UV_OFFLINE: "1",
        UV_NO_CONFIG: "1",
        PYTHONPATH: directory,
      };
      await runProcess([python!, "-I", "-m", "venv", "--without-pip", ".venv"], {
        cwd: directory,
        env,
      });
      const venvPython = join(
        directory,
        ".venv",
        ...(process.platform === "win32" ? ["Scripts", "python.exe"] : ["bin", "python"]),
      );
      const output: string[] = [];
      await runProcess(
        [
          venvPython,
          "-I",
          "-X",
          "utf8",
          "-c",
          'import sysconfig; print(sysconfig.get_path("purelib"))',
        ],
        { cwd: directory, env, onOutput: (chunk) => output.push(chunk) },
      );
      const sitePackages = output.join("").trim();
      const installed = join(
        sitePackages,
        "opentelemetry",
        "instrumentation",
        "auto_instrumentation",
      );
      await mkdir(installed, { recursive: true });
      await writeFile(join(installed, "__init__.py"), "");
      await writeFile(join(installed, "sitecustomize.py"), "");

      // The protected venv is already provisioned; changed project metadata must not sync it.
      await writeFile(
        join(directory, "pyproject.toml"),
        '[project]\nname = "discovery-test"\nversion = "0.0.0"\n' +
          'dependencies = ["agentcore-discovery-test-nonexistent-package==0.0.0"]\n',
      );
      const marker = join(directory, "project-imported");
      await mkdir(join(directory, "opentelemetry"));
      await writeFile(
        join(directory, "opentelemetry", "__init__.py"),
        'from pathlib import Path\nPath(__file__).parent.parent.joinpath("project-imported").touch()\n' +
          "from pkgutil import extend_path\n__path__ = extend_path(__path__, __name__)\n",
      );
      const run: ProcessRunner = (command, options) =>
        runProcess(command, { ...options, env: { ...options.env, ...env } });
      // Prove the planted import executes without isolation even when discovery succeeds.
      const unisolated: ProcessRunner = (command, options) =>
        run(
          command.filter((arg) => arg !== "-I"),
          options,
        );
      const signal = new AbortController().signal;
      expect(await findOtelSitecustomizeDir(unisolated, directory, signal)).toBe(installed);
      expect(existsSync(marker)).toBe(true);
      await rm(marker);

      expect(await findOtelSitecustomizeDir(run, directory, signal)).toBe(installed);
      expect(existsSync(marker)).toBe(false);

      // Model instrumentation installed separately from the project's declared dependencies.
      const distribution = "agentcore_discovery_test_instrumentation-0.0.0.dist-info";
      await mkdir(join(sitePackages, distribution));
      await writeFile(
        join(sitePackages, distribution, "METADATA"),
        "Metadata-Version: 2.1\nName: agentcore-discovery-test-instrumentation\nVersion: 0.0.0\n",
      );
      await writeFile(
        join(sitePackages, distribution, "RECORD"),
        [
          "opentelemetry/instrumentation/auto_instrumentation/__init__.py,,",
          "opentelemetry/instrumentation/auto_instrumentation/sitecustomize.py,,",
          `${distribution}/METADATA,,`,
          `${distribution}/RECORD,,`,
          "",
        ].join("\n"),
      );
      await writeFile(
        join(directory, "pyproject.toml"),
        '[project]\nname = "discovery-test"\nversion = "0.0.0"\ndependencies = []\n',
      );
      await writeFile(join(directory, "main.py"), "");
      const runner = new CodeZipDevRunner({
        runProcess: run,
        streamProcess: async function* (_command, options) {
          expect(options.env?.PYTHONPATH).toBe(`${installed}${delimiter}${directory}`);
          yield { type: "stdout", line: "server started" };
        },
      });
      const devInput = otelInput(root, { PYTHONPATH: directory });
      const events = await collect(
        runner.run({
          ...devInput,
          runtime: runtime({ codeLocation: relative(root, directory) }),
        }),
      );
      expect(events).toContainEqual({ type: "stdout", line: "server started" });
      expect(existsSync(join(installed, "sitecustomize.py"))).toBe(true);
      expect(existsSync(marker)).toBe(false);

      // An exact sync would remove this distribution, proving the preservation check is effective.
      await run(["uv", "sync"], { cwd: directory, signal });
      expect(existsSync(join(installed, "sitecustomize.py"))).toBe(false);
    },
    15_000,
  );

  async function sitecustomizeDir(): Promise<string> {
    const directory = await mkdtemp(join(tmpdir(), "otel-site-"));
    tempDirectories.push(directory);
    await writeFile(join(directory, "sitecustomize.py"), "");
    return directory;
  }

  function otelInput(root: string, extraEnv: Record<string, string> = {}): DevServerInput {
    const base = input(root, runtime());
    return {
      ...base,
      env: { ...base.env, OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:4318", ...extraEnv },
    };
  }

  test("prepends the sitecustomize directory to PYTHONPATH when instrumentation is installed", async () => {
    const root = await projectRoot();
    const directory = await sitecustomizeDir();
    const { calls, discoverCalls, discoverEnvs, runner } = harness([], { dir: directory });

    await collect(runner.run(otelInput(root)));

    expect(discoverCalls[0]?.slice(0, 9)).toEqual([
      "uv",
      "run",
      "--no-sync",
      "python",
      "-I",
      "-X",
      "utf8",
      "-u",
      "-c",
    ]);
    expect(discoverEnvs[0]).toMatchObject({ PYTHONUTF8: "1", PYTHONUNBUFFERED: "1" });
    expect(calls[0]?.options.env?.PYTHONPATH).toBe(directory);
  });

  test("reads the marked path even when uv writes progress to the merged output", async () => {
    const root = await projectRoot();
    const directory = await sitecustomizeDir();
    const { calls, runner } = harness([], {
      dir: directory,
      noise: ["Resolved 12 packages", "Installed 12 packages"],
    });

    await collect(runner.run(otelInput(root)));

    expect(calls[0]?.options.env?.PYTHONPATH).toBe(directory);
  });

  test("preserves an existing PYTHONPATH", async () => {
    const root = await projectRoot();
    const directory = await sitecustomizeDir();
    const { calls, runner } = harness([], { dir: directory });

    await collect(runner.run(otelInput(root, { PYTHONPATH: "/existing" })));

    expect(calls[0]?.options.env?.PYTHONPATH).toBe(`${directory}${delimiter}/existing`);
  });

  test("does not run discovery without an OTEL endpoint or for Node entrypoints", async () => {
    const root = await projectRoot(true);
    const { discoverCalls, runner } = harness();

    await collect(runner.run(input(root, runtime())));
    await collect(runner.run({ ...otelInput(root), runtime: runtime({ entrypoint: "index.js" }) }));

    expect(discoverCalls).toEqual([]);
  });

  test.each([
    ["discovery failure", { fail: true }],
    ["missing sitecustomize.py", { dir: "/nonexistent" }],
  ] as const)("warns and starts untraced on %s", async (_case, site) => {
    const root = await projectRoot();
    const { calls, discoverCalls, runner } = harness([], site);

    const events = await collect(runner.run(otelInput(root)));

    expect(discoverCalls).toHaveLength(1);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.options.env?.PYTHONPATH).toBeUndefined();
    expect(events).toContainEqual({
      type: "status",
      message: expect.stringContaining("traces will not be collected"),
    });
  });
});
