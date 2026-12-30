import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { link, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { InvalidEnvironmentError, ProjectStateError } from "../../errors/errors";
import { credentialEnvVarName } from "../../projectSchemas/credential";
import { boxGatewaySpec, type ProjectSpec } from "../../projectSchemas/project";
import {
  boxDevPolicyFileCopies,
  boxNetworkFailureMessage,
  boxPolicyFileCopies,
  buildCopyProfile,
  readBoxNetworks,
  replaceWrapped,
} from "./boxNetworkSource";
import type { BoxProfileResolver, ResolvedBoxProfile } from "./boxProfileResolver";
import {
  boxErrorLines,
  boxShowOf,
  FakeBoxProfileResolver,
} from "./boxProfileResolver-test-support";
import { telemetryPolicyWriter } from "./boxNetworkWriters";
import { boxTelemetryPolicyFile } from "./boxTelemetry";
import { BOX_RELEASE } from "./backends/boxRelease";
import { tracesToRuntimeLogGroup } from "./templates/boxProfile";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

/** A Box project with the runtime `agent`, with OTEL off: only the OTEL tests turn it on. */
const SPEC = {
  name: "demo",
  projectType: "box",
  runtimes: [
    {
      name: "agent",
      build: "CodeZip",
      entrypoint: "start.py",
      codeLocation: "app/agent",
      instrumentation: { enableOtel: false },
      box: { version: "1.0.0" },
    },
  ],
  memories: [],
  credentials: [],
  agentCoreGateways: [boxGatewaySpec("agent", "strands-box")],
} as unknown as ProjectSpec;

/** What box resolves the profile of {@link project} to: its route `api`, which has no secret. */
const API_ROUTE = { api: { destinations: ["api.example.com"] } };

/** The local box folder of the runtime `agent`, from the project root. */
const LOCAL = [".box", "agent", "local"];

/** A project root whose profile names `policies`, with `.box/agent/local/policy.dw` in it. */
async function project(policies: string[]): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "box-network-source-"));
  directories.push(root);
  await writeProfile(root, "agent", policies);
  await writeFile(join(root, ...LOCAL, "policy.dw"), "// no rule\n");
  return root;
}

/** Writes the local box profile of the runtime `agentName`, which names `policies`. */
async function writeProfile(root: string, agentName: string, policies: string[]): Promise<void> {
  await mkdir(join(root, ".box", agentName, "local"), { recursive: true });
  await writeFile(
    join(root, ".box", agentName, "local", "profile.toml"),
    `policies = ${JSON.stringify(policies)}\n[egress.api]\ndestinations = ["api.example.com"]\n`,
  );
}

/** Writes the local box profile of the runtime `quiet`, which has no route. */
async function quietProfile(root: string): Promise<void> {
  await mkdir(join(root, ".box", "quiet", "local"), { recursive: true });
  await writeFile(join(root, ".box", "quiet", "local", "profile.toml"), "# quiet\n");
}

/** {@link SPEC} with a box runtime and a bound Box gateway for each of `names` after `agent`. */
function specWith(...names: string[]): ProjectSpec {
  return {
    ...SPEC,
    runtimes: [
      ...SPEC.runtimes,
      ...names.map((name) => ({ ...SPEC.runtimes[0]!, name, codeLocation: `app/${name}` })),
    ],
    agentCoreGateways: [
      boxGatewaySpec("agent", "strands-box"),
      ...names.map((name) => boxGatewaySpec(name, "strands-box")),
    ],
  } as unknown as ProjectSpec;
}

const failuresOf = async (root: string) =>
  (await readBoxNetworks(SPEC, root, new FakeBoxProfileResolver()))[0]!.failures.map(
    ({ code, reason, place }) => ({ code, reason, place }),
  );

describe("readBoxNetworks", () => {
  test("reads box's resolution of .box/agent/local/profile.toml, in the project folder, into one model per box runtime", async () => {
    const root = await project(["policy.dw"]);
    const box = new FakeBoxProfileResolver(
      boxShowOf({ egress: API_ROUTE, policy: "// no rule\n" }),
    );

    const [network] = await readBoxNetworks(SPEC, root, box);

    expect(box.calls).toEqual([
      { projectRoot: root, profilePath: ".box/agent/local/profile.toml" },
    ]);
    expect(network?.gateway).toBe("agent-box-egress");
    expect(network?.policyFiles).toEqual(["policy.dw"]);
    // Box writes a route with no secret only as rules, and the target still takes its name.
    expect(network?.hosts.map(({ target }) => target)).toEqual(["egress-api"]);
  });

  test("derives the runtime's AgentCore Runtime profile from the text of its own local profile", async () => {
    const root = await project([]);
    await writeFile(
      join(root, ...LOCAL, "profile.toml"),
      '[limits]\nshell = { timeout = 30 }\n\n[project]\naccess = "read"\n',
    );

    const [network] = await readBoxNetworks(SPEC, root, new FakeBoxProfileResolver());

    // A key that no rule of the derivation changes reaches the Runtime profile as it is.
    expect(network?.runtimeProfile?.limits).toEqual({ shell: { timeout: 30 } });
    expect(network?.runtimeProfile?.project).toEqual({ access: "read" });
  });

  test("finds each runtime's Box gateway by boundRuntime, whatever its name", async () => {
    const root = await project([]);
    const spec = {
      ...SPEC,
      agentCoreGateways: [
        {
          ...boxGatewaySpec("agent", "strands-box"),
          name: "agent-box-egress",
          boundRuntime: undefined,
        },
        { ...boxGatewaySpec("agent", "strands-box"), name: "renamed" },
      ],
    } as unknown as ProjectSpec;

    const [network] = await readBoxNetworks(
      spec,
      root,
      new FakeBoxProfileResolver(boxShowOf({ egress: API_ROUTE })),
    );

    expect(network?.gateway).toBe("renamed");
  });

  test("reads each runtime's own local box profile and policy files, one after the other", async () => {
    const root = await project(["policy.dw"]);
    await writeProfile(root, "second", ["rules.dw"]);
    await writeFile(join(root, ".box", "second", "local", "rules.dw"), "// second\n");
    await quietProfile(root);
    const egress: Record<string, Record<string, unknown>> = {
      ".box/agent/local/profile.toml": API_ROUTE,
      ".box/second/local/profile.toml": { docs: { destinations: ["docs.example.com"] } },
    };
    const calls: string[] = [];
    const resolver: BoxProfileResolver = {
      resolve: async (_root, profilePath) => {
        calls.push(profilePath);
        return boxShowOf({ egress: egress[profilePath] ?? {} });
      },
    };

    const networks = await readBoxNetworks(specWith("second", "quiet"), root, resolver);

    expect(calls).toEqual([
      ".box/agent/local/profile.toml",
      ".box/second/local/profile.toml",
      ".box/quiet/local/profile.toml",
    ]);
    expect(
      networks.map(({ runtime, gateway, hosts, policyFiles }) => [
        runtime,
        gateway,
        hosts.map(({ authority }) => authority),
        policyFiles,
      ]),
    ).toEqual([
      ["agent", "agent-box-egress", ["api.example.com"], ["policy.dw"]],
      ["second", "second-box-egress", ["docs.example.com"], ["rules.dw"]],
      ["quiet", "quiet-box-egress", [], []],
    ]);
  });

  test("grants nothing for a cloudwatch_logs target whose log group is an input, and does not stop for it", async () => {
    const root = await project([]);
    const inputs = {
      kind: "cloudwatch_logs",
      region: "${{ inputs.aws.region }}",
      log_group: "${{ inputs.runtime.log_group }}",
      log_stream: "${{ inputs.runtime.log_stream }}",
      secret: { ref: "aws://" },
    };
    const shown = boxShowOf({ egress: API_ROUTE });
    const plain = new FakeBoxProfileResolver(shown);
    const withInputs = new FakeBoxProfileResolver({
      ...shown,
      boxToml: { ...shown.boxToml, telemetry: { mine: inputs } },
    });

    const [base] = await readBoxNetworks(SPEC, root, plain);
    const [network] = await readBoxNetworks(SPEC, root, withInputs);

    // The Runtime profile sends to the runtime's own log group through inputs by default.
    const telemetry = network?.runtimeProfile?.telemetry as Record<string, unknown>;
    expect(telemetry.agentcore).toMatchObject({ log_group: "${{ inputs.runtime.log_group }}" });
    expect(network?.telemetry).toBeUndefined();
    expect(network?.failures).toEqual(base!.failures);
    expect(network?.warnings).toEqual(base!.warnings);
    const { files } = telemetryPolicyWriter.edits([network!], {
      spec: SPEC,
      projectRoot: root,
      env: {},
      envLocal: {},
    });
    expect(files).toEqual([{ path: boxTelemetryPolicyFile("agent"), remove: true }]);
  });

  test("refuses an entry whose API key credential another runtime takes for another variable", async () => {
    const root = await project([]);
    const github = (variable: string, host: string) => ({
      github: { destinations: [host], secret: { ref: `env://${variable}` } },
    });
    const profiles: Record<string, ReturnType<typeof github>> = {
      ".box/agent/local/profile.toml": github("GITHUB_TOKEN", "api.github.com"),
      ".box/second/local/profile.toml": github("OTHER_TOKEN", "api.other.example.com"),
      ".box/third/local/profile.toml": github("GITHUB_TOKEN", "uploads.github.com"),
    };
    for (const [file, egress] of Object.entries(profiles)) {
      const { destinations, secret } = egress.github;
      await mkdir(join(root, file, ".."), { recursive: true });
      await writeFile(
        join(root, file),
        `# ${file}\n[egress.github]\ndestinations = ${JSON.stringify(destinations)}\n` +
          `secret.ref = "${secret.ref}"\n`,
      );
    }
    const resolver: BoxProfileResolver = {
      resolve: async (_root, profilePath) => boxShowOf({ egress: profiles[profilePath] }),
    };

    const networks = await readBoxNetworks(specWith("second", "third"), root, resolver);

    expect(
      networks.map(({ failures }) => failures.map(({ code, place }) => [code, place])),
    ).toEqual([[], [["API_KEY_CREDENTIAL_SHARED", ".box/second/local/profile.toml:2:1"]], []]);
    expect(networks[1]!.failures[0]!.reason).toBe(
      "[egress.github] needs the API key credential 'github' for env://OTHER_TOKEN, and runtime " +
        "'agent' takes that credential for env://GITHUB_TOKEN. One credential holds one key. " +
        "Rename the entry in one of the two profiles.",
    );
  });

  test.each([
    ["git-hub", "git_hub", "AGENTCORE_CREDENTIAL_GIT_HUB"],
    ["github", "GitHub", "AGENTCORE_CREDENTIAL_GITHUB"],
  ])(
    "refuses an entry whose new credential derives the variable of another runtime's, %s and %s",
    async (first, second, variable) => {
      const root = await project([]);
      const entry = (name: string, variable: string, host: string) => ({
        [name]: { destinations: [host], secret: { ref: `env://${variable}` } },
      });
      const profiles: Record<string, ReturnType<typeof entry>> = {
        ".box/agent/local/profile.toml": entry(first, "A_TOKEN", "a.example.com"),
        ".box/second/local/profile.toml": entry(second, "B_TOKEN", "b.example.com"),
      };
      for (const [file, egress] of Object.entries(profiles)) {
        const [[name, { destinations, secret }]] = Object.entries(egress) as [
          [string, { destinations: string[]; secret: { ref: string } }],
        ];
        await mkdir(join(root, file, ".."), { recursive: true });
        await writeFile(
          join(root, file),
          `# ${file}\n[egress.${name}]\ndestinations = ${JSON.stringify(destinations)}\n` +
            `secret.ref = "${secret.ref}"\n`,
        );
      }
      const resolver: BoxProfileResolver = {
        resolve: async (_root, profilePath) => boxShowOf({ egress: profiles[profilePath] }),
      };

      const networks = await readBoxNetworks(specWith("second"), root, resolver);

      expect(
        networks.map(({ failures }) => failures.map(({ code, place }) => [code, place])),
      ).toEqual([[], [["CREDENTIAL_NAME_INVALID", ".box/second/local/profile.toml:2:1"]]]);
      expect(networks[1]!.failures[0]!.reason).toBe(
        `[egress.${second}] reads its key from env://B_TOKEN, which build keeps in an API key ` +
          `credential named after the entry, and credential '${second}' would derive the same ` +
          `variable, ${variable}, as credential '${first}', which build adds for runtime ` +
          "'agent'. Rename the entry in one of the two profiles.",
      );
      expect(boxNetworkFailureMessage(networks, "build")).toStartWith("Build stopped: 1 problem");
    },
  );

  test("does not refuse an entry against an entry of another runtime that uses an existing credential", async () => {
    const root = await project([]);
    // [egress.github] reads the variable of the existing credential 'mycred', so build adds no
    // credential 'github', and [egress.GitHub] can take AGENTCORE_CREDENTIAL_GITHUB.
    const profiles: Record<string, Record<string, unknown>> = {
      ".box/agent/local/profile.toml": {
        github: {
          destinations: ["a.example.com"],
          secret: { ref: `env://${credentialEnvVarName("mycred")}` },
        },
      },
      ".box/second/local/profile.toml": {
        GitHub: { destinations: ["b.example.com"], secret: { ref: "env://B_TOKEN" } },
      },
    };
    for (const [file, egress] of Object.entries(profiles)) {
      const [name] = Object.keys(egress);
      await mkdir(join(root, file, ".."), { recursive: true });
      await writeFile(join(root, file), `# ${file}\n[egress.${name}]\n`);
    }
    const resolver: BoxProfileResolver = {
      resolve: async (_root, profilePath) => boxShowOf({ egress: profiles[profilePath] }),
    };
    const spec = {
      ...specWith("second"),
      credentials: [{ authorizerType: "ApiKeyCredentialProvider", name: "mycred" }],
    } as unknown as ProjectSpec;

    const networks = await readBoxNetworks(spec, root, resolver);

    expect(networks.map(({ failures }) => failures)).toEqual([[], []]);
    expect(networks[0]!.hosts[0]!.outboundAuth).toMatchObject({ credentialName: "mycred" });
  });

  test("refuses a telemetry target whose key variable a target of another runtime reads", async () => {
    // The two names of each pair give one variable: AGENTCORE_CREDENTIAL_AGENT_TELEMETRY_NESTED_TELEMETRY_SINK.
    const runtimes = { agent: "nested_TELEMETRY_sink", agent_TELEMETRY_nested: "sink" };
    const root = await mkdtemp(join(tmpdir(), "box-network-source-"));
    directories.push(root);
    for (const [runtime, target] of Object.entries(runtimes)) {
      await mkdir(join(root, ".box", runtime, "local"), { recursive: true });
      await writeFile(
        join(root, ".box", runtime, "local", "profile.toml"),
        `[telemetry.${target}]\nkind = "langsmith"\nsecret.ref = "env://KEY_OF_${runtime}"\n`,
      );
    }
    const resolver: BoxProfileResolver = {
      resolve: async (_root, profilePath) => {
        const [runtime] = Object.entries(runtimes).filter(([name]) =>
          profilePath.startsWith(`.box/${name}/`),
        );
        const shown = boxShowOf({});
        const telemetry = {
          [runtime![1]]: { kind: "langsmith", secret: { ref: `env://KEY_OF_${runtime![0]}` } },
        };
        return { ...shown, boxToml: { ...shown.boxToml, telemetry } };
      },
    };
    const container = { ...SPEC.runtimes[0]!, build: "Container", entrypoint: "main.py" };
    const spec = {
      ...SPEC,
      runtimes: Object.keys(runtimes).map((name) => ({
        ...container,
        name,
        codeLocation: `app/${name}`,
      })),
      agentCoreGateways: Object.keys(runtimes).map((name) => boxGatewaySpec(name, "strands-box")),
    } as unknown as ProjectSpec;

    const networks = await readBoxNetworks(spec, root, resolver);

    expect(
      networks.map(({ failures }) => failures.map(({ code, place }) => [code, place])),
    ).toEqual([
      [],
      [["TELEMETRY_KEY_VARIABLE_SHARED", ".box/agent_TELEMETRY_nested/local/profile.toml"]],
    ]);
    expect(networks[1]!.failures[0]!.reason).toBe(
      "[telemetry.sink] reads its key at deploy from " +
        "AGENTCORE_CREDENTIAL_AGENT_TELEMETRY_NESTED_TELEMETRY_SINK, and " +
        "[telemetry.nested_TELEMETRY_sink] of runtime 'agent' reads its key from that variable " +
        "too. Change the name of one of the two targets.",
    );
  });

  test("refuses a telemetry target whose key variable the credential of another runtime reads", async () => {
    const root = await mkdtemp(join(tmpdir(), "box-network-source-"));
    directories.push(root);
    const egress = {
      agent_TELEMETRY_sink: { destinations: ["api.example.com"], secret: { ref: "env://TOKEN" } },
    };
    const telemetry = { sink: { kind: "langsmith", secret: { ref: "env://LANGSMITH_KEY" } } };
    for (const runtime of ["agent", "second"]) {
      await mkdir(join(root, ".box", runtime, "local"), { recursive: true });
      await writeFile(join(root, ".box", runtime, "local", "profile.toml"), "# profile\n");
    }
    const resolver: BoxProfileResolver = {
      resolve: async (_root, profilePath) => {
        if (profilePath.startsWith(".box/second/")) return boxShowOf({ egress });
        const shown = boxShowOf({});
        return { ...shown, boxToml: { ...shown.boxToml, telemetry } };
      },
    };
    const container = { ...SPEC.runtimes[0]!, build: "Container", entrypoint: "main.py" };
    const spec = {
      ...SPEC,
      runtimes: ["agent", "second"].map((name) => ({
        ...container,
        name,
        codeLocation: `app/${name}`,
      })),
      agentCoreGateways: [
        boxGatewaySpec("agent", "strands-box"),
        boxGatewaySpec("second", "strands-box"),
      ],
    } as unknown as ProjectSpec;

    const networks = await readBoxNetworks(spec, root, resolver);

    expect(networks.map(({ failures }) => failures.map(({ code }) => code))).toEqual([
      ["TELEMETRY_KEY_VARIABLE_SHARED"],
      [],
    ]);
    expect(networks[0]!.failures[0]!.reason).toBe(
      "[telemetry.sink] reads its key at deploy from AGENTCORE_CREDENTIAL_AGENT_TELEMETRY_SINK, " +
        "and the API key credential 'agent_TELEMETRY_sink' of runtime 'second' reads that " +
        "variable too. Change the name of the target.",
    );
  });

  test("takes the credential of another runtime for the credential's own variable", async () => {
    const root = await project([]);
    const profiles: Record<string, { variable: string; host: string }> = {
      ".box/agent/local/profile.toml": { variable: "GITHUB_TOKEN", host: "api.github.com" },
      ".box/second/local/profile.toml": {
        variable: "AGENTCORE_CREDENTIAL_GITHUB",
        host: "uploads.github.com",
      },
    };
    for (const [file, { variable, host }] of Object.entries(profiles)) {
      await mkdir(join(root, file, ".."), { recursive: true });
      await writeFile(
        join(root, file),
        `[egress.github]\ndestinations = ["${host}"]\nsecret.ref = "env://${variable}"\n`,
      );
    }
    const resolver: BoxProfileResolver = {
      resolve: async (_root, profilePath) => {
        const { variable, host } = profiles[profilePath]!;
        return boxShowOf({
          egress: { github: { destinations: [host], secret: { ref: `env://${variable}` } } },
        });
      },
    };

    const networks = await readBoxNetworks(specWith("second"), root, resolver);

    expect(networks.map(({ failures }) => failures)).toEqual([[], []]);
  });

  test("places a rule of a policy file at its line, and an entry at its line in the profile", async () => {
    const root = await project(["policy.dw"]);
    await writeFile(
      join(root, ...LOCAL, "profile.toml"),
      'policies = ["policy.dw"]\n\n[egress.wide]\ndestinations = ["*.wide.example.com"]\n' +
        'secret.ref = "env://KEY"\n',
    );
    const wild =
      '@id("wild") permit (principal, action == Box::Action::"http:request", resource) when { context.input.host like "*.example.com" };\n';
    await writeFile(join(root, ...LOCAL, "policy.dw"), `// every subdomain\n${wild}`);
    const box = new FakeBoxProfileResolver(
      boxShowOf({
        egress: { wide: { destinations: ["*.wide.example.com"], secret: { ref: "env://KEY" } } },
        policy: `// every subdomain\n${wild}`,
      }),
    );

    const [network] = await readBoxNetworks(SPEC, root, box);

    expect(
      network?.failures.map(({ code, ruleId, egressEntry, place }) => [
        code,
        ruleId ?? egressEntry,
        place,
      ]),
    ).toEqual([
      ["EGRESS_WILDCARD_DESTINATION", "wide", ".box/agent/local/profile.toml:3:1"],
      ["WILDCARD_HOST", "wild", ".box/agent/local/policy.dw:2:1"],
    ]);
  });

  test("runs no box for a project that is not a Box project", async () => {
    const box = new FakeBoxProfileResolver();
    const root = await project([]);

    expect(await readBoxNetworks({ ...SPEC, projectType: undefined }, root, box)).toEqual([]);
    expect(box.calls).toEqual([]);
  });

  test("stops for a box runtime with no box profile of its own, and names the profile to create", async () => {
    const box = new FakeBoxProfileResolver();
    const root = await project([]);

    const read = readBoxNetworks(specWith("second"), root, box);

    await expect(read).rejects.toBeInstanceOf(ProjectStateError);
    await expect(read).rejects.toThrow(
      'runtime "second" runs its agent in a box (it has box.version in agentcore.json), but ' +
        ".box/second/local/profile.toml does not exist. Create that box profile for the " +
        "runtime, or remove its box.version, then retry.",
    );
    expect(box.calls).toEqual([]);
  });

  test("stops with box's own error when box cannot resolve the profile", async () => {
    const refused = new InvalidEnvironmentError("box: error: a profile holds no `policy`");

    await expect(
      readBoxNetworks(SPEC, await project([]), new FakeBoxProfileResolver(refused)),
    ).rejects.toBe(refused);
  });

  test("refuses a policy file Box would refuse, each at `policies`, and says how to fix it", async () => {
    const root = await project([
      "missing.dw",
      "outside.dw",
      "linked.dw",
      "folder.dw",
      "box",
      "a b.dw",
    ]);
    const elsewhere = join(root, "elsewhere.dw");
    await writeFile(elsewhere, "// outside\n");
    await symlink(elsewhere, join(root, ...LOCAL, "outside.dw"));
    await link(join(root, ...LOCAL, "policy.dw"), join(root, ...LOCAL, "linked.dw"));
    await mkdir(join(root, ...LOCAL, "folder.dw"));

    const reasons = await failuresOf(root);
    expect(reasons.map(({ code, place }) => [code, place])).toEqual(
      Array(6).fill(["INVALID_POLICY_FILE", ".box/agent/local/profile.toml:1:1"]),
    );
    expect(reasons.map(({ reason }) => reason)).toEqual([
      "`policies` names missing.dw, but .box/agent/local/missing.dw does not exist. Create it, or " +
        "remove it from `policies`.",
      ".box/agent/local/outside.dw is a symbolic link to a file outside .box/agent/local/, which " +
        "Box does not read. Put the policy file itself in .box/agent/local/.",
      ".box/agent/local/linked.dw has 2 hard links, and Box reads only a policy file with one. " +
        "Replace it with a copy.",
      ".box/agent/local/folder.dw is a folder, not a policy file. Name a file in `policies`.",
      '.box/agent/local/box takes the name "box", which Box keeps for its own files on AgentCore ' +
        "Runtime. Rename the file.",
      '.box/agent/local/a b.dw has a character other than a letter, a digit, ".", "_", "-", or "/" ' +
        "in its path, and deploy cannot copy it to AgentCore Runtime. Rename the file.",
    ]);
  });

  test("reads a symlink that stays inside the agent's local box folder", async () => {
    const root = await project(["inner.dw"]);
    await symlink(join(root, ...LOCAL, "policy.dw"), join(root, ...LOCAL, "inner.dw"));

    expect(await failuresOf(root)).toEqual([]);
  });

  test("warns with what the resolver changed in box's state before Box resolved the profile", async () => {
    const root = await project([]);
    const note =
      'Box had bound the profile name "demo-agent" to a copy of dev. Removed its record.';
    const resolver = new FakeBoxProfileResolver({
      ...boxShowOf({ egress: API_ROUTE }),
      notes: [note],
    });

    const [network] = await readBoxNetworks(SPEC, root, resolver);

    expect(network?.warnings).toEqual([note]);
  });
});

describe("the telemetry of each box runtime", () => {
  test("comes from the runtime's own local box profile", async () => {
    const root = await project([]);
    await writeProfile(root, "second", []);
    await writeProfile(root, "quiet", []);
    const spec = {
      ...SPEC,
      runtimes: [
        ...SPEC.runtimes,
        { ...SPEC.runtimes[0]!, name: "second", codeLocation: "app/second" },
        { ...SPEC.runtimes[0]!, name: "quiet", codeLocation: "app/quiet" },
      ],
      agentCoreGateways: [
        boxGatewaySpec("agent", "strands-box"),
        boxGatewaySpec("second", "strands-box"),
        boxGatewaySpec("quiet", "strands-box"),
      ],
    } as unknown as ProjectSpec;
    const logs = (log_group: string) => ({
      kind: "cloudwatch_logs",
      region: "us-west-2",
      log_group,
      log_stream: "s",
      secret: { ref: "aws://default" },
    });
    const groups: Record<string, string> = {
      ".box/agent/local/profile.toml": "group-a",
      ".box/second/local/profile.toml": "group-b",
    };
    const calls: string[] = [];
    const resolver: BoxProfileResolver = {
      resolve: async (_root, profilePath) => {
        calls.push(profilePath);
        const shown = boxShowOf({ egress: API_ROUTE });
        const group = groups[profilePath];
        if (group === undefined) return shown;
        return { ...shown, boxToml: { ...shown.boxToml, telemetry: { logs: logs(group) } } };
      },
    };

    const networks = await readBoxNetworks(spec, root, resolver);

    const logsOf = (logGroup: string) => ({
      name: "logs",
      kind: "cloudwatch_logs" as const,
      region: "us-west-2",
      logGroup,
      logStream: "s",
    });
    expect(calls).toEqual([
      ".box/agent/local/profile.toml",
      ".box/second/local/profile.toml",
      ".box/quiet/local/profile.toml",
    ]);
    expect(networks.map(({ runtime, telemetry }) => [runtime, telemetry])).toEqual([
      ["agent", [logsOf("group-a")]],
      ["second", [logsOf("group-b")]],
      ["quiet", undefined],
    ]);
  });
});

describe("the default X-Ray target of a runtime with OTEL on", () => {
  const OTEL_SPEC = {
    ...SPEC,
    runtimes: [{ ...SPEC.runtimes[0]!, instrumentation: undefined }],
  } as unknown as ProjectSpec;
  const TRACES = {
    name: "agentcore_traces",
    kind: "cloudwatch_traces" as const,
    region: "us-west-2",
    include: ["deny", "permit", "trace"],
  };
  const X_RAY = {
    Sid: "BoxTelemetryToXRay",
    Effect: "Allow",
    Action: ["xray:PutSpans", "xray:PutTraceSegments"],
    Resource: "*",
  };
  const METRICS = {
    name: "agentcore_metrics",
    kind: "cloudwatch_metrics" as const,
    region: "us-west-2",
    include: ["metrics"],
  };
  const PUT_METRIC_DATA = {
    Sid: "BoxTelemetryToCloudWatchMetrics",
    Effect: "Allow",
    Action: ["cloudwatch:PutMetricData"],
    Resource: "*",
  };
  const METRICS_TARGET = {
    kind: "otlp",
    destination: "https://monitoring.${{ inputs.aws.region }}.amazonaws.com",
    accepts: ["metrics"],
    include: ["metrics"],
    secret: { ref: "aws://" },
  };

  /** The telemetry policy file that build writes for the model `network`. */
  const policyOf = (network: NonNullable<Awaited<ReturnType<typeof readBoxNetworks>>[number]>) =>
    telemetryPolicyWriter.edits([network], {
      spec: OTEL_SPEC,
      projectRoot: "/project",
      env: {},
      envLocal: {},
    }).files ?? [];

  test("gets the grants of the execution role for X-Ray and for CloudWatch metrics, and with OTEL off gets none", async () => {
    const root = await project([]);
    const box = new FakeBoxProfileResolver(boxShowOf({ egress: API_ROUTE }));

    const [on] = await readBoxNetworks(OTEL_SPEC, root, box);
    const [off] = await readBoxNetworks(SPEC, root, box);

    expect(on?.telemetry).toEqual([TRACES, METRICS]);
    const telemetry = on?.runtimeProfile?.telemetry as Record<string, unknown>;
    expect(telemetry.agentcore_traces).toEqual({
      kind: "cloudwatch_traces",
      region: "${{ inputs.aws.region }}",
      include: ["deny", "permit", "trace"],
      secret: { ref: "aws://" },
      ...(tracesToRuntimeLogGroup(BOX_RELEASE.version) && {
        log_group: "${{ inputs.runtime.traces_log_group }}",
        log_stream: "${{ inputs.runtime.traces_log_stream }}",
      }),
    });
    expect(telemetry.agentcore_metrics).toEqual(METRICS_TARGET);
    const [file] = policyOf(on!);
    expect(JSON.parse((file as { text: string }).text)).toEqual({
      Version: "2012-10-17",
      Statement: [X_RAY, PUT_METRIC_DATA],
    });
    expect(off?.telemetry).toBeUndefined();
    expect(off?.runtimeProfile?.telemetry).not.toHaveProperty("agentcore_metrics");
    expect(policyOf(off!)).toEqual([{ path: boxTelemetryPolicyFile("agent"), remove: true }]);
  });

  test("is not added, and gets no grant, when the envVars set DISABLE_ADOT_OBSERVABILITY to true", async () => {
    const root = await project([]);
    const box = new FakeBoxProfileResolver(boxShowOf({ egress: API_ROUTE }));
    const spec = {
      ...OTEL_SPEC,
      runtimes: [
        {
          ...OTEL_SPEC.runtimes[0]!,
          envVars: [{ name: "DISABLE_ADOT_OBSERVABILITY", value: "true" }],
        },
      ],
    } as unknown as ProjectSpec;

    const [network] = await readBoxNetworks(spec, root, box);

    expect(network?.runtimeProfile?.telemetry).toEqual({});
    expect(network?.telemetry).toBeUndefined();
    expect(policyOf(network!)).toEqual([{ path: boxTelemetryPolicyFile("agent"), remove: true }]);
  });

  test("is not added, and gets no second grant, when the profile has its own cloudwatch_traces target", async () => {
    const root = await project([]);
    const shown = boxShowOf({ egress: API_ROUTE });
    const own = { kind: "cloudwatch_traces", region: "eu-west-1", secret: { ref: "aws://" } };
    const box = new FakeBoxProfileResolver({
      ...shown,
      boxToml: { ...shown.boxToml, telemetry: { mine: own } },
    });

    const [network] = await readBoxNetworks(OTEL_SPEC, root, box);

    expect(network?.telemetry).toEqual([
      { name: "mine", kind: "cloudwatch_traces", region: "eu-west-1" },
      METRICS,
    ]);
    expect(network?.runtimeProfile?.telemetry).not.toHaveProperty("agentcore_traces");
    const [file] = policyOf(network!);
    expect(JSON.parse((file as { text: string }).text).Statement).toEqual([X_RAY, PUT_METRIC_DATA]);
  });

  test("adds no default metrics target, and no metrics grant, when the profile has its own target of the CloudWatch metrics endpoint with a key", async () => {
    const root = await project([]);
    const shown = boxShowOf({ egress: API_ROUTE });
    const own = {
      kind: "otlp",
      destination: "https://monitoring.eu-west-1.amazonaws.com",
      accepts: ["metrics"],
      secret: { ref: "env://CLOUDWATCH_METRICS_KEY" },
    };
    const box = new FakeBoxProfileResolver({
      ...shown,
      boxToml: { ...shown.boxToml, telemetry: { mine: own } },
    });
    const spec = {
      ...OTEL_SPEC,
      runtimes: [{ ...OTEL_SPEC.runtimes[0]!, build: "Container", entrypoint: "main.py" }],
    } as unknown as ProjectSpec;

    const [network] = await readBoxNetworks(spec, root, box);

    expect(network?.thirdPartyTelemetry?.map(({ name }) => name)).toEqual(["mine"]);
    expect(network?.runtimeProfile?.telemetry).not.toHaveProperty("agentcore_metrics");
    expect(network?.telemetry).toEqual([TRACES]);
    expect(network?.warnings.filter((warning) => warning.includes("metrics endpoint"))).toEqual([]);
    const [file] = telemetryPolicyWriter
      .edits([network!], { spec, projectRoot: "/project", env: {}, envLocal: {} })
      .files!.filter(({ path }) => path === boxTelemetryPolicyFile("agent"));
    expect(JSON.parse((file as { text: string }).text).Statement).not.toContainEqual(
      PUT_METRIC_DATA,
    );
  });

  test("keeps the default metrics target and its grant beside a target of the CloudWatch metrics endpoint with no key, and warns", async () => {
    const root = await project([]);
    const shown = boxShowOf({ egress: API_ROUTE });
    const own = {
      kind: "otlp",
      destination: "https://monitoring.eu-west-1.amazonaws.com",
      accepts: ["metrics"],
    };
    const box = new FakeBoxProfileResolver({
      ...shown,
      boxToml: { ...shown.boxToml, telemetry: { mine: own } },
    });

    const [network] = await readBoxNetworks(OTEL_SPEC, root, box);

    expect(network?.thirdPartyTelemetry?.map(({ name }) => name)).toEqual(["mine"]);
    expect(network?.runtimeProfile?.telemetry).toHaveProperty("agentcore_metrics", METRICS_TARGET);
    expect(network?.telemetry).toEqual([TRACES, METRICS]);
    expect(network?.warnings.filter((warning) => warning.includes("metrics endpoint"))).toEqual([
      ".box/agent/local/profile.toml: [telemetry.mine] sends to the CloudWatch metrics endpoint " +
        "with no secret. CloudWatch refuses a send with no signature and no key, so no metric of " +
        "this target gets there. Build adds [telemetry.agentcore_metrics] too, which box signs " +
        "with the execution role. To use your target, give it an env:// or secret:// key that " +
        "CloudWatch accepts as a bearer token, or remove the target.",
    ]);
    const [file] = policyOf(network!);
    expect(JSON.parse((file as { text: string }).text).Statement).toContainEqual(PUT_METRIC_DATA);
  });

  test("names the line of a target with no key to the CloudWatch metrics endpoint in its warning", async () => {
    const root = await project([]);
    await writeFile(
      join(root, ...LOCAL, "profile.toml"),
      'policies = []\n[egress.api]\ndestinations = ["api.example.com"]\n\n' +
        '[telemetry.mine]\nkind = "otlp"\ndestination = "https://monitoring.eu-west-1.amazonaws.com"\n' +
        'accepts = ["metrics"]\n',
    );
    const shown = boxShowOf({ egress: API_ROUTE });
    const own = {
      kind: "otlp",
      destination: "https://monitoring.eu-west-1.amazonaws.com",
      accepts: ["metrics"],
    };
    const box = new FakeBoxProfileResolver({
      ...shown,
      boxToml: { ...shown.boxToml, telemetry: { mine: own } },
    });

    const [network] = await readBoxNetworks(OTEL_SPEC, root, box);

    const [warning] = network?.warnings.filter((text) => text.includes("metrics endpoint")) ?? [];
    expect(warning).toStartWith(".box/agent/local/profile.toml:5:");
    expect(warning).toContain(
      "[telemetry.mine] sends to the CloudWatch metrics endpoint with no secret",
    );
  });

  test("adds the default metrics target beside a third-party target that sends spans", async () => {
    const root = await project([]);
    const shown = boxShowOf({ egress: API_ROUTE });
    const langfuse = {
      kind: "langfuse",
      destination: "https://cloud.langfuse.com",
      secret: { ref: "env://LANGFUSE_AUTH" },
    };
    const box = new FakeBoxProfileResolver({
      ...shown,
      boxToml: { ...shown.boxToml, telemetry: { langfuse } },
    });

    const [network] = await readBoxNetworks(OTEL_SPEC, root, box);

    expect(network?.runtimeProfile?.telemetry).toHaveProperty("agentcore_metrics", METRICS_TARGET);
    expect(network?.telemetry).toEqual([TRACES, METRICS]);
  });

  test("gives a PRIVATE_VPC runtime the default metrics target and its grant, as for a public runtime", async () => {
    const root = await project([]);
    const box = new FakeBoxProfileResolver(boxShowOf({ egress: API_ROUTE }));
    const spec = {
      ...OTEL_SPEC,
      runtimes: [{ ...OTEL_SPEC.runtimes[0]!, containment: "PRIVATE_VPC" }],
    } as unknown as ProjectSpec;

    const [network] = await readBoxNetworks(spec, root, box);

    expect(network?.runtimeProfile?.telemetry).toHaveProperty("agentcore_metrics", METRICS_TARGET);
    expect(network?.telemetry).toEqual([TRACES, METRICS]);
  });

  test("gives each runtime of two the grant of its own metrics target, and none with OTEL off", async () => {
    const root = await project([]);
    await writeProfile(root, "second", []);
    await writeFile(join(root, ".box", "second", "local", "policy.dw"), "// no rule\n");
    const box = new FakeBoxProfileResolver(boxShowOf({ egress: API_ROUTE }));
    const spec = {
      ...OTEL_SPEC,
      runtimes: [
        OTEL_SPEC.runtimes[0]!,
        {
          ...OTEL_SPEC.runtimes[0]!,
          name: "second",
          codeLocation: "app/second",
          instrumentation: { enableOtel: false },
        },
      ],
      agentCoreGateways: [
        boxGatewaySpec("agent", "strands-box"),
        boxGatewaySpec("second", "strands-box"),
      ],
    } as unknown as ProjectSpec;

    const networks = await readBoxNetworks(spec, root, box);
    const byName = new Map(networks.map((network) => [network.runtime, network]));
    const files = telemetryPolicyWriter.edits(networks, {
      spec,
      projectRoot: root,
      env: {},
      envLocal: {},
    }).files;

    expect(byName.get("agent")?.telemetry).toEqual([TRACES, METRICS]);
    expect(byName.get("second")?.telemetry).toBeUndefined();
    expect(byName.get("second")?.runtimeProfile?.telemetry).not.toHaveProperty("agentcore_metrics");
    const agentFile = files?.find(({ path }) => path === boxTelemetryPolicyFile("agent"));
    expect(JSON.parse((agentFile as { text: string }).text).Statement).toContainEqual(
      PUT_METRIC_DATA,
    );
    expect(files).toContainEqual({ path: boxTelemetryPolicyFile("second"), remove: true });
  });
});

describe("two routes of one profile to one host", () => {
  /** The Box network model of `agent` for the local profile `text`, which box resolves to `egress`. */
  async function networkOf(text: string, egress: Record<string, unknown>) {
    const root = await project([]);
    await writeFile(join(root, ...LOCAL, "profile.toml"), text);
    const [network] = await readBoxNetworks(
      SPEC,
      root,
      new FakeBoxProfileResolver(boxShowOf({ egress })),
    );
    return network!;
  }
  const open = { destinations: ["api.example.com"] };
  const keyed = { destinations: ["api.example.com"], secret: { ref: "env://A_TOKEN" } };

  test.each([
    [
      "two open routes",
      '[egress.alpha]\ndestinations = ["api.example.com"]\n' +
        '[egress.beta]\ndestinations = ["api.example.com"]\n',
      { alpha: open, beta: open },
      ".box/agent/local/profile.toml:3:1",
    ],
    [
      "a route with a secret and an open route",
      '[egress.alpha]\ndestinations = ["api.example.com"]\nsecret.ref = "env://A_TOKEN"\n' +
        '[egress.beta]\ndestinations = ["api.example.com"]\n',
      { alpha: keyed, beta: open },
      ".box/agent/local/profile.toml:4:1",
    ],
  ])(
    "stop build for %s to one host, with one problem that names both entries",
    async (_label, text, egress, place) => {
      const network = await networkOf(text, egress);

      expect(network.failures.map(({ code, reason, place }) => [code, reason, place])).toEqual([
        [
          "EGRESS_DESTINATION_OVERLAP",
          "[egress.beta] names api.example.com, and [egress.alpha] names it too, but one host has only " +
            "one entry. Keep api.example.com in only one of the two.",
          place,
        ],
      ]);
      expect(boxNetworkFailureMessage([network], "build")).toStartWith("Build stopped: 1 problem");
    },
  );

  test("gives an entry that names its host twice one target and one route", async () => {
    const twice = { destinations: ["api.example.com", "api.example.com:443"] };
    const network = await networkOf(
      '[egress.alpha]\ndestinations = ["api.example.com", "api.example.com:443"]\n' +
        'secret.ref = "env://A_TOKEN"\n',
      { alpha: { ...twice, secret: keyed.secret } },
    );

    expect(network.failures).toEqual([]);
    expect(network.hosts.map(({ authority, target }) => [authority, target])).toEqual([
      ["api.example.com", "egress-alpha"],
    ]);
    const routes = Object.entries(network.runtimeProfile!.egress as Record<string, any>).filter(
      ([, route]) => (route.destinations as string[]).some((host) => host === "api.example.com"),
    );
    expect(routes.map(([name, route]) => [name, route.destinations])).toEqual([
      ["alpha", ["api.example.com"]],
    ]);
  });
});

describe("the record of the targets build writes", () => {
  const mine = {
    name: "egress-mine",
    targetType: "passthrough",
    passthrough: { endpoint: "https://mine.example.com", protocolType: "CUSTOM" },
  };
  const withTarget = {
    ...SPEC,
    agentCoreGateways: [{ ...boxGatewaySpec("agent", "strands-box"), targets: [mine] }],
  } as unknown as ProjectSpec;
  const managed = async (root: string) => [
    ...(await readBoxNetworks(withTarget, root, new FakeBoxProfileResolver()))[0]!.managedTargets,
  ];

  test("makes only the targets it names build's", async () => {
    const root = await project([]);
    await mkdir(join(root, "agentcore"));
    await writeFile(
      join(root, "agentcore", "box-gateway-targets.json"),
      '{"agent-box-egress": []}',
    );
    expect(await managed(root)).not.toContain("egress-mine");
  });

  test("makes each egress- target of the shape build writes build's, for a gateway it does not name", async () => {
    const root = await project([]);
    expect(await managed(root)).toContain("egress-mine");
    await mkdir(join(root, "agentcore"));
    await writeFile(
      join(root, "agentcore", "box-gateway-targets.json"),
      '{"other-box-egress": []}',
    );
    expect(await managed(root)).toContain("egress-mine");
  });

  test("stops on a record that is not the one build writes, and names the file", async () => {
    const root = await project([]);
    await mkdir(join(root, "agentcore"));
    await writeFile(
      join(root, "agentcore", "box-gateway-targets.json"),
      '{"agent-box-egress": "x"}',
    );
    await expect(readBoxNetworks(withTarget, root, new FakeBoxProfileResolver())).rejects.toThrow(
      "agentcore/box-gateway-targets.json is not the record of the gateway targets that build " +
        "writes: a JSON object with a list of target names for each Box gateway. Remove the " +
        "file, and build writes it again.",
    );
  });
});

describe("the IAM policy files of the Box gateway", () => {
  test("counts the actions of each listed file, and warns for one it cannot count", async () => {
    const root = await project([]);
    await mkdir(join(root, "agentcore"));
    await writeFile(join(root, "agentcore", "broken.json"), "{ not json");
    await writeFile(join(root, "agentcore", "list.json"), "[]");
    await writeFile(
      join(root, "agentcore", "grants.json"),
      JSON.stringify({ Statement: [{ Effect: "Allow", Action: ["bedrock:InvokeModel"] }] }),
    );
    const listed = ["missing", "broken", "list", "grants"].map((name) => `agentcore/${name}.json`);
    const spec = {
      ...SPEC,
      agentCoreGateways: [
        { ...boxGatewaySpec("agent", "strands-box"), additionalPolicies: listed },
      ],
    } as unknown as ProjectSpec;

    const [network] = await readBoxNetworks(spec, root, new FakeBoxProfileResolver());

    expect(network?.grantedActions).toEqual(["bedrock:InvokeModel"]);
    const listing = "in additionalPolicies of the gateway 'agent-box-egress'";
    const check = "so build cannot check the permissions it grants.";
    expect(network?.warnings).toEqual([
      `agentcore/missing.json, ${listing}, does not exist, ${check} Create it, or remove it ` +
        "from additionalPolicies.",
      expect.stringMatching(
        /^agentcore\/broken\.json, in additionalPolicies of the gateway 'agent-box-egress', is not valid JSON \(.+\), so build cannot check the permissions it grants\. Correct the JSON\.$/,
      ),
      `agentcore/list.json, ${listing}, is not a JSON object, ${check} Make it an IAM policy ` +
        "document.",
    ]);
  });

  test("counts the actions of an Allow statement in each form IAM takes, and of no other", async () => {
    const root = await project([]);
    await mkdir(join(root, "agentcore"));
    const files: Record<string, unknown> = {
      one: { Statement: { Effect: "Allow", Action: "lambda:InvokeFunctionUrl" } },
      mixed: { Statement: [{ Effect: "Deny", Action: "s3:*" }, null, "text", { Effect: "Allow" }] },
      none: { Version: "2012-10-17" },
    };
    for (const [name, document] of Object.entries(files)) {
      await writeFile(join(root, "agentcore", `${name}.json`), JSON.stringify(document));
    }
    const spec = {
      ...SPEC,
      agentCoreGateways: [
        {
          ...boxGatewaySpec("agent", "strands-box"),
          additionalPolicies: Object.keys(files).map((name) => `agentcore/${name}.json`),
        },
      ],
    } as unknown as ProjectSpec;

    const [network] = await readBoxNetworks(spec, root, new FakeBoxProfileResolver());

    expect(network?.grantedActions).toEqual(["lambda:InvokeFunctionUrl"]);
    expect(network?.warnings).toEqual([]);
  });

  test("gives no warning for the Bedrock policy file that build writes before it writes it", async () => {
    const root = await project([]);
    const spec = {
      ...SPEC,
      agentCoreGateways: [
        {
          ...boxGatewaySpec("agent", "strands-box"),
          additionalPolicies: ["agentcore/box-bedrock-policy.json"],
        },
      ],
    } as unknown as ProjectSpec;

    const [network] = await readBoxNetworks(spec, root, new FakeBoxProfileResolver());

    expect(network?.grantedActions).toEqual([]);
    expect(network?.warnings).toEqual([]);
  });

  test("does not count the actions of the policy files that build writes", async () => {
    const root = await project([]);
    await mkdir(join(root, "agentcore"));
    const grant = (action: string) =>
      JSON.stringify({ Statement: [{ Effect: "Allow", Action: [action] }] });
    await writeFile(join(root, "agentcore", "box-bedrock-policy.json"), "{ not json");
    await writeFile(join(root, "agentcore", "grants.json"), grant("lambda:InvokeFunctionUrl"));
    const listed = ["box-bedrock-policy", "grants"].map((name) => `agentcore/${name}.json`);
    const spec = {
      ...SPEC,
      agentCoreGateways: [
        { ...boxGatewaySpec("agent", "strands-box"), additionalPolicies: listed },
      ],
    } as unknown as ProjectSpec;

    const [network] = await readBoxNetworks(spec, root, new FakeBoxProfileResolver());

    expect(network?.grantedActions).toEqual(["lambda:InvokeFunctionUrl"]);
    expect(network?.warnings).toEqual([]);
  });
});

describe("boxNetworkFailureMessage", () => {
  test("lists a problem of the one box runtime with no runtime, and says nothing changed", async () => {
    // Each boxed agent reads its own .box/<name>/local profile, so a failure names that path.
    const root = await project(["missing.dw"]);

    const networks = await readBoxNetworks(SPEC, root, new FakeBoxProfileResolver());

    expect(boxNetworkFailureMessage(networks, "deploy")).toBe(
      "Deploy stopped: 1 problem in the Box profile. Deploy wrote nothing from the Box profile.\n" +
        ".box/agent/local/profile.toml:1:1  `policies` names missing.dw, but " +
        ".box/agent/local/missing.dw does not exist. Create it, or remove it from `policies`.",
    );
  });

  test("names the runtime of a problem that only some box runtimes have", async () => {
    const root = await project(["missing.dw"]);
    await writeProfile(root, "second", ["missing.dw"]);
    const spec = {
      ...SPEC,
      runtimes: [...SPEC.runtimes, { ...SPEC.runtimes[0]!, name: "second" }],
      agentCoreGateways: [
        boxGatewaySpec("agent", "strands-box"),
        {
          ...boxGatewaySpec("second", "strands-box"),
          targets: [
            {
              name: "api",
              targetType: "passthrough",
              passthrough: { endpoint: "https://api.example.com/v1", protocolType: "CUSTOM" },
            },
          ],
        },
      ],
    } as unknown as ProjectSpec;

    const networks = await readBoxNetworks(
      spec,
      root,
      new FakeBoxProfileResolver(boxShowOf({ egress: API_ROUTE })),
    );

    expect(boxNetworkFailureMessage(networks, "build")).toBe(
      "Build stopped: 3 problems in the Box profile and agentcore.json. Build wrote nothing from the Box profile.\n" +
        "In runtime agent:\n" +
        "  .box/agent/local/profile.toml:1:1  `policies` names missing.dw, but " +
        ".box/agent/local/missing.dw does not exist. Create it, or remove it from `policies`.\n" +
        "In runtime second:\n" +
        "  .box/second/local/profile.toml:1:1  `policies` names missing.dw, but " +
        ".box/second/local/missing.dw does not exist. Create it, or remove it from `policies`.\n" +
        "  agentcore/agentcore.json  The gateway target 'api' for api.example.com has the path " +
        "/v1 in its endpoint, and the agent's requests do not include it. Remove /v1 from the " +
        "endpoint, or remove the target.",
    );
  });
});

describe("the policy files that a copy of a local box profile takes", () => {
  /** A project whose profile names `policies`, with each file in .box/agent/local. */
  async function withFiles(policies: string[]): Promise<string> {
    const root = await project(policies);
    for (const file of policies) {
      const path = join(root, ...LOCAL, ...file.split("/"));
      await mkdir(join(path, ".."), { recursive: true });
      await writeFile(path, "// rules\n");
    }
    return root;
  }

  test("dev takes a name that only AgentCore Runtime refuses, and the image copy refuses it", async () => {
    const root = await withFiles(["my rules.dw", "box/x.dw", "resources.dw"]);

    expect(boxDevPolicyFileCopies(root, "agent").map(({ relative }) => relative)).toEqual([
      "my rules.dw",
      "box/x.dw",
      "resources.dw",
    ]);
    expect(() => boxPolicyFileCopies(root, "agent")).toThrow(
      ".box/agent/local/my rules.dw has a character other than a letter",
    );
  });

  test("dev still refuses a policy file that Box itself refuses", async () => {
    const root = await project(["missing.dw"]);

    expect(() => boxDevPolicyFileCopies(root, "agent")).toThrow(ProjectStateError);
    expect(() => boxDevPolicyFileCopies(root, "agent")).toThrow(
      "`policies` names missing.dw, but .box/agent/local/missing.dw does not exist.",
    );
  });

  test("dev refuses the profile's own file as a policy file, because its copy takes that name", async () => {
    const root = await project(["profile.toml"]);

    expect(() => boxDevPolicyFileCopies(root, "agent")).toThrow(
      ".box/agent/local/profile.toml is the profile's own file, and Box reads a policy file in " +
        "`policies`, not a profile. Name the policy file in `policies`.",
    );
  });
});

describe("build's copy of the local profile for another region", () => {
  /** A local profile with @box/bedrock in us-west-2, as `agentcore create` writes it. */
  const BEDROCK_PROFILE = [
    "# Runs the agent of the project 'demo' in a box.",
    'packs = ["@box/bedrock"]',
    "policies = []",
    "",
    "[profile]",
    'name = "demo-agent"',
    "",
    "[options]",
    "# The region of the model under agentcore dev.",
    'bedrock.region = "us-west-2"',
    "",
    "[egress.api]",
    'destinations = ["api.example.com"]',
    "",
  ].join("\n");

  /** Resolves each profile to {@link API_ROUTE}, or throws `fail` of its path, and keeps its text. */
  class ReadingResolver implements BoxProfileResolver {
    public readonly texts: string[] = [];
    constructor(private readonly fail?: (path: string) => Error) {}
    public resolve(projectRoot: string, profilePath: string): Promise<ResolvedBoxProfile> {
      const path = isAbsolute(profilePath) ? profilePath : join(projectRoot, profilePath);
      this.texts.push(readFileSync(path, "utf8"));
      return this.fail === undefined
        ? Promise.resolve(boxShowOf({ egress: API_ROUTE }))
        : Promise.reject(this.fail(path));
    }
  }

  async function bedrockProject(): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), "box-network-source-"));
    directories.push(root);
    await mkdir(join(root, ...LOCAL), { recursive: true });
    await writeFile(join(root, ...LOCAL, "profile.toml"), BEDROCK_PROFILE);
    return root;
  }

  test("names the copy <name>-build, so a box run of the local profile does not stop build, and changes only the name and the region", async () => {
    const root = await bedrockProject();
    const box = new ReadingResolver();

    await readBoxNetworks(SPEC, root, box, "eu-central-1");

    const lines = BEDROCK_PROFILE.split("\n");
    const changed = { 5: 'name = "demo-agent-build"', 9: 'bedrock.region = "eu-central-1"' };
    expect(box.texts).toEqual([
      lines.map((line, index) => changed[index as keyof typeof changed] ?? line).join("\n"),
    ]);
  });

  test("resolves the local profile itself, with its own name, for the profile's region", async () => {
    const root = await bedrockProject();
    const box = new ReadingResolver();

    await readBoxNetworks(SPEC, root, box, "us-west-2");

    expect(box.texts).toEqual([BEDROCK_PROFILE]);
  });

  test("names the local profile, its folder, and its own name in box's error, also where box wrapped them", async () => {
    const root = await bedrockProject();
    const box = new ReadingResolver((path) => {
      const folder = path.slice(0, -"/profile.toml".length);
      const lines = boxErrorLines(
        `${path}:6: the profile name "demo-agent-build" in ${folder} is wrong`,
      );
      return new InvalidEnvironmentError(
        [`Box refused the profile ${path}:`, ...lines.map((line) => `  ${line}`)].join("\n"),
      );
    });

    const error = await readBoxNetworks(SPEC, root, box, "eu-central-1").catch((e: unknown) => e);

    expect(error).toBeInstanceOf(InvalidEnvironmentError);
    const message = (error as Error).message.replace(/\n\s*/g, " ");
    expect(message).toStartWith("Box refused the profile .box/agent/local/profile.toml:");
    expect(message).toContain(
      `.box/agent/local/profile.toml:6: the profile name "demo-agent" in ${join(root, ...LOCAL)} is wrong`,
    );
    expect(message).not.toContain("agentcore-box-profile-");
    expect(message).not.toContain("demo-agent-build");
  });
});

describe("buildCopyProfile", () => {
  test("ends the name in -build, within box's 64 characters", () => {
    const long = `P-${"a".repeat(62)}`;

    expect(buildCopyProfile('[profile]\nname = "demo-agent"\n')).toEqual({
      text: '[profile]\nname = "demo-agent-build"\n',
      name: { own: "demo-agent", copy: "demo-agent-build" },
    });
    expect(buildCopyProfile(`[profile]\nname = '${long}'\n`).name?.copy).toBe(
      `${long.slice(0, 58)}-build`,
    );
  });

  test("leaves a profile with no name, or one it cannot read, as it is", () => {
    for (const text of ["packs = []\n", "[profile]\nmode = 1\n", "not = = toml\n"]) {
      expect(buildCopyProfile(text)).toEqual({ text });
    }
  });

  test("writes the profile from its table when the name is not on its own line", () => {
    const copy = buildCopyProfile('profile = { name = "demo-agent" }\n');

    expect(copy.name).toEqual({ own: "demo-agent", copy: "demo-agent-build" });
    expect(copy.text).toContain('name = "demo-agent-build"');
  });
});

describe("replaceWrapped", () => {
  test("replaces a text that box wrapped at a space or inside a word", () => {
    const [first, ...rest] = boxErrorLines(`x ${"/tmp/" + "a".repeat(90)} and the name "a b"`);
    const wrapped = [first, ...rest].join("\n");

    expect(
      replaceWrapped(
        replaceWrapped(wrapped, `/tmp/${"a".repeat(90)}`, "P"),
        '"a b"',
        '"n"',
      ).replace(/\n\s*/g, " "),
    ).toBe('box: error: x P and the name "n"');
  });
});
