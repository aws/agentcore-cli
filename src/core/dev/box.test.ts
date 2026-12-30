import { afterEach, describe, expect, test } from "bun:test";
import { parse } from "smol-toml";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InputValidationError, ProjectStateError, ResourceNotFoundError } from "../../errors";
import type { ProjectRuntime } from "../../projectSchemas/runtime";
import type { DevEvent, DevRunner, DevServerInput } from "../../handlers/project/dev/types";
import type { ProcessRunner, ProcessStreamer, StreamProcessOptions } from "../../io";
import { MissingToolError } from "../../io/exec";
import { BOX_INSTALL_HINT } from "../project/backends/boxRelease";
import { renderBoxProfile } from "../project/templates/boxProfile";
import { resolveRuntimeTemplateShortcut } from "../../handlers/project/shortcuts";
import { ENV_LOCAL_RELATIVE_PATH } from "../project/envLocal";
import {
  BoxDevRunner,
  boxDevPorts,
  hostLibraryFolders,
  sharedBoxPortError,
  withHostLibraries,
} from "./box";
import { NO_AUTO_INSTRUMENTATION } from "./codezip";

/** The line of a CodeZip profile that names its runtime's folder. */
const PROFILE = 'read = ["${{ workspace }}/app/agent"]\n';

const NO_TRACES_NOTICE = { type: "status", message: NO_AUTO_INSTRUMENTATION } as const;

const tempDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function temp(prefix: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  tempDirectories.push(directory);
  return directory;
}

/** Writes the local box profile of the runtime `name`, and the venv of its app folder. */
async function profile(projectRoot: string, name: string): Promise<void> {
  const local = join(projectRoot, ".box", name, "local");
  await mkdir(local, { recursive: true });
  await writeFile(join(local, "profile.toml"), PROFILE.replace("app/agent", `app/${name}`));
  await mkdir(join(projectRoot, "app", name, ".venv", "bin"), { recursive: true });
  await writeFile(join(projectRoot, "app", name, ".venv", "bin", "python"), "");
}

/** A project named `Demo` that holds the agent's box profile in .box/agent/local when `profiled`. */
async function scene(
  profiled: boolean,
  boxOnPath = true,
  options: {
    profile?: string;
    processEnv?: NodeJS.ProcessEnv;
    sitecustomize?: boolean;
    hostLibraries?: readonly string[];
  } = {},
) {
  const projectRoot = await temp("agentcore-box-project-");
  await mkdir(join(projectRoot, "agentcore"));
  await writeFile(join(projectRoot, "agentcore", "agentcore.json"), '{"name":"Demo"}');
  if (profiled) {
    const local = join(projectRoot, ".box", "agent", "local");
    await mkdir(local, { recursive: true });
    await writeFile(join(local, "profile.toml"), options.profile ?? PROFILE);
    await mkdir(join(projectRoot, "app", "agent", ".venv", "bin"), { recursive: true });
    await writeFile(join(projectRoot, "app", "agent", ".venv", "bin", "python"), "");
  }

  const calls: { command: string[]; options: StreamProcessOptions }[] = [];
  const streamProcess: ProcessStreamer = async function* (command, options) {
    calls.push({ command, options });
    yield { type: "stdout", line: "Uvicorn running" };
  };
  const fallbackRuns: DevServerInput[] = [];
  const fallback: DevRunner = {
    async *run(input) {
      fallbackRuns.push(input);
      yield { type: "stdout", line: "fallback" };
    },
  };
  // The venv's OTEL auto-instrumentation folder, which the finder prints behind its marker.
  const sitecustomizeDir = join(projectRoot, "app", "agent", ".venv", "otel-auto");
  if (options.sitecustomize) {
    await mkdir(sitecustomizeDir, { recursive: true });
    await writeFile(join(sitecustomizeDir, "sitecustomize.py"), "");
  }
  const found: string[][] = [];
  const runProcess: ProcessRunner = async (command, runOptions) => {
    found.push(command);
    if (!options.sitecustomize) throw new Error("no opentelemetry in the venv");
    runOptions.onOutput?.(`AGENTCORE_OTEL_SITECUSTOMIZE=${sitecustomizeDir}\n`);
  };
  const checked: string[] = [];
  const runner = new BoxDevRunner({
    runProcess,
    fallback,
    streamProcess,
    checkTool: async (tool, installHint) => {
      checked.push(tool);
      if (!boxOnPath) throw new MissingToolError(tool, installHint);
    },
    ...(options.processEnv && { processEnv: options.processEnv }),
    // The host's own library folders only when a test names some, so a profile does not vary by
    // machine.
    hostLibraries: options.hostLibraries ?? [],
  });
  return { projectRoot, calls, fallbackRuns, runner, checked, sitecustomizeDir, found };
}

function input(
  projectRoot: string,
  port = 8080,
  protocol?: ProjectRuntime["protocol"],
  entrypoint = "main.py",
  boxProject = true,
  box = true,
): DevServerInput {
  return {
    runtime: {
      name: "agent",
      build: "CodeZip",
      codeLocation: "app/agent",
      protocol,
      entrypoint,
      // create writes box.version only for a box template.
      ...(box && { box: { version: "1.0.0" } }),
    } as ProjectRuntime,
    projectRoot,
    boxProject,
    port,
    env: { OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:4318" },
    signal: new AbortController().signal,
  };
}

/** `agent`'s dev input for the runtime `second`, in app/second. */
function secondOf(agent: DevServerInput): DevServerInput {
  return {
    ...agent,
    runtime: { ...agent.runtime, name: "second", codeLocation: "app/second" } as ProjectRuntime,
  };
}

async function collect(events: AsyncIterable<DevEvent>): Promise<DevEvent[]> {
  const collected: DevEvent[] = [];
  for await (const event of events) collected.push(event);
  return collected;
}

describe("BoxDevRunner", () => {
  test("asks the user to install box when it is not on PATH, and runs nothing", async () => {
    const { projectRoot, calls, runner } = await scene(true, false);

    const run = collect(runner.run(input(projectRoot)));

    await expect(run).rejects.toBeInstanceOf(MissingToolError);
    await expect(run).rejects.toThrow(`'box' was not found on your PATH. ${BOX_INSTALL_HINT}`);
    expect(calls).toEqual([]);
  });

  test("needs no box for a project without a box profile", async () => {
    const { projectRoot, checked, fallbackRuns, runner } = await scene(false, false);

    await collect(
      runner.run(input(projectRoot, 8080, undefined, "main.py", true, /* box */ false)),
    );

    expect(checked).toEqual([]);
    expect(fallbackRuns).toHaveLength(1);
  });

  test("runs a dev-time copy of the agent's box profile from the runtime's code folder", async () => {
    const { projectRoot, calls, fallbackRuns, runner } = await scene(true);

    const events = await collect(runner.run({ ...input(projectRoot), env: {} }));

    expect(calls.map(({ command }) => command)).toEqual([
      ["box", "run", "../../agentcore/.cli/box-dev/agent/profile.toml", "--no-banner"],
    ]);
    expect(calls[0]!.options.cwd).toBe(join(projectRoot, "app", "agent"));
    expect(fallbackRuns).toEqual([]);
    expect(events).toEqual([
      {
        type: "status",
        message:
          "Starting the agent in a box (box run ../../agentcore/.cli/box-dev/agent/profile.toml)",
      },
      { type: "stdout", line: "Uvicorn running" },
    ]);
  });

  test("runs each runtime with a dev-time copy of the box profile of that runtime", async () => {
    const { projectRoot, calls, fallbackRuns, runner } = await scene(true);
    await profile(projectRoot, "second");

    await collect(runner.run({ ...secondOf(input(projectRoot)), env: {} }));
    await collect(runner.run({ ...input(projectRoot), env: {} }));

    expect(calls.map(({ command }) => command[2])).toEqual([
      "../../agentcore/.cli/box-dev/second/profile.toml",
      "../../agentcore/.cli/box-dev/agent/profile.toml",
    ]);
    expect(calls.map(({ options }) => options.cwd)).toEqual([
      join(projectRoot, "app", "second"),
      join(projectRoot, "app", "agent"),
    ]);
    expect(fallbackRuns).toEqual([]);
  });

  test("starts box in the runtime's folder for a profile create writes, whatever it says", async () => {
    // So the agent's workspace, and the project grant, are app/agent and nothing else of the
    // project: not agentcore/.env.local, which holds the model's key. The folder comes from
    // agentcore.json, so a profile without its header comment starts there too.
    const runtime = resolveRuntimeTemplateShortcut("agent-python-strands-box", {
      runtimeName: "agent",
    });
    const noComments = renderBoxProfile("Demo", runtime, "us-west-2")!
      .split("\n")
      .filter((line) => !line.startsWith("#"))
      .join("\n");
    const { projectRoot, calls, runner } = await scene(true, true, { profile: noComments });
    // create writes the policy file the profile names; dev copies it beside its dev-time copy.
    await writeFile(join(projectRoot, ".box", "agent", "local", "aws-metadata-block.dw"), "");

    await collect(runner.run({ ...input(projectRoot), env: {} }));

    expect(calls.map(({ command }) => command)).toEqual([
      ["box", "run", "../../agentcore/.cli/box-dev/agent/profile.toml", "--no-banner"],
    ]);
    expect(calls[0]!.options.cwd).toBe(join(projectRoot, "app", "agent"));
  });

  test("hands box run the .env.local values, so it can attach the API key, and not dev's OTEL ones", async () => {
    const { projectRoot, calls, runner } = await scene(true);

    await collect(
      runner.run({
        ...input(projectRoot),
        env: {
          AGENTCORE_CREDENTIAL_AGENTOPENAIAPIKEY: "sk-real",
          OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:4318",
          OTEL_SERVICE_NAME: "agent",
        },
      }),
    );

    const env = calls[0]!.options.env!;
    expect(env.AGENTCORE_CREDENTIAL_AGENTOPENAIAPIKEY).toBe("sk-real");
    expect(env.OTEL_EXPORTER_OTLP_ENDPOINT).toBe(process.env.OTEL_EXPORTER_OTLP_ENDPOINT);
    expect(env.OTEL_SERVICE_NAME).toBe(process.env.OTEL_SERVICE_NAME);
  });

  describe("with an env:// key in the profile", () => {
    const GITHUB_PROFILE =
      PROFILE +
      '[egress.github]\ndestinations = ["api.github.com"]\nsecret.ref = "env://GITHUB_TOKEN"\n';

    test("hands box run the shell's value, and writes no .env.local", async () => {
      const { projectRoot, calls, runner } = await scene(true, true, {
        profile: GITHUB_PROFILE,
        processEnv: { GITHUB_TOKEN: "ghp_shell" },
      });

      const events = await collect(runner.run({ ...input(projectRoot), env: {} }));

      expect(calls[0]!.options.env!.GITHUB_TOKEN).toBe("ghp_shell");
      expect(existsSync(join(projectRoot, "agentcore", ".env.local"))).toBe(false);
      expect(events.some((event) => "message" in event && event.message.includes("not set"))).toBe(
        false,
      );
    });

    test("prefers the shell's value to .env.local's, and says which, with no value", async () => {
      // A wide-scope GITHUB_TOKEN in a shell profile would otherwise silently replace a narrow
      // project token in .env.local.
      const { projectRoot, calls, runner } = await scene(true, true, {
        profile: GITHUB_PROFILE,
        processEnv: { GITHUB_TOKEN: "ghp_shell" },
      });

      const events = await collect(
        runner.run({ ...input(projectRoot), env: { GITHUB_TOKEN: "ghp_file" } }),
      );

      expect(calls[0]!.options.env!.GITHUB_TOKEN).toBe("ghp_shell");
      expect(events).toContainEqual({
        type: "status",
        message:
          "GITHUB_TOKEN, which [egress.github] of the box profile reads, is set in this shell and " +
          `in ${ENV_LOCAL_RELATIVE_PATH} to different values; box uses the shell's`,
      });
      expect(JSON.stringify(events)).not.toMatch(/ghp_shell|ghp_file/);
    });

    test("uses .env.local's value when the shell has none", async () => {
      const { projectRoot, calls, runner } = await scene(true, true, {
        profile: GITHUB_PROFILE,
        processEnv: {},
      });

      await collect(runner.run({ ...input(projectRoot), env: { GITHUB_TOKEN: "ghp_file" } }));

      expect(calls[0]!.options.env!.GITHUB_TOKEN).toBe("ghp_file");
    });

    test("uses .env.local's value, with no warning, when the shell's is blank", async () => {
      // A blank shell value, such as an unset CI secret, hid the .env.local one from the check
      // but not from box run, so dev warned that box would not start, and box started.
      const { projectRoot, calls, runner } = await scene(true, true, {
        profile: GITHUB_PROFILE,
        processEnv: { GITHUB_TOKEN: "" },
      });

      const events = await collect(
        runner.run({ ...input(projectRoot), env: { GITHUB_TOKEN: "ghp_file" } }),
      );

      expect(calls[0]!.options.env!.GITHUB_TOKEN).toBe("ghp_file");
      expect(JSON.stringify(events)).not.toContain("GITHUB_TOKEN for [egress.github]");
    });

    test("warns when neither has it, before box run reports it", async () => {
      const { projectRoot, calls, runner } = await scene(true, true, {
        profile: GITHUB_PROFILE,
        processEnv: {},
      });

      const events = await collect(runner.run({ ...input(projectRoot), env: {} }));

      expect(events).toContainEqual({
        type: "status",
        message:
          "the box profile .box/agent/local/profile.toml reads GITHUB_TOKEN for [egress.github], " +
          "but it is not set, and box does not start without it. Export it in this shell " +
          "(export GITHUB_TOKEN=...) or put it in " +
          `${ENV_LOCAL_RELATIVE_PATH}, then restart dev.`,
      });
      // box run still starts, so its own error follows the warning.
      expect(calls).toHaveLength(1);
    });
  });

  test("runs the agent the usual way when the project has no box profile", async () => {
    const { projectRoot, calls, fallbackRuns, runner } = await scene(false);

    const events = await collect(
      runner.run(input(projectRoot, 8080, undefined, "main.py", true, /* box */ false)),
    );

    expect(calls).toEqual([]);
    expect(fallbackRuns).toHaveLength(1);
    expect(events).toEqual([{ type: "stdout", line: "fallback" }]);
  });

  test("refuses a box runtime when the project has no box profile", async () => {
    const { projectRoot, calls, fallbackRuns, runner } = await scene(false);

    const error = await collect(runner.run(input(projectRoot, 8080, "HTTP", "start.py"))).catch(
      (caught) => caught,
    );

    expect(error).toBeInstanceOf(ResourceNotFoundError);
    expect((error as Error).message).toContain(
      'runtime "agent" runs its agent in a box (it has box.version in agentcore.json)',
    );
    expect(calls).toEqual([]);
    expect(fallbackRuns).toHaveLength(0);
  });

  test("runs the agent the usual way outside a Box project, even with a box profile", async () => {
    const { projectRoot, calls, fallbackRuns, runner, checked } = await scene(true);

    const events = await collect(
      runner.run(input(projectRoot, 8080, "HTTP", "main.py", /* boxProject */ false, false)),
    );

    expect(calls).toEqual([]);
    expect(checked).toEqual([]);
    expect(fallbackRuns).toHaveLength(1);
    // The profile was written for a Box project, so dev says why it does not use it.
    expect(events).toEqual([
      {
        type: "status",
        message: 'Running without a box: agentcore.json has no "projectType": "box"',
      },
      { type: "stdout", line: "fallback" },
    ]);
  });

  test("says nothing about box outside a Box project with no box profile", async () => {
    const { projectRoot, runner } = await scene(false);

    const events = await collect(
      runner.run(input(projectRoot, 8080, "HTTP", "main.py", /* boxProject */ false, false)),
    );

    expect(events).toEqual([{ type: "stdout", line: "fallback" }]);
  });

  test.each([
    ["outside a Box project", false],
    ["in a Box project", true],
  ])("runs a user's own start.py with no box.version the usual way %s", async (_, boxProject) => {
    const { projectRoot, calls, fallbackRuns, runner } = await scene(false);

    const events = await collect(
      runner.run(input(projectRoot, 8080, "HTTP", "start.py", boxProject, /* box */ false)),
    );

    // Only box.version in a Box project makes a runtime boxed, not its entry point.
    expect(calls).toEqual([]);
    expect(fallbackRuns).toHaveLength(1);
    expect(events).toEqual([{ type: "stdout", line: "fallback" }]);
  });

  test('refuses a runtime that starts box when agentcore.json has no "projectType": "box"', async () => {
    const { projectRoot, calls, fallbackRuns, runner } = await scene(true);

    const error = await collect(
      runner.run(input(projectRoot, 8080, "HTTP", "start.py", /* boxProject */ false)),
    ).catch((caught) => caught);

    expect(error).toBeInstanceOf(ProjectStateError);
    expect((error as Error).message).toBe(
      'runtime "agent" runs its agent in a box (it has box.version), but agentcore.json has no ' +
        '"projectType": "box". Add "projectType": "box" back to agentcore.json, then retry.',
    );
    expect(calls).toEqual([]);
    expect(fallbackRuns).toHaveLength(0);
  });

  test("says nothing about traces when dev collects none", async () => {
    const { projectRoot, runner } = await scene(true);

    const events = await collect(runner.run({ ...input(projectRoot), env: {} }));

    expect(events).not.toContainEqual(NO_TRACES_NOTICE);
  });

  test("sends the agent's traces and box's records to dev's collector, from a dev-time profile", async () => {
    const { projectRoot, calls, runner, sitecustomizeDir, found } = await scene(true, true, {
      sitecustomize: true,
    });
    await writeFile(
      join(projectRoot, ".box", "agent", "local", "profile.toml"),
      'policies = ["policy.dw"]\n' +
        PROFILE +
        '[agent.env]\nPYTHONPATH = "/mine"\nOTEL_SERVICE_NAME = "mine"\n',
    );
    await writeFile(join(projectRoot, ".box", "agent", "local", "policy.dw"), "// rules\n");
    const local = readFileSync(join(projectRoot, ".box", "agent", "local", "profile.toml"), "utf8");

    const events = await collect(runner.run(input(projectRoot)));

    expect(found[0]?.slice(0, 9)).toEqual([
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
    expect(calls.map(({ command }) => command)).toEqual([
      ["box", "run", "../../agentcore/.cli/box-dev/agent/profile.toml", "--no-banner"],
    ]);
    expect(events).toContainEqual({
      type: "status",
      message:
        "Traces of the agent and box's records go to the dev collector (box profile agentcore/.cli/box-dev/agent/profile.toml)",
    });
    const dev = parse(
      readFileSync(
        join(projectRoot, "agentcore", ".cli", "box-dev", "agent", "profile.toml"),
        "utf8",
      ),
    ) as Record<string, any>;
    expect(dev.telemetry.agentcore_dev).toEqual({
      kind: "otlp",
      destination: "http://127.0.0.1:4318",
      accepts: ["traces", "logs"],
      include: ["deny", "permit", "trace", "logs"],
    });
    // The user's own values win, and their PYTHONPATH stays after the auto-instrumentation folder.
    expect(dev.agent.env.PYTHONPATH).toBe(`${sitecustomizeDir}:/mine`);
    expect(dev.agent.env.OTEL_SERVICE_NAME).toBe("mine");
    expect(dev.agent.env.OTEL_TRACES_EXPORTER).toBe("otlp");
    expect(dev.agent.env.OTEL_EXPORTER_OTLP_ENDPOINT).toBeUndefined();
    expect(
      readFileSync(join(projectRoot, "agentcore", ".cli", "box-dev", "agent", "policy.dw"), "utf8"),
    ).toBe("// rules\n");
    // The committed profile is unchanged.
    expect(readFileSync(join(projectRoot, ".box", "agent", "local", "profile.toml"), "utf8")).toBe(
      local,
    );
  });

  test("runs the dev-time profile under a name of its own, so box binds the local profile's name to the local profile only", async () => {
    const { projectRoot, runner } = await scene(true, true, {
      profile: `${PROFILE}\n[profile]\nname = "Demo-agent"\n`,
    });

    await collect(runner.run(input(projectRoot)));

    const dev = parse(
      readFileSync(
        join(projectRoot, "agentcore", ".cli", "box-dev", "agent", "profile.toml"),
        "utf8",
      ),
    ) as Record<string, any>;
    const local = parse(
      readFileSync(join(projectRoot, ".box", "agent", "local", "profile.toml"), "utf8"),
    ) as Record<string, any>;
    expect(dev.profile.name).toBe("Demo-agent-dev");
    expect(local.profile.name).toBe("Demo-agent");
  });

  test("sends box's records, but not the agent's spans, to dev's collector when the venv has no auto-instrumentation", async () => {
    const { projectRoot, calls, runner, found } = await scene(true);

    const events = await collect(runner.run(input(projectRoot)));

    expect(found).toHaveLength(1);
    expect(calls.map(({ command }) => command)).toEqual([
      ["box", "run", "../../agentcore/.cli/box-dev/agent/profile.toml", "--no-banner"],
    ]);
    expect(events.slice(0, 2)).toEqual([
      NO_TRACES_NOTICE,
      {
        type: "status",
        message:
          "Box's records go to the dev collector (box profile agentcore/.cli/box-dev/agent/profile.toml)",
      },
    ]);
    const dev = parse(
      readFileSync(
        join(projectRoot, "agentcore", ".cli", "box-dev", "agent", "profile.toml"),
        "utf8",
      ),
    ) as Record<string, any>;
    expect(dev.telemetry.agentcore_dev.destination).toBe("http://127.0.0.1:4318");
    expect(dev.agent.env.OTEL_TRACES_EXPORTER).toBe("otlp");
    expect(dev.agent.env.PYTHONPATH).toBeUndefined();
  });

  test("gives the collector's copy the local profile's paths and its policy files, whatever their names", async () => {
    const { projectRoot, calls, runner } = await scene(true, true, {
      sitecustomize: true,
      profile:
        `policies = ["my rules.dw"]\n${PROFILE}\n[agent.env]\n` +
        'CONFIG = "${{ profile }}/app.cfg"\n',
    });
    await writeFile(join(projectRoot, ".box", "agent", "local", "my rules.dw"), "// rules\n");

    await collect(runner.run(input(projectRoot)));

    expect(calls).toHaveLength(1);
    const copy = join(projectRoot, "agentcore", ".cli", "box-dev", "agent");
    const dev = parse(readFileSync(join(copy, "profile.toml"), "utf8")) as Record<string, any>;
    expect(dev.agent.env.CONFIG).toBe(`${join(projectRoot, ".box", "agent", "local")}/app.cfg`);
    expect(Object.keys(dev.telemetry)).toEqual(["agentcore_dev"]);
    expect(readFileSync(join(copy, "my rules.dw"), "utf8")).toBe("// rules\n");
  });

  describe("with dev's collector off", () => {
    const NAMED = `${PROFILE}\n[profile]\nname = "Demo-agent"\n`;

    /** The dev-time profile that dev wrote for `agent`, parsed. */
    function devProfile(projectRoot: string): Record<string, any> {
      return parse(
        readFileSync(
          join(projectRoot, "agentcore", ".cli", "box-dev", "agent", "profile.toml"),
          "utf8",
        ),
      ) as Record<string, any>;
    }

    async function expectNamedCopyOnly(
      projectRoot: string,
      calls: { command: string[] }[],
      found: string[][],
    ): Promise<void> {
      expect(calls[0]!.command[2]).toBe("../../agentcore/.cli/box-dev/agent/profile.toml");
      expect(found).toEqual([]);
      const dev = devProfile(projectRoot);
      expect(dev.profile.name).toBe("Demo-agent-dev");
      expect(dev.telemetry).toBeUndefined();
      expect(dev.agent?.env?.OTEL_TRACES_EXPORTER).toBeUndefined();
      const local = parse(
        readFileSync(join(projectRoot, ".box", "agent", "local", "profile.toml"), "utf8"),
      ) as Record<string, any>;
      expect(local.profile.name).toBe("Demo-agent");
    }

    test("runs a dev-time copy under a name of its own, with no collector target, when the runtime turns observability off", async () => {
      const { projectRoot, calls, runner, found } = await scene(true, true, {
        sitecustomize: true,
        profile: NAMED,
      });
      const off = input(projectRoot);
      off.runtime = {
        ...off.runtime,
        envVars: [{ name: "DISABLE_ADOT_OBSERVABILITY", value: "true" }],
      } as ProjectRuntime;

      await collect(runner.run(off));

      await expectNamedCopyOnly(projectRoot, calls, found);
    });

    test("grants the agent the host's system library folders in the dev-time copy only", async () => {
      // libstdc++, which LiteLLM's tokenizers links, is in the Linux multiarch folder.
      const { projectRoot, runner } = await scene(true, true, {
        profile: NAMED,
        hostLibraries: ["/usr/lib/x86_64-linux-gnu"],
      });

      await collect(runner.run({ ...input(projectRoot), env: {} }));

      const dev = devProfile(projectRoot);
      expect(dev.agent.filesystem.read).toContainEqual({
        path: "/usr/lib/x86_64-linux-gnu",
        optional: true,
      });
      const local = readFileSync(
        join(projectRoot, ".box", "agent", "local", "profile.toml"),
        "utf8",
      );
      expect(local).not.toContain("x86_64-linux-gnu");
    });

    test("runs a dev-time copy under a name of its own when dev passes no collector endpoint", async () => {
      const { projectRoot, calls, runner, found } = await scene(true, true, {
        sitecustomize: true,
        profile: NAMED,
      });

      await collect(runner.run({ ...input(projectRoot), env: {} }));

      await expectNamedCopyOnly(projectRoot, calls, found);
    });

    test("runs a dev-time copy under a name of its own when the runtime sets enableOtel to false", async () => {
      // With enableOtel false, dev starts no collector for the runtime and passes no endpoint.
      const { projectRoot, calls, runner, found } = await scene(true, true, {
        sitecustomize: true,
        profile: NAMED,
      });
      const off = { ...input(projectRoot), env: {} };
      off.runtime = { ...off.runtime, instrumentation: { enableOtel: false } } as ProjectRuntime;

      await collect(runner.run(off));

      await expectNamedCopyOnly(projectRoot, calls, found);
    });

    test("copies each policy file the local profile names beside the dev-time copy", async () => {
      const { projectRoot, runner } = await scene(true, true, {
        profile: `policies = ["policy.dw"]\n${NAMED}`,
      });
      await writeFile(join(projectRoot, ".box", "agent", "local", "policy.dw"), "// rules\n");

      await collect(runner.run({ ...input(projectRoot), env: {} }));

      expect(
        readFileSync(
          join(projectRoot, "agentcore", ".cli", "box-dev", "agent", "policy.dw"),
          "utf8",
        ),
      ).toBe("// rules\n");
      expect(devProfile(projectRoot).policies).toEqual(["policy.dw"]);
    });

    test("takes a policy file whose name only AgentCore Runtime refuses, and starts box", async () => {
      const { projectRoot, calls, runner } = await scene(true, true, {
        profile: `policies = ["my rules.dw"]\n${NAMED}`,
      });
      await writeFile(join(projectRoot, ".box", "agent", "local", "my rules.dw"), "// rules\n");

      await collect(runner.run({ ...input(projectRoot), env: {} }));

      expect(calls).toHaveLength(1);
      expect(
        readFileSync(
          join(projectRoot, "agentcore", ".cli", "box-dev", "agent", "my rules.dw"),
          "utf8",
        ),
      ).toBe("// rules\n");
    });

    test("names the local profile's folder and file where the profile names its own", async () => {
      const { projectRoot, runner } = await scene(true, true, {
        profile:
          `${NAMED}\n[agent.env]\n` +
          'CONFIG = "${{ profile }}/app.cfg"\n' +
          'SELF = "${{profile.file}}"\n' +
          'LITERAL = "$${{ profile }}"\n' +
          'WORK = "${{ workspace }}/data"\n',
      });

      await collect(runner.run({ ...input(projectRoot), env: {} }));

      const local = join(projectRoot, ".box", "agent", "local");
      expect(devProfile(projectRoot).agent.env).toEqual({
        CONFIG: `${local}/app.cfg`,
        SELF: join(local, "profile.toml"),
        LITERAL: "$${{ profile }}",
        WORK: "${{ workspace }}/data",
      });
      expect(devProfile(projectRoot).read).toEqual(["${{ workspace }}/app/agent"]);
    });
  });

  describe("with box's record of the local profile's name", () => {
    const NAMED = `${PROFILE}\n[profile]\nname = "Demo-agent"\n`;

    async function recordOf(boxHome: string, name: string, owner: string): Promise<void> {
      await mkdir(join(boxHome, "storage", name), { recursive: true });
      await writeFile(join(boxHome, "storage", name, ".profile-source"), `${owner}\n`);
    }

    test("leaves the record and gives no notice, because build's copy has a name of its own", async () => {
      const boxHome = await temp("agentcore-box-home-");
      const { projectRoot, runner } = await scene(true, true, {
        profile: NAMED,
        processEnv: { BOX_HOME: boxHome },
      });
      const local = join(projectRoot, ".box", "agent", "local", "profile.toml");
      await recordOf(boxHome, "Demo-agent", local);

      const events = await collect(runner.run({ ...input(projectRoot), env: {} }));

      const record = join(boxHome, "storage", "Demo-agent", ".profile-source");
      expect(readFileSync(record, "utf8")).toBe(`${local}\n`);
      expect(
        events.some(
          (event) => event.type === "status" && event.message.includes(".profile-source"),
        ),
      ).toBe(false);
    });
  });

  test("runs a runtime the usual way when it has no box profile of its own", async () => {
    const { projectRoot, calls, fallbackRuns, runner } = await scene(true);
    const second = input(projectRoot);
    // The second runtime was added without a box template, so it has no box.version.
    const { box: _box, ...plain } = second.runtime;
    second.runtime = { ...plain, name: "second", codeLocation: "app/second" } as ProjectRuntime;

    const events = await collect(runner.run(second));

    expect(calls).toEqual([]);
    expect(fallbackRuns).toHaveLength(1);
    // The profile of `agent` is not the profile of `second`, so dev says nothing about it.
    expect(events).toEqual([{ type: "stdout", line: "fallback" }]);
  });

  test("says why it runs a runtime with its own box profile but no box.version the usual way", async () => {
    const { projectRoot, fallbackRuns, runner } = await scene(false);
    await profile(projectRoot, "second");
    const second = secondOf(input(projectRoot, 8080, undefined, "main.py", true, /* box */ false));

    const events = await collect(runner.run(second));

    expect(fallbackRuns).toHaveLength(1);
    expect(events).toEqual([
      {
        type: "status",
        message: 'Running without a box: runtime "second" has no box.version in agentcore.json',
      },
      { type: "stdout", line: "fallback" },
    ]);
  });

  test("refuses a box runtime that has no box profile of its own, though another runtime has one", async () => {
    const { projectRoot, calls, fallbackRuns, runner } = await scene(true);

    const run = collect(runner.run(secondOf(input(projectRoot))));

    await expect(run).rejects.toBeInstanceOf(ResourceNotFoundError);
    await expect(run).rejects.toThrow(
      `but ${join(projectRoot, ".box", "second", "local", "profile.toml")} does not exist.`,
    );
    expect(calls).toEqual([]);
    expect(fallbackRuns).toEqual([]);
  });

  test.each([
    ["has no .venv", true],
    ["has the empty .venv that create --skip-install leaves", false],
  ])("tells the user to run uv sync when the runtime %s", async (_, removeVenv) => {
    const { projectRoot, calls, runner } = await scene(true);
    const venv = join(projectRoot, "app", "agent", ".venv");
    await rm(removeVenv ? venv : join(venv, "bin"), { recursive: true });

    const run = collect(runner.run(input(projectRoot)));

    await expect(run).rejects.toBeInstanceOf(ResourceNotFoundError);
    await expect(run).rejects.toThrow("`uv sync` in app/agent");
    expect(calls).toEqual([]);
  });

  test.each([
    {
      name: "expects the dev port of the runtime's protocol",
      port: 8080,
      protocol: "MCP",
      listen: 8000,
    },
    {
      name: "refuses a dev port the box does not listen on",
      port: 8081,
      protocol: undefined,
      listen: 8080,
    },
  ] as const)("$name", async ({ port, protocol, listen }) => {
    const { projectRoot, calls, runner } = await scene(true);

    const run = collect(runner.run(input(projectRoot, port, protocol)));

    await expect(run).rejects.toBeInstanceOf(InputValidationError);
    await expect(run).rejects.toThrow(
      `listens on port ${listen}, but dev chose port ${port}. Free port ${listen}, then retry.`,
    );
    expect(calls).toEqual([]);
  });
});

describe("withHostLibraries", () => {
  const LOCAL =
    '[agent.filesystem]\nread = ["${{ workspace }}", "/usr/lib/aarch64-linux-gnu"]\nexec = ["${{ workspace }}/.venv"]\n';

  test("grants the agent read, not exec, on each host library folder it does not already read", () => {
    const dev = parse(
      withHostLibraries(LOCAL, ["/usr/lib/x86_64-linux-gnu", "/usr/lib/aarch64-linux-gnu"]),
    ) as Record<string, any>;
    expect(dev.agent.filesystem.read).toEqual([
      "${{ workspace }}",
      "/usr/lib/aarch64-linux-gnu",
      { path: "/usr/lib/x86_64-linux-gnu", optional: true },
    ]);
    expect(dev.agent.filesystem.exec).toEqual(["${{ workspace }}/.venv"]);
  });

  test("keeps the profile as it is with no folder to grant", () => {
    expect(withHostLibraries(LOCAL, [])).toBe(LOCAL);
    expect(withHostLibraries(LOCAL, ["/usr/lib/aarch64-linux-gnu"])).toBe(LOCAL);
  });
});

describe("hostLibraryFolders", () => {
  const on =
    (...folders: string[]) =>
    (folder: string) =>
      folders.includes(folder);

  test("names no folder off Linux", () => {
    expect(hostLibraryFolders("darwin", on("/usr/lib64"))).toEqual([]);
    expect(hostLibraryFolders("win32", on("/usr/lib64"))).toEqual([]);
  });

  test("names the multiarch folder on Debian and Ubuntu, not the loader's /usr/lib64 beside it", () => {
    expect(hostLibraryFolders("linux", on("/usr/lib/x86_64-linux-gnu", "/usr/lib64"))).toEqual([
      "/usr/lib/x86_64-linux-gnu",
    ]);
  });

  test("names /usr/lib64 on Amazon Linux and Fedora, which have no multiarch folder", () => {
    expect(hostLibraryFolders("linux", on("/usr/lib64"))).toEqual(["/usr/lib64"]);
    expect(hostLibraryFolders("linux", on())).toEqual([]);
  });
});

const AT_8082 =
  'read = ["${{ workspace }}"]\n\n[[agent.ingress]]\nlisten = "127.0.0.1:8082"\nworkload_port = 8083\n';

describe("the ports of a box profile", () => {
  test("runs the agent on the ingress port its profile declares", async () => {
    const { projectRoot, calls, runner } = await scene(true, true, { profile: AT_8082 });

    await collect(runner.run(input(projectRoot, 8082)));

    expect(calls).toHaveLength(1);
  });

  test("refuses the protocol's port when the profile declares another", async () => {
    const { projectRoot, calls, runner } = await scene(true, true, { profile: AT_8082 });

    const run = collect(runner.run(input(projectRoot, 8080)));

    await expect(run).rejects.toThrow(
      "listens on port 8082, but dev chose port 8080. Free port 8082, then retry.",
    );
    expect(calls).toEqual([]);
  });
});

describe("boxDevPorts", () => {
  const runtime = (name: string, build: string, box = true) =>
    ({
      name,
      build,
      codeLocation: `app/${name}`,
      protocol: "HTTP",
      ...(box && { box: { version: "1.0.0" } }),
    }) as unknown as ProjectRuntime;

  test("reads the port pair of each CodeZip box runtime from its profile", async () => {
    const projectRoot = await temp("agentcore-box-ports-");
    const local = join(projectRoot, ".box", "second", "local");
    await mkdir(local, { recursive: true });
    await writeFile(join(local, "profile.toml"), AT_8082);

    const ports = boxDevPorts(projectRoot, true, [
      runtime("agent", "CodeZip"),
      runtime("second", "CodeZip"),
      runtime("image", "Container"),
      runtime("plain", "CodeZip", false),
    ]);

    expect(Object.fromEntries(ports)).toEqual({
      agent: { ingress: 8080, workload: 8081 },
      second: { ingress: 8082, workload: 8083 },
    });
  });

  test("gives no runtime box ports in a project that is not a Box project", async () => {
    const projectRoot = await temp("agentcore-box-ports-");

    expect(boxDevPorts(projectRoot, false, [runtime("agent", "CodeZip")]).size).toBe(0);
  });
});

describe("sharedBoxPortError", () => {
  test("names the two runtimes, the shared port, and the fix", () => {
    const message = sharedBoxPortError(
      new Map([
        ["agent", { ingress: 8080, workload: 8081 }],
        ["second", { ingress: 8080, workload: 8081 }],
      ]),
    );

    expect(message).toContain("'agent' and 'second' on port 8080 and 8081");
    expect(message).toContain("agentcore dev --agent <name>");
    expect(message).toContain("[[agent.ingress]] listen and workload_port");
  });

  test("finds a workload port that is another runtime's ingress port", () => {
    expect(
      sharedBoxPortError(
        new Map([
          ["agent", { ingress: 8080, workload: 8081 }],
          ["second", { ingress: 8081, workload: 8082 }],
        ]),
      ),
    ).toContain("'agent' and 'second' on port 8081");
  });

  test("is silent for runtimes with their own ports", () => {
    expect(
      sharedBoxPortError(
        new Map([
          ["agent", { ingress: 8080, workload: 8081 }],
          ["second", { ingress: 8082, workload: 8083 }],
        ]),
      ),
    ).toBeUndefined();
  });
});
