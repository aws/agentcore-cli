import { describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentCoreGatewaySchema, type AgentCoreGatewayTarget } from "../../projectSchemas/gateway";
import { boxGatewaySpec, type ProjectSpec } from "../../projectSchemas/project";
import type { BoxNetwork, BoxNetworkHost } from "./boxNetwork";
import { BOX_BEDROCK_POLICY_FILE } from "./boxMemory";
import {
  BOX_NETWORK_WRITERS,
  boxKeyReads,
  boxNetworkEdits,
  credentialsWriter,
  defaultTargetsWriter,
  gatewayTargetsWriter,
  placeSecretsManagerEndpoint,
  runtimeProfileWriter,
  telemetryPolicyWriter,
  type BoxNetworkWriteContext,
  type BoxNetworkWriter,
  writeBoxNetworkFiles,
} from "./boxNetworkWriters";
import { BOX_GATEWAY_TARGETS_FILE } from "./boxNetwork";
import { ENV_LOCAL_RELATIVE_PATH } from "./envLocal";
import { AGENTCORE_CODEZIP_PACK_PATH, AGENTCORE_PACK_PATH } from "./templates/boxProfile";
import { serializeRuntimeProfile } from "./runtimeProfile/serialize";

/** The targets build owns in a gateway that agentcore/box-gateway-targets.json does not name. */
class EgressTargets extends Set<string> {
  override has(name: string): boolean {
    return name.startsWith("egress-");
  }
}

/** A hand-built model of runtime `agent`, which each test changes as it needs. */
/**
 * A network of the runtime `agent`. Its Runtime profile routes each host with a target through the
 * gateway, as the gateway rule writes it, unless `overrides` gives another profile.
 */
function network(overrides: Partial<BoxNetwork> = {}): BoxNetwork {
  const routes = (overrides.hosts ?? []).flatMap((each) =>
    each.target === undefined
      ? []
      : [
          [
            each.target,
            {
              destinations: [each.authority],
              backends: [{ url: `\${{ inputs.gateway.url }}/${each.target}` }],
            },
          ],
        ],
  );
  return {
    runtime: "agent",
    gateway: "agent-box-egress",
    region: "us-west-2",
    hosts: [],
    envRoutes: [],
    managedTargets: new EgressTargets(),
    policyFiles: [],
    runtimeProfile: {
      packs: ["@box/base", "@box/agentcore"],
      profile: { name: "demo" },
      ...(routes.length > 0 && { egress: Object.fromEntries(routes) }),
    },
    runtimeProfileHeader: ["Derived from .box/agent/local/profile.toml."],
    grantedActions: [],
    warnings: [],
    failures: [],
    ...overrides,
  };
}

function host(
  authority: string,
  target: string,
  rest: Partial<BoxNetworkHost> = {},
): BoxNetworkHost {
  return {
    host: authority,
    authority,
    sources: [],
    outboundAuth: { kind: "none" },
    reachable: true,
    target,
    allowed: 1,
    samples: 1,
    forbiddenBy: [],
    enforcedByBox: [],
    ...rest,
  };
}

/** The target a user keeps on the Box gateway, which build does not manage. */
const MINE: AgentCoreGatewayTarget = {
  name: "mine",
  targetType: "passthrough",
  passthrough: { endpoint: "https://mine.example.com", protocolType: "CUSTOM" },
};

function spec(targets: AgentCoreGatewayTarget[] = [MINE]) {
  return {
    name: "demo",
    projectType: "box",
    runtimes: [
      {
        name: "agent",
        build: "CodeZip",
        entrypoint: "start.py",
        codeLocation: "app/agent",
        box: { version: "1.0.0" },
      },
    ],
    memories: [],
    credentials: [],
    agentCoreGateways: [{ ...boxGatewaySpec("agent", "strands-box"), targets }],
  } as unknown as ProjectSpec;
}

const passthrough = (name: string, endpoint: string): AgentCoreGatewayTarget => ({
  name,
  targetType: "passthrough",
  passthrough: { endpoint, protocolType: "CUSTOM" },
});

/** What each writer reads besides the models, for `project`. */
const contextFor = (project = spec()) => ({
  spec: project,
  projectRoot: "/nonexistent/project",
  env: { GITHUB_TOKEN: "ghp_1" },
  envLocal: {},
});

const run = (writers: readonly BoxNetworkWriter[], networks: BoxNetwork[], project = spec()) =>
  boxNetworkEdits(writers, networks, contextFor(project));

const GITHUB_AUTH = {
  kind: "apiKey",
  credentialName: "github",
  variable: "GITHUB_TOKEN",
  header: "Authorization",
  prefix: "Bearer",
} as const;

const targetNames = (project: ProjectSpec) =>
  project.agentCoreGateways[0]!.targets.map(({ name }) => name);

describe("boxNetworkEdits", () => {
  test("refuses two writers that declare one output, naming both", () => {
    expect(() =>
      run([gatewayTargetsWriter, { ...gatewayTargetsWriter, name: "copy" }], [network()]),
    ).toThrow(
      `Box network writers 'gateway targets' and 'copy' both write {"kind":"gatewayTargets","gateway":"agent-box-egress"}`,
    );
  });

  test("changes one copy of the spec, and leaves the spec it was given", () => {
    const project = spec();
    const edits = run(
      BOX_NETWORK_WRITERS,
      [network({ hosts: [host("api.example.com", "egress-api")] })],
      project,
    );

    expect(edits.specChanged).toBe(true);
    expect(targetNames(edits.spec)).toEqual(["mine", "egress-api", "bedrock"]);
    expect(targetNames(project)).toEqual(["mine"]);
  });

  test("changes nothing when the spec holds what the model gives", () => {
    const models = [network({ hosts: [host("api.example.com", "egress-api")] })];
    const first = run(BOX_NETWORK_WRITERS, models);

    const again = run(BOX_NETWORK_WRITERS, models, first.spec);

    expect(again.specChanged).toBe(false);
    expect(again.messages).toEqual([]);
  });
});

describe("boxNetworkEdits", () => {
  test("gives a writer's warnings and late files agentcore.json as every writer changed it", () => {
    const seen: string[] = [];
    const reader: BoxNetworkWriter = {
      name: "reader",
      writes: () => [{ kind: "file", path: "seen.txt" }],
      edits: () => ({
        warningsAfter: (spec) => [`warning: ${spec.name}`],
        filesAfter: (spec) => {
          seen.push(spec.name);
          return [{ path: "seen.txt", text: spec.name }];
        },
      }),
    };
    const renamer: BoxNetworkWriter = {
      name: "renamer",
      writes: () => [{ kind: "defaultTargets" }],
      edits: () => ({
        spec: [
          (spec) => {
            spec.name = "renamed";
            return [];
          },
        ],
      }),
    };

    const edits = boxNetworkEdits([reader, renamer], [], contextFor());

    expect(seen).toEqual(["renamed"]);
    expect(edits.files).toEqual([{ path: "seen.txt", text: "renamed" }]);
    expect(edits.warnings).toEqual(["warning: renamed"]);
  });
});

describe("gatewayTargetsWriter", () => {
  test("keeps a user's egress- target that the record does not name, and records the targets it writes", () => {
    const project = spec([
      passthrough("egress-mine", "https://mine.example.com"),
      passthrough("egress-gone", "https://gone.example.com"),
    ]);
    const models = [
      network({
        hosts: [
          host("httpbin.org", "egress-httpbin-org"),
          host("api.github.com", "egress-github", { outboundAuth: GITHUB_AUTH }),
        ],
        managedTargets: new Set(["egress-gone", "egress-httpbin-org", "egress-github"]),
      }),
    ];

    const edits = run([gatewayTargetsWriter], models, project);

    expect(targetNames(edits.spec)).toEqual(["egress-mine", "egress-httpbin-org"]);
    expect(edits.messages).toContain(
      "removing gateway target 'egress-gone' from 'agent-box-egress': the Box profile no longer " +
        "allows gone.example.com",
    );
    // No credential holds the GitHub key, so build writes no egress-github and records none.
    expect(edits.files).toEqual([
      {
        path: BOX_GATEWAY_TARGETS_FILE,
        text: `${JSON.stringify({ "agent-box-egress": ["egress-httpbin-org"] }, undefined, 2)}\n`,
      },
    ]);
  });

  test("keeps the record entry of a Box gateway that no model of this build has, and drops one whose gateway is gone", () => {
    const root = mkdtempSync(join(tmpdir(), "box-record-"));
    try {
      mkdirSync(join(root, "agentcore"));
      writeFileSync(
        join(root, BOX_GATEWAY_TARGETS_FILE),
        JSON.stringify({
          "agent-box-egress": ["egress-old"],
          "search-box-egress": ["egress-search"],
          "gone-box-egress": ["egress-gone"],
        }),
      );
      const project = spec([passthrough("egress-old", "https://old.example.com")]);
      project.agentCoreGateways.push(
        AgentCoreGatewaySchema.parse(boxGatewaySpec("search", "strands-box")),
      );
      const models = [network({ hosts: [host("api.example.com", "egress-api")] })];

      const edits = boxNetworkEdits([gatewayTargetsWriter], models, {
        ...contextFor(project),
        projectRoot: root,
      });

      const record = edits.files.find(({ path }) => path === BOX_GATEWAY_TARGETS_FILE);
      expect(JSON.parse((record as { text: string }).text)).toEqual({
        "agent-box-egress": ["egress-api"],
        "search-box-egress": ["egress-search"],
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("records no file for a project with no box runtime", () => {
    expect(run([gatewayTargetsWriter], []).files).toEqual([]);
  });

  test("writes no target for a host that the Runtime profile sends directly, and removes a managed one it holds", () => {
    const MEMORY_HOST = "bedrock-agentcore.us-west-2.amazonaws.com";
    // The additions rule sends a route to the AgentCore host directly when the runtime has its
    // default Memory, so the route has no backend to the host's target.
    const direct = (targets: AgentCoreGatewayTarget[]) =>
      run(
        [gatewayTargetsWriter],
        [
          network({
            hosts: [host(MEMORY_HOST, "egress-tools"), host("httpbin.org", "egress-httpbin-org")],
            runtimeProfile: {
              egress: {
                tools: { destinations: [MEMORY_HOST], secret: { ref: "aws://" } },
                "egress-httpbin-org": {
                  destinations: ["httpbin.org"],
                  backends: [{ url: "${{ inputs.gateway.url }}/egress-httpbin-org" }],
                },
              },
            },
          }),
        ],
        spec(targets),
      );

    const first = direct([MINE]);
    expect(targetNames(first.spec)).toEqual(["mine", "egress-httpbin-org"]);
    expect(first.messages).toEqual([
      "adding gateway target 'egress-httpbin-org' to 'agent-box-egress' for httpbin.org",
    ]);

    const held = direct([MINE, passthrough("egress-tools", `https://${MEMORY_HOST}`)]);
    expect(targetNames(held.spec)).toEqual(["mine", "egress-httpbin-org"]);
    expect(held.messages).toContain(
      "removing gateway target 'egress-tools' from 'agent-box-egress': on AgentCore Runtime the " +
        `box sends the calls to ${MEMORY_HOST} directly, not through the gateway`,
    );
  });

  test("adds a host's target, rewrites a managed one, removes a stale one, and keeps the user's", () => {
    const project = spec([
      passthrough("ours", "https://ours.example.com"),
      passthrough("egress-github", "https://api.github.com"),
      passthrough("egress-old", "https://old.example.com"),
      MINE,
    ]);
    project.credentials.push({ authorizerType: "ApiKeyCredentialProvider", name: "github" });
    const models = [
      network({
        hosts: [
          host("api.github.com", "egress-github", { outboundAuth: GITHUB_AUTH }),
          host("httpbin.org", "egress-httpbin-org"),
          host("unreached.example.com", "egress-unreached", {
            reachable: false,
            target: undefined,
          }),
        ],
      }),
    ];

    const edits = run([gatewayTargetsWriter], models, project);

    expect(targetNames(edits.spec)).toEqual([
      "ours",
      "egress-github",
      "mine",
      "egress-httpbin-org",
    ]);
    expect(edits.spec.agentCoreGateways[0]!.targets[1]!.outboundAuth).toEqual({
      type: "API_KEY",
      credentialName: "github",
      location: "HEADER",
      parameterName: "Authorization",
      prefix: "Bearer",
    });
    expect(edits.messages).toEqual([
      "updating gateway target 'egress-github' of 'agent-box-egress' for api.github.com",
      "removing gateway target 'egress-old' from 'agent-box-egress': the Box profile no longer allows old.example.com",
      "adding gateway target 'egress-httpbin-org' to 'agent-box-egress' for httpbin.org",
    ]);
  });

  test("rewrites a renamed host's managed target in place, with one message", () => {
    const project = spec([passthrough("egress-github", "https://old.example.com")]);

    const edits = run(
      [gatewayTargetsWriter],
      [network({ hosts: [host("api.github.com", "egress-github")] })],
      project,
    );

    expect(edits.messages).toEqual([
      "updating gateway target 'egress-github' of 'agent-box-egress' for api.github.com",
    ]);
    expect(edits.spec.agentCoreGateways[0]!.targets).toEqual([
      passthrough("egress-github", "https://api.github.com"),
    ]);
  });

  test("writes no target that sends an API key whose credential agentcore.json lacks, and says so", () => {
    const project = spec([MINE, passthrough("egress-github", "https://api.github.com")]);
    const models = [
      network({ hosts: [host("api.github.com", "egress-github", { outboundAuth: GITHUB_AUTH })] }),
    ];

    const edits = run([gatewayTargetsWriter], models, project);

    expect(targetNames(edits.spec)).toEqual(["mine"]);
    expect(edits.messages).toEqual([
      "removing gateway target 'egress-github' of 'agent-box-egress' for api.github.com: it " +
        "sends the key of env://GITHUB_TOKEN, and agentcore.json has no API key credential " +
        "'github' to hold it",
    ]);
    // A target that was never written changes nothing; unsentTargetWarnings says why it is not.
    const fresh = run([gatewayTargetsWriter], models);
    expect(fresh.specChanged).toBe(false);
    expect(fresh.messages).toEqual([]);
  });

  test("writes to the gateway bound to the runtime, whatever its name", () => {
    const project = spec();
    project.agentCoreGateways[0]!.name = "renamed";

    const edits = run(
      [gatewayTargetsWriter],
      [network({ hosts: [host("a.example.com", "egress-a")] })],
      project,
    );

    expect(edits.messages).toEqual([
      "adding gateway target 'egress-a' to 'renamed' for a.example.com",
    ]);
  });
});

describe("gatewayTargetsWriter for the gateways of the project", () => {
  const TOOLS = {
    name: "tools",
    target: "egress-gateway-tools",
    variablePrefix: "AGENTCORE_GATEWAY_TOOLS",
    auth: "iam",
  } as const;
  const OPEN = {
    name: "open",
    target: "egress-gateway-open",
    variablePrefix: "AGENTCORE_GATEWAY_OPEN",
    auth: "none",
  } as const;
  const toolsTarget: AgentCoreGatewayTarget = {
    name: "egress-gateway-tools",
    targetType: "passthrough",
    passthrough: { gateway: "tools", protocolType: "CUSTOM" },
    outboundAuth: { type: "GATEWAY_IAM_ROLE", service: "bedrock-agentcore" },
  };

  test("adds a target that names each gateway, signed with the role only for an AWS_IAM gateway", () => {
    const edits = run([gatewayTargetsWriter], [network({ projectGateways: [TOOLS, OPEN] })]);

    expect(edits.spec.agentCoreGateways[0]!.targets).toEqual([
      MINE,
      toolsTarget,
      {
        name: "egress-gateway-open",
        targetType: "passthrough",
        passthrough: { gateway: "open", protocolType: "CUSTOM" },
      },
    ]);
    expect(edits.messages).toEqual([
      "adding gateway target 'egress-gateway-tools' to 'agent-box-egress', for the boxed agent's calls to the gateway 'tools'",
      "adding gateway target 'egress-gateway-open' to 'agent-box-egress', for the boxed agent's calls to the gateway 'open'",
    ]);
  });

  test("removes a region that an earlier build wrote, as the L3 signs in the region of the stack, and changes nothing the next time", () => {
    const stale = {
      ...toolsTarget,
      outboundAuth: { ...toolsTarget.outboundAuth!, region: "us-east-1" },
    };
    const edits = run(
      [gatewayTargetsWriter],
      [network({ projectGateways: [TOOLS] })],
      spec([stale, MINE]),
    );

    expect(edits.spec.agentCoreGateways[0]!.targets).toEqual([toolsTarget, MINE]);
    expect(edits.messages).toEqual([
      "updating gateway target 'egress-gateway-tools' of 'agent-box-egress' for the gateway 'tools'",
    ]);
    const again = run([gatewayTargetsWriter], [network({ projectGateways: [TOOLS] })], edits.spec);
    expect(again.specChanged).toBe(false);
  });

  test("removes the target of a gateway that the agent no longer calls", () => {
    const edits = run([gatewayTargetsWriter], [network()], spec([toolsTarget, MINE]));

    expect(targetNames(edits.spec)).toEqual(["mine"]);
    expect(edits.messages).toEqual([
      "removing gateway target 'egress-gateway-tools' from 'agent-box-egress': the boxed agent no longer calls the gateway 'tools'",
    ]);
  });
});

describe("the warning for a host with no gateway target", () => {
  /** The warnings of the hosts, from the credentials and gateway targets writers, as build runs them. */
  const warningsOf = (networks: BoxNetwork[], context: BoxNetworkWriteContext) =>
    boxNetworkEdits([credentialsWriter, gatewayTargetsWriter], networks, context).warnings.filter(
      (warning) => warning.includes(": build gives "),
    );

  const github = (envRoutes: BoxNetwork["envRoutes"]) =>
    network({
      hosts: [
        host("api.github.com", "egress-github", {
          outboundAuth: GITHUB_AUTH,
          sources: [{ kind: "entry", egressEntry: "github", destinations: ["api.github.com"] }],
        }),
      ],
      envRoutes,
    });

  test("warns for no host whose credential the credentials writer adds", () => {
    const routes = [{ route: "github", variable: "GITHUB_TOKEN" }];
    expect(warningsOf([github(routes)], contextFor())).toEqual([]);
  });

  test("says why a host gets no target, and what to do, from the credentials writer", () => {
    const routes = [{ route: "github", variable: "GITHUB_TOKEN" }];
    expect(
      warningsOf([github(routes)], { ...contextFor(), env: {} }).map((w) =>
        w.replace(ENV_LOCAL_RELATIVE_PATH, ".env.local"),
      ),
    ).toEqual([
      "api.github.com: build gives [egress.github] no gateway target, so the agent cannot reach " +
        "this host on AgentCore Runtime. GITHUB_TOKEN is not set here or in .env.local. Set " +
        "GITHUB_TOKEN, or AGENTCORE_CREDENTIAL_GITHUB, and build again.",
    ]);
  });

  test("says to build again for the variable of a credential that this build adds", () => {
    const mirror = network({
      hosts: [
        host("mirror.example.com", "egress-mirror", {
          outboundAuth: {
            ...GITHUB_AUTH,
            credentialName: "mirror",
            variable: "AGENTCORE_CREDENTIAL_GITHUB",
          },
          sources: [{ kind: "entry", egressEntry: "mirror", destinations: ["mirror.example.com"] }],
        }),
      ],
      envRoutes: [
        { route: "github", variable: "GITHUB_TOKEN" },
        { route: "mirror", variable: "AGENTCORE_CREDENTIAL_GITHUB" },
      ],
    });

    expect(warningsOf([mirror], contextFor())).toEqual([
      "mirror.example.com: build gives [egress.mirror] no gateway target, so the agent cannot " +
        "reach this host on AgentCore Runtime. env://AGENTCORE_CREDENTIAL_GITHUB is the " +
        "variable of the credential 'github', which this build adds to agentcore.json. Build " +
        "again, and the next build gives the host its target.",
    ]);
  });

  test("names the credential and the variable when the credentials writer gives no reason", () => {
    expect(warningsOf([github([])], contextFor())).toEqual([
      "api.github.com: build gives [egress.github] no gateway target, so the agent cannot reach " +
        "this host on AgentCore Runtime. agentcore.json has no API key credential 'github' to " +
        "hold the key of env://GITHUB_TOKEN.",
    ]);
  });
});

describe("credentialsWriter", () => {
  test("declares each credential once and seeds its key from the box variable", () => {
    const envRoutes = [{ route: "github", variable: "GITHUB_TOKEN" }];
    const edits = run(
      [credentialsWriter],
      [
        network({ envRoutes }),
        network({ runtime: "other", gateway: "other-box-egress", envRoutes }),
      ],
    );

    expect(edits.spec.credentials).toEqual([
      { authorizerType: "ApiKeyCredentialProvider", name: "github" },
    ]);
    expect(edits.envLocal).toEqual([
      expect.objectContaining({ key: "AGENTCORE_CREDENTIAL_GITHUB", value: "ghp_1" }),
    ]);
  });

  test.each([["the credential's own variable"], ["the other variable"]])(
    "stores a rotated key of a route that two runtimes read, with %s first",
    (first) => {
      const own = network({
        envRoutes: [{ route: "github", variable: "AGENTCORE_CREDENTIAL_GITHUB" }],
      });
      const alias = network({
        runtime: "other",
        gateway: "other-box-egress",
        envRoutes: [{ route: "github", variable: "GITHUB_TOKEN" }],
      });
      const project = spec();
      project.credentials.push({ authorizerType: "ApiKeyCredentialProvider", name: "github" });

      const edits = boxNetworkEdits(
        [credentialsWriter],
        first === "the credential's own variable" ? [own, alias] : [alias, own],
        {
          ...contextFor(project),
          env: { GITHUB_TOKEN: "ghp_new" },
          envLocal: { AGENTCORE_CREDENTIAL_GITHUB: "ghp_old" },
        },
      );

      expect(edits.envLocal).toEqual([
        expect.objectContaining({ key: "AGENTCORE_CREDENTIAL_GITHUB", value: "ghp_new" }),
      ]);
    },
  );

  test("runs before the gateway targets, so a target gets the credential it adds", () => {
    const models = [
      network({
        hosts: [host("api.github.com", "egress-github", { outboundAuth: GITHUB_AUTH })],
        envRoutes: [{ route: "github", variable: "GITHUB_TOKEN" }],
      }),
    ];

    const edits = run(BOX_NETWORK_WRITERS, models);

    expect(targetNames(edits.spec)).toEqual(["mine", "egress-github", "bedrock"]);
    expect(edits.spec.credentials.map(({ name }) => name)).toEqual(["github"]);
  });
});

describe("defaultTargetsWriter", () => {
  test("adds the model target and writes its role policy, and none for the default Memory, as addBoxGatewayTargets does", () => {
    const project = spec();
    project.memories.push({
      name: "agentMemory",
      eventExpiryDuration: 30,
      strategies: [],
    } as never);

    const edits = run([defaultTargetsWriter], [network()], project);

    // The agent's Memory calls go to Memory directly, so they take no target and no gateway policy.
    expect(targetNames(edits.spec)).toEqual(["mine", "bedrock"]);
    expect(edits.files.map(({ path }) => path)).toEqual([BOX_BEDROCK_POLICY_FILE]);
  });

  test("writes the Bedrock policy for the region of the bedrock target it writes", () => {
    const edits = run([defaultTargetsWriter], [network({ region: "eu-central-1" })]);

    const bedrock = edits.spec.agentCoreGateways[0]!.targets.find(({ name }) => name === "bedrock");
    expect(bedrock?.outboundAuth?.region).toBe("eu-central-1");
    const policy = edits.files.find(({ path }) => path === BOX_BEDROCK_POLICY_FILE);
    const resources = JSON.parse((policy as { text: string }).text).Statement.map(
      ({ Resource }: { Resource: string[] }) => Resource,
    );
    expect(resources).toEqual([
      ["arn:aws:bedrock:eu-central-1:*:inference-profile/*"],
      ["arn:aws:bedrock:eu-central-1::foundation-model/*"],
      ["arn:aws:bedrock:*::foundation-model/*"],
    ]);
  });

  test("writes the model target for the region of the build", () => {
    const edits = run([defaultTargetsWriter], [network({ region: "eu-central-1" })]);

    const regions = edits.spec.agentCoreGateways[0]!.targets.map(
      ({ name, outboundAuth }) => `${name}:${outboundAuth?.region}`,
    );
    expect(regions).toEqual(["mine:undefined", "bedrock:eu-central-1"]);
  });

  test("adds no default target for an endpoint a target serves already", () => {
    const project = spec([
      passthrough("egress-models", "https://bedrock-runtime.us-west-2.amazonaws.com"),
    ]);

    const edits = run([defaultTargetsWriter], [network()], project);

    expect(targetNames(edits.spec)).toEqual(["egress-models"]);
    expect(edits.spec.agentCoreGateways[0]!.additionalPolicies).toEqual([BOX_BEDROCK_POLICY_FILE]);
  });
});

describe("telemetryPolicyWriter", () => {
  const logs = (logGroup: string) =>
    ({
      name: "logs",
      kind: "cloudwatch_logs",
      region: "us-west-2",
      logGroup,
      logStream: "s",
    }) as const;
  const statementOf = (text: string) =>
    (JSON.parse(text) as { Statement: { Resource: unknown }[] }).Statement.map(
      ({ Resource }) => Resource,
    );

  test("writes for each box runtime the grant of its own telemetry, and none for one with none", () => {
    const project = spec();
    const runtime = (name: string, rest: Record<string, unknown> = {}) =>
      ({
        ...project.runtimes[0]!,
        name,
        codeLocation: `app/${name}`,
        ...rest,
      }) as ProjectSpec["runtimes"][number];
    project.runtimes.push(
      runtime("second"),
      runtime("quiet", { additionalPolicies: ["../../agentcore/box-telemetry-policy-quiet.json"] }),
    );
    const models = [
      network({ telemetry: [logs("group-a")] }),
      network({ runtime: "second", gateway: "second-box-egress", telemetry: [logs("group-b")] }),
      network({ runtime: "quiet", gateway: "quiet-box-egress" }),
    ];

    const edits = run([telemetryPolicyWriter], models, project);

    expect(telemetryPolicyWriter.writes(models, contextFor(project))).toEqual([
      { kind: "runtimePolicies" },
      { kind: "runtimeNetworks" },
      { kind: "file", path: "agentcore/box-telemetry-policy-agent.json" },
      { kind: "file", path: "agentcore/box-telemetry-policy-second.json" },
      { kind: "file", path: "agentcore/box-telemetry-policy-quiet.json" },
    ]);
    const [agent, second, quiet] = edits.files;
    expect(agent?.path).toBe("agentcore/box-telemetry-policy-agent.json");
    expect(statementOf("text" in agent! ? agent.text : "")).toEqual([
      ["arn:aws:logs:us-west-2:*:log-group:group-a:log-stream:s"],
    ]);
    expect(second?.path).toBe("agentcore/box-telemetry-policy-second.json");
    expect(statementOf("text" in second! ? second.text : "")).toEqual([
      ["arn:aws:logs:us-west-2:*:log-group:group-b:log-stream:s"],
    ]);
    expect(quiet).toEqual({ path: "agentcore/box-telemetry-policy-quiet.json", remove: true });
    expect(edits.spec.runtimes.map(({ additionalPolicies }) => additionalPolicies)).toEqual([
      ["../../agentcore/box-telemetry-policy-agent.json"],
      ["../../agentcore/box-telemetry-policy-second.json"],
      undefined,
    ]);
    expect(edits.changedFields).toEqual(["runtimes"]);
    expect(edits.messages).toEqual([
      "adding agentcore/box-telemetry-policy-agent.json to additionalPolicies of 'agent', so its " +
        "box can send telemetry to CloudWatch",
      "adding agentcore/box-telemetry-policy-second.json to additionalPolicies of 'second', so " +
        "its box can send telemetry to CloudWatch",
      "removing agentcore/box-telemetry-policy-quiet.json from additionalPolicies of 'quiet': its " +
        "box sends no telemetry to CloudWatch",
    ]);
  });

  test("declares the policy file of every runtime, also one with no box, which it removes", () => {
    const project = spec();
    project.runtimes.push({
      ...project.runtimes[0]!,
      name: "plain",
      codeLocation: "app/plain",
    } as ProjectSpec["runtimes"][number]);
    const models = [network({ telemetry: [logs("group-a")] })];
    const plain = { kind: "file", path: "agentcore/box-telemetry-policy-plain.json" } as const;

    expect(telemetryPolicyWriter.writes(models, contextFor(project))).toEqual([
      { kind: "runtimePolicies" },
      { kind: "runtimeNetworks" },
      { kind: "file", path: "agentcore/box-telemetry-policy-agent.json" },
      plain,
    ]);
    expect(run([telemetryPolicyWriter], models, project).files.at(-1)).toEqual({
      path: plain.path,
      remove: true,
    });
    const other: BoxNetworkWriter = { name: "other", writes: () => [plain], edits: () => ({}) };
    expect(() => run([telemetryPolicyWriter, other], models, project)).toThrow(
      `Box network writers 'telemetry policy' and 'other' both write ${JSON.stringify(plain)}`,
    );
  });
});

describe("the secrets of third-party telemetry targets", () => {
  const langsmith = {
    name: "langsmith",
    kind: "langsmith",
    keys: [],
    secret: { variable: "LANGSMITH_KEY", keys: [] },
  } as const;
  const logs = {
    name: "logs",
    kind: "cloudwatch_logs",
    region: "us-west-2",
    logGroup: "g",
    logStream: "s",
  } as const;
  const SECRET_ARN = "arn:aws:secretsmanager:us-west-2:*:secret:agentcore/demo/agent/box-??????";

  test("adds the read of each secret to the runtime's telemetry policy, after its CloudWatch grant", () => {
    const edits = run(
      [telemetryPolicyWriter],
      [network({ telemetry: [logs], thirdPartyTelemetry: [langsmith] })],
    );

    const [file] = edits.files;
    expect(JSON.parse("text" in file! ? file.text : "")).toEqual({
      Version: "2012-10-17",
      Statement: [
        expect.objectContaining({ Sid: "BoxTelemetryToCloudWatchLogs" }),
        {
          Sid: "BoxTelemetrySecrets",
          Effect: "Allow",
          Action: ["secretsmanager:GetSecretValue"],
          Resource: [SECRET_ARN],
        },
      ],
    });
    expect(edits.spec.runtimes[0]!.additionalPolicies).toEqual([
      "../../agentcore/box-telemetry-policy-agent.json",
    ]);
  });

  test("writes the policy for a runtime whose only grant is the read of a secret", () => {
    const edits = run([telemetryPolicyWriter], [network({ thirdPartyTelemetry: [langsmith] })]);

    const [file] = edits.files;
    expect(JSON.parse("text" in file! ? file.text : "").Statement).toEqual([
      expect.objectContaining({ Sid: "BoxTelemetrySecrets", Resource: [SECRET_ARN] }),
    ]);
  });

  test("grants no read for a target with no key", () => {
    const open = { name: "open", kind: "otlp", keys: [["destination", "https://o.example"]] };

    const edits = run([telemetryPolicyWriter], [network({ thirdPartyTelemetry: [open as never] })]);

    expect(edits.files).toEqual([
      { path: "agentcore/box-telemetry-policy-agent.json", remove: true },
    ]);
  });

  test("copies each key the box profile's variable holds to .env.local for deploy", () => {
    const edits = boxNetworkEdits(
      [credentialsWriter],
      [network({ thirdPartyTelemetry: [langsmith] })],
      {
        spec: spec(),
        projectRoot: "/nonexistent/project",
        env: { LANGSMITH_KEY: "dummy-key" },
        envLocal: {},
      },
    );

    expect(edits.envLocal).toEqual([
      expect.objectContaining({
        key: "AGENTCORE_CREDENTIAL_AGENT_TELEMETRY_LANGSMITH",
        value: "dummy-key",
      }),
    ]);
    // The target needs a secret, not a credential provider.
    expect(edits.spec.credentials).toEqual([]);
  });

  test("copies a key that only .env.local holds, and the shell's value over it", () => {
    const copied = (env: NodeJS.ProcessEnv) =>
      boxNetworkEdits([credentialsWriter], [network({ thirdPartyTelemetry: [langsmith] })], {
        spec: spec(),
        projectRoot: "/nonexistent/project",
        env,
        envLocal: { LANGSMITH_KEY: "dummy-file-key" },
      }).envLocal.map(({ key, value }) => [key, value]);

    expect(copied({})).toEqual([
      ["AGENTCORE_CREDENTIAL_AGENT_TELEMETRY_LANGSMITH", "dummy-file-key"],
    ]);
    expect(copied({ LANGSMITH_KEY: "dummy-shell-key" })).toEqual([
      ["AGENTCORE_CREDENTIAL_AGENT_TELEMETRY_LANGSMITH", "dummy-shell-key"],
    ]);
  });

  test("reads the variable of each target's key from .env.local, unless the shell sets it", () => {
    const networks = [network({ thirdPartyTelemetry: [langsmith] })];

    const reads = boxKeyReads(networks, spec(), { LANGSMITH_KEY: "dummy-shell-key", OTHER: "x" });

    expect(reads.select?.("LANGSMITH_KEY")).toBe(true);
    expect(reads.select?.("OTHER")).toBe(false);
    expect(reads.overrides).toMatchObject({ LANGSMITH_KEY: "dummy-shell-key" });
  });
});

describe("placeSecretsManagerEndpoint", () => {
  /** A project whose runtime `agent` uses a private VPC, with `network` when it is given. */
  const privateVpc = (network?: Record<string, unknown>) => {
    const project = spec();
    Object.assign(project.runtimes[0]!, { containment: "PRIVATE_VPC" }, network && { network });
    return project;
  };

  test("deletes the network of a runtime when the endpoint was its only field", () => {
    const project = privateVpc();

    placeSecretsManagerEndpoint(project, ["agent"]);
    expect(project.runtimes[0]!.network).toEqual({ secretsManagerEndpoint: true });
    placeSecretsManagerEndpoint(project, []);

    expect(project.runtimes[0]).not.toHaveProperty("network");
  });

  test("keeps the other fields of the network when it removes the endpoint", () => {
    const project = privateVpc({ mode: "CONTAINED" });

    placeSecretsManagerEndpoint(project, ["agent"]);
    placeSecretsManagerEndpoint(project, []);

    expect(project.runtimes[0]!.network).toEqual({ mode: "CONTAINED" });
  });
});

describe("runtimeProfileWriter", () => {
  test("writes the Runtime profile and a byte copy of each policy file beside it", () => {
    const writer = runtimeProfileWriter([
      { runtime: "agent", dist: "app/agent/.box-dist", kind: "codezip" },
    ]);
    const policies = ["policy.dw", "rules/extra.dw"];
    const runtimeProfile = { packs: ["@box/base", "@box/agentcore"], policies };
    const models = [network({ policyFiles: policies, runtimeProfile })];

    const { files } = run([writer], models);

    expect(writer.writes(models, contextFor())).toEqual([
      { kind: "file", path: "app/agent/.box-dist/profile.toml" },
      { kind: "file", path: `app/agent/.box-dist/${AGENTCORE_PACK_PATH}` },
      { kind: "file", path: `app/agent/.box-dist/${AGENTCORE_CODEZIP_PACK_PATH}` },
      { kind: "file", path: "app/agent/.box-dist/policy.dw" },
      { kind: "file", path: "app/agent/.box-dist/rules/extra.dw" },
    ]);
    // The writer writes exactly the files it declares.
    expect(files.map(({ path }) => ({ kind: "file", path })) as unknown).toEqual(
      writer.writes(models, contextFor()),
    );
    expect(files.slice(3)).toEqual([
      { path: "app/agent/.box-dist/policy.dw", copyOf: ".box/agent/local/policy.dw" },
      { path: "app/agent/.box-dist/rules/extra.dw", copyOf: ".box/agent/local/rules/extra.dw" },
    ]);
    // The profile is the one build derived from the local profile, after its header.
    expect("text" in files[0]! && files[0].text).toBe(
      serializeRuntimeProfile(runtimeProfile, ["Derived from .box/agent/local/profile.toml."]),
    );
  });

  test("stops for a runtime that it stages with no derived Runtime profile", () => {
    const writer = runtimeProfileWriter([
      { runtime: "agent", dist: ".box/agent/aws", kind: "codezip" },
    ]);

    expect(() => run([writer], [])).toThrow(
      'runtime "agent" runs its agent in a box, but build has no AgentCore Runtime profile for it',
    );
  });

  test("stages the inputs of each gateway that the agent calls in the @box/agentcore pack", () => {
    const writer = runtimeProfileWriter([
      { runtime: "agent", dist: "app/agent/.box-dist", kind: "container" },
    ]);
    const tools = {
      name: "tools",
      target: "egress-gateway-tools",
      variablePrefix: "AGENTCORE_GATEWAY_TOOLS",
      auth: "iam",
    } as const;

    const { files } = run([writer], [network({ projectGateways: [tools] })]);

    const pack = files.find(({ path }) => path.endsWith(AGENTCORE_PACK_PATH));
    expect(pack && "text" in pack && pack.text).toContain(
      "[inputs.gateways.tools.host]\ndescription = \"The deployed 'tools' gateway host.\"\n" +
        'from = "env:AGENTCORE_GATEWAY_TOOLS_HOST"\n',
    );
  });

  test("stages only the @box/agentcore pack for a container", () => {
    const writer = runtimeProfileWriter([
      { runtime: "agent", dist: "app/agent/.box-dist", kind: "container" },
    ]);

    expect(writer.writes([network()], contextFor())).toEqual([
      { kind: "file", path: "app/agent/.box-dist/profile.toml" },
      { kind: "file", path: `app/agent/.box-dist/${AGENTCORE_PACK_PATH}` },
    ]);
  });
});

describe("writeBoxNetworkFiles", () => {
  const OLD = new Date("2001-01-01T00:00:00Z");

  function root(): string {
    const directory = mkdtempSync(join(tmpdir(), "box-network-files-"));
    mkdirSync(join(directory, "agentcore"), { recursive: true });
    writeFileSync(join(directory, "source.dw"), "permit\n");
    return directory;
  }

  test("leaves a file that already holds the text or the bytes it would write", () => {
    const project = root();
    const files = [
      { path: "agentcore/policy.json", text: "{}\n" },
      { path: "agentcore/copy.dw", copyOf: "source.dw" },
    ];
    writeBoxNetworkFiles(project, files);
    for (const { path } of files) utimesSync(join(project, path), OLD, OLD);

    writeBoxNetworkFiles(project, files);

    for (const { path } of files) {
      expect(statSync(join(project, path)).mtimeMs).toBe(OLD.getTime());
    }
    rmSync(project, { recursive: true, force: true });
  });

  test("writes a file whose text or source changed", () => {
    const project = root();
    writeBoxNetworkFiles(project, [
      { path: "agentcore/policy.json", text: "{}\n" },
      { path: "agentcore/copy.dw", copyOf: "source.dw" },
    ]);
    writeFileSync(join(project, "source.dw"), "forbid\n");

    writeBoxNetworkFiles(project, [
      { path: "agentcore/policy.json", text: '{"a":1}\n' },
      { path: "agentcore/copy.dw", copyOf: "source.dw" },
    ]);

    expect(readFileSync(join(project, "agentcore", "policy.json"), "utf8")).toBe('{"a":1}\n');
    expect(readFileSync(join(project, "agentcore", "copy.dw"), "utf8")).toBe("forbid\n");
    rmSync(project, { recursive: true, force: true });
  });
});
