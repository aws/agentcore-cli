import { afterEach, describe, expect, test } from "bun:test";
import { cp, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parse } from "smol-toml";
import type { ProjectSpec } from "../../../projectSchemas/project";
import { profileKeyPlaces, runtimeProfileContext } from "../runtimeProfile/context";
import { apply } from "../runtimeProfile/rules/gateway";
import { serializeRuntimeProfile } from "../runtimeProfile/serialize";
import type { TomlTable } from "../runtimeProfile/types";
import { AGENTCORE_PACK_PATH, renderAgentCorePack } from "../templates/boxProfile";
import {
  boxGatewayRoutesTarget,
  boxGatewayTargetNotice,
  customJwtGatewayNotice,
  gatewayNotices,
  httpTargetsNotice,
  isHttpTarget,
  projectGatewaysOf,
  projectGatewayTargetFor,
  type BoxProjectGateway,
} from "./projectGateways";

const TOOLS: BoxProjectGateway = {
  name: "tools",
  target: "egress-gateway-tools",
  variablePrefix: "AGENTCORE_GATEWAY_TOOLS",
  auth: "iam",
};

describe("projectGatewayTargetFor", () => {
  test("names the gateway and signs for AgentCore with no region, which the L3 takes from the stack, for an AWS_IAM gateway", () => {
    expect(projectGatewayTargetFor(TOOLS)).toEqual({
      name: "egress-gateway-tools",
      targetType: "passthrough",
      passthrough: { gateway: "tools", protocolType: "CUSTOM" },
      outboundAuth: { type: "GATEWAY_IAM_ROLE", service: "bedrock-agentcore" },
    });
  });

  test("sends no credential to a gateway that takes none", () => {
    expect(projectGatewayTargetFor({ ...TOOLS, auth: "none" }).outboundAuth).toBe(undefined);
  });
});

describe("httpTargetsNotice", () => {
  const api = {
    name: "api",
    targetType: "passthrough",
    passthrough: { endpoint: "https://api.example.com", protocolType: "CUSTOM" },
  } as const;
  const gateway = { name: "front", authorizerType: "AWS_IAM", targets: [api] } as const;

  // Each of these gets no route for another reason, which its own notice or none gives.
  test.each([
    ["a CUSTOM_JWT gateway", { ...gateway, authorizerType: "CUSTOM_JWT" as const }],
    ["a Box gateway", { ...gateway, boundRuntime: "agent" }],
    ["a gateway with no HTTP target", { ...gateway, targets: [] }],
  ])("gives none for %s", (_, candidate) => {
    expect(httpTargetsNotice(candidate as never)).toBe(undefined);
  });

  test("names each HTTP target of a gateway that has only HTTP targets", () => {
    const targets = [api, { ...api, name: "api-2" }];
    expect(httpTargetsNotice({ ...gateway, targets } as never)).toStartWith(
      "the gateway 'front' has only the HTTP targets 'api' and 'api-2', so build adds no route ",
    );
  });

  test("counts an httpRuntime target as an HTTP target", () => {
    const runtime = {
      name: "agent-http",
      targetType: "httpRuntime",
      httpRuntime: { runtime: "a" },
    };
    expect(httpTargetsNotice({ ...gateway, targets: [runtime] } as never)).toStartWith(
      "the gateway 'front' has only the HTTP target 'agent-http', ",
    );
  });
});

describe("isHttpTarget", () => {
  // A connector serves MCP tools, so it keeps its gateway's route; a new target type must be added
  // to NON_MCP_TARGET_TYPES to count as HTTP.
  test.each([
    ["passthrough", true],
    ["httpRuntime", true],
    ["connector", false],
    ["mcpServer", false],
    ["lambda", false],
  ] as const)("is true only for an HTTP target: %s gives %p", (targetType, http) => {
    expect(isHttpTarget({ targetType })).toBe(http);
  });
});

describe("gatewayNotices", () => {
  const api = {
    name: "api",
    targetType: "passthrough",
    passthrough: { endpoint: "https://api.example.com", protocolType: "CUSTOM" },
  } as const;
  const jwt = { name: "secure", authorizerType: "CUSTOM_JWT", targets: [] } as const;

  test("gives a CUSTOM_JWT gateway with only HTTP targets one notice, which does not say AWS_IAM fixes it", () => {
    const notices = gatewayNotices({ ...jwt, targets: [api] } as never);
    expect(notices).toEqual([customJwtGatewayNotice("secure", true)]);
    expect(notices[0]).not.toContain("AWS_IAM");
    expect(notices[0]).toEndWith("a boxed agent on AgentCore Runtime cannot call HTTP targets yet");
  });

  test("gives a CUSTOM_JWT gateway with no target the notice that says AWS_IAM fixes it", () => {
    expect(gatewayNotices(jwt as never)).toEqual([customJwtGatewayNotice("secure")]);
    expect(customJwtGatewayNotice("secure")).toContain("Set its authorizerType to AWS_IAM");
  });

  test("gives a Box gateway none", () => {
    expect(gatewayNotices({ ...jwt, boundRuntime: "agent", targets: [api] } as never)).toEqual([]);
  });
});

describe("the target name of each gateway", () => {
  const targetsOf = (...names: string[]) =>
    projectGatewaysOf(
      {
        agentCoreGateways: names.map((name) => ({ name, authorizerType: "AWS_IAM", targets: [] })),
      } as unknown as ProjectSpec,
      { name: "agent" },
    ).gateways.map(({ target }) => target);

  test("is egress-gateway-<name> when the name fits as it is", () => {
    expect(targetsOf("tools", "My-Tools-GW")).toEqual([
      "egress-gateway-tools",
      "egress-gateway-My-Tools-GW",
    ]);
  });

  test.each([
    ["a--b", "a-b"],
    ["x".repeat(95) + "1", "x".repeat(95) + "2"],
    ["a".repeat(90) + "x1", "a".repeat(90) + "x2"],
  ])("is not the same for %s and %s", (first, second) => {
    const targets = targetsOf(first, second);
    expect(new Set(targets).size).toBe(2);
    for (const target of targets) {
      expect(target.length).toBeLessThanOrEqual(100);
      expect(target).toMatch(/^egress-gateway-[A-Za-z0-9]+(-[A-Za-z0-9]+)*$/);
    }
  });

  test("is the same on each build", () => {
    expect(targetsOf("a--b")).toEqual(targetsOf("a--b"));
  });
});

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

/** The box on PATH, when it has `box profile show --format json --full`. */
const box = (() => {
  const path = Bun.which("box");
  if (!path) return undefined;
  const help = Bun.spawnSync([path, "profile", "show", "--help"], { stderr: "ignore" }).stdout;
  return ["--format", "--full"].every((flag) => help.toString().includes(flag)) ? path : undefined;
})();

const HOST = "demo-default-tools-abcdefghij.gateway.bedrock-agentcore.us-west-2.amazonaws.com";
const BOX_GATEWAY_URL =
  "https://demo-default-agent-box-egress-klmnopqrst.gateway.bedrock-agentcore.us-west-2.amazonaws.com";

/** A gateway named `name`, with the variable prefix and the target that build gives it. */
const gatewayNamed = (name: string, prefix: string): BoxProjectGateway => ({
  name,
  target: `egress-gateway-${name}`,
  variablePrefix: prefix,
  auth: "iam",
});

describe("the box on PATH", () => {
  // A gateway name can hold "-" and upper case, which reach an input name and a server name.
  test
    .skipIf(box === undefined)
    .each([[TOOLS], [gatewayNamed("My-Tools-GW", "AGENTCORE_GATEWAY_MY_TOOLS_GW")]])(
    "resolves the server and the agent variable of the gateway %o from the variables the CDK library sets (skipped without a box with --format json --full on PATH)",
    async (gateway) => {
      const root = await mkdtemp(join(tmpdir(), "box-project-gateway-"));
      directories.push(root);
      const resources = join(root, "resources");
      await cp(join(dirname(await realpath(box!)), "resources"), resources, { recursive: true });
      const spec = { name: "demo", memories: [] } as unknown as ProjectSpec;
      const pack = join(root, AGENTCORE_PACK_PATH);
      await mkdir(dirname(pack), { recursive: true });
      await writeFile(
        pack,
        renderAgentCorePack(spec, { name: "agent", instrumentation: { enableOtel: false } }, [
          gateway,
        ]),
      );
      const local =
        'packs = ["@box/base", "@box/agentcore"]\n\n[profile]\nname = "demo"\n\n' +
        '[agent]\ncommand = ["/bin/sh"]\n';
      const context = runtimeProfileContext({
        spec,
        runtime: { name: "agent", build: "Container" } as never,
        profileFile: ".box/profile.toml",
        region: "us-west-2",
        gateway: { name: "agent-box-egress", targets: [] },
        hosts: [],
        projectGateways: [gateway],
        telemetry: [],
        ruleIds: new Set(),
        places: profileKeyPlaces(local, ".box/profile.toml"),
      });
      const runtimeProfile = apply(parse(local) as TomlTable, context).table;
      const project = join(root, "project");
      await mkdir(join(project, ".box"), { recursive: true });
      await writeFile(
        join(project, ".box", "profile.toml"),
        serializeRuntimeProfile(runtimeProfile),
      );

      const run = Bun.spawnSync(
        [box!, "profile", "show", ".box/profile.toml", "--format", "json", "--full"],
        {
          cwd: project,
          env: {
            PATH: process.env.PATH,
            HOME: process.env.HOME,
            BOX_RESOURCES: resources,
            AWS_REGION: "us-west-2",
            AGENTCORE_GATEWAY_BOX_URL: BOX_GATEWAY_URL,
            [`${gateway.variablePrefix}_URL`]: `https://${HOST}/mcp`,
            [`${gateway.variablePrefix}_HOST`]: HOST,
          },
        },
      );
      expect(run.stderr.toString()).toBe("");
      const shown = JSON.parse(run.stdout.toString()) as {
        box_toml: {
          agent: { env: Record<string, string> };
          mcp: Record<string, { destinations: string[]; backends: { url: string }[] }>;
        };
        policy: string;
      };
      const server = shown.box_toml.mcp[gateway.name]!;
      expect(server.destinations).toEqual([HOST]);
      expect(server.backends.map(({ url }) => url)).toEqual([
        `${BOX_GATEWAY_URL}/${gateway.target}`,
      ]);
      expect(shown.box_toml.agent.env[`${gateway.variablePrefix}_URL`]).toBe(`https://${HOST}/mcp`);
      expect(shown.policy).toContain(`context.input.server == "${gateway.name}"`);
      expect(shown.policy).toContain(
        `permit (principal, action == Box::Action::"net:connect", resource) when { (context.input.host == "${HOST}" && context.input.port == 443) };`,
      );
    },
    120_000,
  );
});

describe("boxGatewayTargetNotice", () => {
  const profile = ".box/agent/local/profile.toml";

  test("routes only a passthrough target with an endpoint", () => {
    expect(
      boxGatewayRoutesTarget({
        targetType: "passthrough",
        passthrough: { endpoint: "https://a.example.com" },
      } as never),
    ).toBe(true);
    expect(
      boxGatewayRoutesTarget({
        targetType: "passthrough",
        passthrough: { gateway: "tools" },
      } as never),
    ).toBe(false);
    for (const targetType of ["mcpServer", "lambda", "httpRuntime", "connector", "openApiSchema"]) {
      expect(boxGatewayRoutesTarget({ targetType } as never)).toBe(false);
    }
  });

  test("says the box cannot call a target with no route, and names the profile", () => {
    const notice = boxGatewayTargetNotice("agent-box-egress", "agent", profile, {
      name: "fn",
      targetType: "lambda",
    } as never);
    expect(notice).toBe(
      "'agent-box-egress' is the Box gateway of runtime 'agent', whose agent runs in a box, and " +
        "the box cannot call its lambda target 'fn': on AgentCore Runtime, build gives the box a " +
        "route only to a passthrough target with an endpoint. To let the agent call a host or a " +
        'tool, add an [egress.<name>] entry for a host, or an [mcp.<name>] server with type = "http" ' +
        "for a remote MCP server, to .box/agent/local/profile.toml, and permit it in that profile's " +
        "policy. Build then makes the Box gateway target for it",
    );
  });

  test("says the policy decides the host of a passthrough target", () => {
    const notice = boxGatewayTargetNotice("agent-box-egress", "agent", profile, {
      name: "api",
      targetType: "passthrough",
      passthrough: { endpoint: "https://api.example.com:8443" },
    } as never);
    expect(notice).toContain(
      "The box calls api.example.com:8443 through the target 'api' only when the policy of " +
        ".box/agent/local/profile.toml permits api.example.com:8443.",
    );
    expect(notice).toContain("so you do not need to add them by hand");
  });
});
