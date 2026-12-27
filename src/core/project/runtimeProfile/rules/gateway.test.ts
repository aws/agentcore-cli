import { describe, expect, test } from "bun:test";
import { parse } from "smol-toml";
import { InputValidationError } from "../../../../errors/errors";
import { getBoxGatewayBedrockTargetSpec } from "../../../../handlers/project/shortcuts";
import type { AgentCoreGatewayTarget } from "../../../../projectSchemas/gateway";
import { boxGatewaySpec, type ProjectSpec } from "../../../../projectSchemas/project";
import type { ProjectRuntime } from "../../../../projectSchemas/runtime";
import {
  buildBoxNetwork,
  parseResolvedPolicy,
  profilePlaces,
  type BoxHostSource,
  type BoxNetworkHost,
} from "../../boxNetwork";
import { addBoxGatewayTargets } from "../../boxMemory";
import {
  boxNetworkEdits,
  credentialsWriter,
  defaultTargetsWriter,
  gatewayTargetsWriter,
} from "../../boxNetworkWriters";
import { boxNetworkRules } from "../../boxProfileResolver-test-support";
import { readFileSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { profileKeyPlaces, runtimeProfileContext } from "../context";
import { deriveRuntimeProfile } from "../derive";
import { serializeRuntimeProfile } from "../serialize";
import type { TomlTable } from "../types";
import { apply } from "./gateway";

const PROFILE = ".box/agent/local/profile.toml";
const GATEWAY = "agent-box-egress";
const RUNTIME = {
  name: "agent",
  build: "CodeZip",
  entrypoint: "start.py",
  codeLocation: "app/agent",
  protocol: "HTTP",
  modelProvider: "Bedrock",
  box: { version: "1.0.0" },
} as ProjectRuntime;

/** A Box project whose runtime `agent` has its Box gateway, with `targets`, and `memories`. */
function project(targets: AgentCoreGatewayTarget[] = [], memories: string[] = []): ProjectSpec {
  return {
    name: "demo",
    projectType: "box",
    runtimes: [RUNTIME],
    memories: memories.map((name) => ({ name, eventExpiryDuration: 30, strategies: [] })),
    credentials: [],
    agentCoreGateways: [{ ...boxGatewaySpec("agent", "strands-box"), targets }],
  } as unknown as ProjectSpec;
}

const passthrough = (name: string, endpoint: string): AgentCoreGatewayTarget => ({
  name,
  targetType: "passthrough",
  passthrough: { endpoint, protocolType: "CUSTOM" },
});

/** A host of the Box network model, named by `source`, with its gateway target if it has one. */
function host(
  authority: string,
  source: BoxHostSource | undefined,
  target?: string,
): BoxNetworkHost {
  const [name, port] = authority.split(":");
  return {
    host: name!,
    ...(port !== undefined && { port: Number(port) }),
    authority,
    sources: source ? [source] : [],
    outboundAuth: { kind: "none" },
    reachable: target !== undefined,
    ...(target !== undefined && { target }),
    allowed: target === undefined ? 0 : 3,
    samples: 3,
    forbiddenBy: target === undefined ? ["deny_all"] : [],
    enforcedByBox: [],
  };
}
const entry = (name: string, ...destinations: string[]): BoxHostSource => ({
  kind: "entry",
  egressEntry: name,
  destinations,
});
const server = (
  name: string,
  destination: string,
  secret?: Extract<BoxHostSource, { kind: "mcp" }>["secret"],
): BoxHostSource => ({
  kind: "mcp",
  mcpEntry: name,
  destinations: [destination],
  ...(secret && { secret }),
});

/** The context of the derivation for the local profile `text`, the model's `hosts`, and `targets`. */
function contextOf(
  text: string,
  hosts: BoxNetworkHost[],
  targets: AgentCoreGatewayTarget[] = [],
  region = "us-west-2",
  ruleIds: ReadonlySet<string> = new Set(),
) {
  return runtimeProfileContext({
    spec: project(targets),
    runtime: RUNTIME,
    profileFile: PROFILE,
    region,
    gateway: { name: GATEWAY, targets },
    hosts,
    telemetry: [],
    ruleIds,
    places: profileKeyPlaces(text, PROFILE),
  });
}

/** What the gateway rule makes of the local profile `text`. */
function gateway(
  text: string,
  hosts: BoxNetworkHost[],
  targets: AgentCoreGatewayTarget[] = [],
  region?: string,
  ruleIds?: ReadonlySet<string>,
) {
  return apply(parse(text) as TomlTable, contextOf(text, hosts, targets, region, ruleIds));
}

/**
 * The TOML text of one route's gateway backend, under the table `table`: signed for the Runtime's
 * own region, which box reads from the `aws.region` input, whatever region build builds for.
 */
const backendText = (table: string, target: string) =>
  `[[${table}.backends]]\n` +
  `url = "\${{ inputs.gateway.url }}/${target}"\n` +
  'auth.ref = "aws://"\n' +
  'auth.aws.service = "bedrock-agentcore"\n' +
  'auth.aws.region = "${{ inputs.aws.region }}"\n';

describe("the gateway rule", () => {
  test("carries each key it does not own, and a stdio [mcp] server, as the local profile has them", () => {
    const text = [
      'packs = ["@box/base", "team/search"]',
      'agent-args = ["--verbose"]',
      'unknown-key = "box refuses it locally first"',
      "[agent]",
      'command = ["/bin/echo"]',
      "[mcp.notes]",
      'type = "stdio"',
      'command = ["${{ workspace }}/app/agent/notes"]',
      "[mcp.notes.network]",
      "contain_egress = false",
      "[telemetry.records]",
      'kind = "file"',
      'destination = "/tmp/records.jsonl"',
    ].join("\n");

    const { table, problems } = gateway(text, []);

    expect(problems).toEqual([]);
    expect(table).toEqual(parse(text));
  });

  test("sends each host of an [egress] entry to its gateway target, and keeps its other keys", () => {
    const text = [
      'packs = ["@box/base"]',
      "[egress.github]",
      'destinations = ["api.github.com"]',
      'protocol = "http"',
      'x-later-key = "kept"',
      'secret.ref = "env://GITHUB_TOKEN"',
    ].join("\n");

    const { table, problems } = gateway(text, [
      host("api.github.com", entry("github", "api.github.com"), "egress-github"),
    ]);

    expect(problems).toEqual([]);
    // The gateway target sends the key. The env:// secret stays, so the agent keeps the stand-in
    // that it reads under agentcore dev.
    expect(table).toEqual(
      parse(
        'packs = ["@box/base"]\n' +
          // The route keeps the name of its entry; its backend names the target.
          "[egress.github]\n" +
          'destinations = ["api.github.com"]\n' +
          'protocol = "http"\n' +
          'x-later-key = "kept"\n' +
          'secret.ref = "env://GITHUB_TOKEN"\n' +
          backendText("egress.github", "egress-github"),
      ),
    );
  });

  test("keeps an env:// secret without inject on each route of an entry, and drops a secret of another kind", () => {
    const text = [
      "[egress.github]",
      'destinations = ["api.github.com", "uploads.github.com"]',
      'secret.ref = "env://GITHUB_TOKEN"',
      'secret.header = "authorization"',
      'secret.prefix = "Bearer "',
      'secret.inject = "header"',
      "[egress.signed]",
      'destinations = ["signed.example.com"]',
      'secret.ref = "aws://default"',
    ].join("\n");

    const { table, problems } = gateway(text, [
      host("api.github.com", entry("github", "api.github.com"), "egress-github"),
      host("uploads.github.com", entry("github", "uploads.github.com"), "egress-github-uploads"),
      host("signed.example.com", entry("signed", "signed.example.com"), "egress-signed"),
    ]);

    expect(problems).toEqual([]);
    // Box refuses inject beside a backend, and gives the agent a stand-in without it. Box also
    // accepts one env:// variable on two routes.
    const kept =
      'secret.ref = "env://GITHUB_TOKEN"\nsecret.header = "authorization"\nsecret.prefix = "Bearer "\n';
    expect(table.egress).toEqual(
      parse(
        '[egress.github]\ndestinations = ["api.github.com"]\n' +
          kept +
          backendText("egress.github", "egress-github") +
          '[egress.egress-github-uploads]\ndestinations = ["uploads.github.com"]\n' +
          kept +
          backendText("egress.egress-github-uploads", "egress-github-uploads") +
          '[egress.signed]\ndestinations = ["signed.example.com"]\n' +
          backendText("egress.signed", "egress-signed"),
      ).egress,
    );
  });

  test.each([
    ["that a pack adds", 'packs = ["@box/base", "@box/anthropic"]\n', ""],
    [
      "that the profile changes",
      'packs = ["@box/base", "@box/anthropic"]\n[egress.anthropic]\nsecret.ref = "env://MY_KEY"\n',
      // The env:// secret of the profile stays, and box merges it with the secret of the pack.
      'secret.ref = "env://MY_KEY"\n',
    ],
  ])(
    "gives the route of an entry %s the name of the entry, so the table of the pack merges with it",
    (_label, text, secret) => {
      const { table } = gateway(text, [
        host("api.anthropic.com", entry("anthropic", "api.anthropic.com"), "egress-anthropic"),
      ]);

      // A route under the target's name beside the pack's own [egress.anthropic] would be a second
      // route to api.anthropic.com, which box refuses.
      expect(table.egress).toEqual(
        parse(
          '[egress.anthropic]\ndestinations = ["api.anthropic.com"]\n' +
            secret +
            backendText("egress.anthropic", "egress-anthropic"),
        ).egress,
      );
    },
  );

  test("names the route of the first host of an entry of a pack after the entry, and each other after its target", () => {
    const { table } = gateway(
      'packs = ["@box/base", "@box/anthropic"]\n' +
        '[egress.anthropic]\ndestinations = ["api.anthropic.com", "statsig.anthropic.com"]\n',
      [
        host("api.anthropic.com", entry("anthropic", "api.anthropic.com"), "egress-anthropic-api"),
        host(
          "statsig.anthropic.com",
          entry("anthropic", "statsig.anthropic.com"),
          "egress-anthropic-statsig",
        ),
      ],
    );

    // box merges the [egress.anthropic] of the pack with the route of that name, and takes the
    // destinations of the profile, so api.anthropic.com gets no second route.
    expect(table.egress).toEqual(
      parse(
        '[egress.anthropic]\ndestinations = ["api.anthropic.com"]\n' +
          backendText("egress.anthropic", "egress-anthropic-api") +
          '[egress.egress-anthropic-statsig]\ndestinations = ["statsig.anthropic.com"]\n' +
          backendText("egress.egress-anthropic-statsig", "egress-anthropic-statsig"),
      ).egress,
    );
  });

  test("names the route of the first host of an entry that has a target after the entry, when an earlier host has none", () => {
    const { table } = gateway(
      'packs = ["@box/base", "@box/anthropic"]\n' +
        '[egress.anthropic]\ndestinations = ["denied.anthropic.com", "api.anthropic.com"]\n',
      [
        host("denied.anthropic.com", entry("anthropic", "denied.anthropic.com")),
        host("api.anthropic.com", entry("anthropic", "api.anthropic.com"), "egress-anthropic-api"),
      ],
    );

    // A route of another name to api.anthropic.com would collide with the entry of the pack.
    const egress = table.egress as Record<string, TomlTable>;
    expect(Object.keys(egress)).toEqual(["anthropic"]);
    expect(egress.anthropic!.destinations).toEqual(["api.anthropic.com"]);
  });

  test("names a route after its target when a target of the entry's name serves another host", () => {
    const { table } = gateway(
      '[egress.orders]\ndestinations = ["api.example.com"]\n',
      [host("api.example.com", entry("orders", "api.example.com"), "egress-orders")],
      [passthrough("orders", "https://orders.example.com")],
    );

    expect(Object.keys(table.egress as TomlTable).sort()).toEqual(["egress-orders", "orders"]);
  });

  describe("names no route so that box adds a rule with the @id of a rule of the policy", () => {
    test("for an entry whose route takes the name of its target", () => {
      const { table } = gateway(
        '[egress.api]\ndestinations = ["api.example.com"]\n',
        [host("api.example.com", entry("api", "api.example.com"), "egress-api")],
        [passthrough("api", "https://orders.example.com")],
        undefined,
        new Set(["route_egress-api_request"]),
      );

      // The user's own target `api` keeps the route `api`.
      expect(Object.keys(table.egress as TomlTable)).toEqual(["egress-api-2", "api"]);
      expect(table.egress).toMatchObject({
        "egress-api-2": { backends: [{ url: "${{ inputs.gateway.url }}/egress-api" }] },
      });
    });

    test("for each other host of an entry, and past a name that another route has", () => {
      const { table } = gateway(
        '[egress.models]\ndestinations = ["one.example.com", "two.example.com"]\n' +
          '[egress.egress-models-two-2]\ndestinations = ["three.example.com"]\n',
        [
          host("one.example.com", entry("models", "one.example.com"), "egress-models-one"),
          host("two.example.com", entry("models", "two.example.com"), "egress-models-two"),
          host(
            "three.example.com",
            entry("egress-models-two-2", "three.example.com"),
            "egress-egress-models-two-2",
          ),
        ],
        [],
        undefined,
        new Set(["route_egress-models-two_connect"]),
      );

      expect(Object.keys(table.egress as TomlTable)).toEqual([
        "models",
        "egress-models-two-3",
        "egress-models-two-2",
      ]);
    });
  });

  test("gives each host of an entry with several destinations its own route, signed for the Runtime's region and not the build region", () => {
    const text =
      '[egress.models]\ndestinations = ["api.one.example.com", "api.two.example.com:8443/v1"]\n';

    const { table } = gateway(
      text,
      [
        host("api.one.example.com", entry("models", "api.one.example.com"), "egress-models-one"),
        host(
          "api.two.example.com:8443",
          entry("models", "api.two.example.com:8443/v1"),
          "egress-models-two",
        ),
      ],
      [],
      "eu-central-1",
    );

    expect(table.egress).toEqual(
      parse(
        // The first host keeps the name of the entry; its backend names the target.
        '[egress.models]\ndestinations = ["api.one.example.com"]\n' +
          backendText("egress.models", "egress-models-one") +
          // The route keeps the port of the target's endpoint, and no path.
          '[egress.egress-models-two]\ndestinations = ["api.two.example.com:8443"]\n' +
          backendText("egress.egress-models-two", "egress-models-two"),
      ).egress,
    );
  });

  test("adds a route for each target that no entry names, and none for a target build removes", () => {
    const targets = [
      passthrough("orders", "https://orders.example.com/v2"),
      getBoxGatewayBedrockTargetSpec(),
      passthrough("tickets", "https://tickets.example.com"),
      // An earlier build wrote this target, and no host of the profile takes it now.
      passthrough("egress-old", "https://old.example.com"),
      { name: "lambda", targetType: "lambda" } as unknown as AgentCoreGatewayTarget,
    ];
    const text = '[egress.bedrock]\nsecret.ref = "aws://default"\n';

    const { table } = gateway(
      text,
      [
        host("bedrock-runtime.us-west-2.amazonaws.com", entry("bedrock"), "bedrock"),
        // A host that only a permit names, which gets a target build adds.
        host("httpbin.org", { kind: "rule", ruleId: "httpbin_get" }, "egress-httpbin-org"),
      ],
      targets,
    );

    expect(table.egress).toEqual(
      parse(
        '[egress.bedrock]\ndestinations = ["bedrock-runtime.us-west-2.amazonaws.com"]\n' +
          backendText("egress.bedrock", "bedrock") +
          '[egress.orders]\ndestinations = ["orders.example.com"]\n' +
          backendText("egress.orders", "orders") +
          '[egress.tickets]\ndestinations = ["tickets.example.com"]\n' +
          backendText("egress.tickets", "tickets") +
          '[egress.egress-httpbin-org]\ndestinations = ["httpbin.org"]\n' +
          backendText("egress.egress-httpbin-org", "egress-httpbin-org"),
      ).egress,
    );
  });

  test("removes an entry whose hosts the policy denies, for which the Box network model warns", () => {
    const text = '[egress.blocked]\ndestinations = ["blocked.example.com"]\n';

    const { table, problems, warnings } = gateway(text, [
      host("blocked.example.com", entry("blocked", "blocked.example.com")),
    ]);

    expect(table.egress).toBeUndefined();
    expect(problems).toEqual([]);
    expect(warnings).toEqual([]);
  });

  test("refuses two passthrough targets for one host, which would give two routes to it", () => {
    const targets = [
      passthrough("github", "https://api.github.com"),
      passthrough("github-v2", "https://api.github.com/v2"),
    ];

    expect(() => gateway("", [], targets)).toThrow(
      new InputValidationError(
        "gateway 'agent-box-egress' has two passthrough targets for api.github.com, 'github' and " +
          "'github-v2', so runtime 'agent' would get two routes to one host. Remove one of them.",
      ),
    );
  });

  test("changes no table it gets", () => {
    const text =
      '[egress.github]\ndestinations = ["api.github.com"]\nsecret.ref = "env://GITHUB_TOKEN"\n' +
      '[mcp.docs]\ntype = "http"\ndestinations = ["docs.example.com"]\nsecret.ref = "env://DOCS"\n';
    const local = parse(text) as TomlTable;
    const frozen = structuredClone(local);

    apply(
      local,
      contextOf(text, [
        host("api.github.com", entry("github", "api.github.com"), "egress-github"),
        host("docs.example.com", server("docs", "docs.example.com"), "egress-docs"),
      ]),
    );

    expect(local).toEqual(frozen);
  });
});

describe("the gateway rule for an HTTP [mcp] server", () => {
  const DOCS_SECRET = {
    ref: "env://DOCS_TOKEN",
    header: "x-api-key",
    phantom_prefix: "dk-",
    inject: "always",
  };
  const DOCS = [
    "[mcp.docs]",
    'type = "http"',
    'destinations = ["docs.example.com"]',
    'description = "kept"',
    'secret.ref = "env://DOCS_TOKEN"',
    'secret.header = "x-api-key"',
    'secret.phantom_prefix = "dk-"',
    'secret.inject = "always"',
  ].join("\n");

  test("keeps the server's name and other keys, gives it its gateway backend, and keeps its env:// secret", () => {
    const { table, problems } = gateway(DOCS, [
      host("docs.example.com", server("docs", "docs.example.com", DOCS_SECRET), "egress-docs"),
    ]);

    expect(problems).toEqual([]);
    // The agent keeps its stand-in, the gateway sends the key, and Box refuses inject beside a backend.
    expect(table).toEqual(
      parse(
        '[mcp.docs]\ntype = "http"\ndestinations = ["docs.example.com"]\ndescription = "kept"\n' +
          'secret.ref = "env://DOCS_TOKEN"\nsecret.header = "x-api-key"\n' +
          'secret.phantom_prefix = "dk-"\n' +
          backendText("mcp.docs", "egress-docs"),
      ),
    );
    expect(table.egress).toBeUndefined();
  });

  test("keeps no secret that signs, as Box refuses a signed secret beside a backend", () => {
    const text = '[mcp.docs]\ntype = "http"\ndestinations = ["docs.example.com"]\n';

    const { table } = gateway(text, [
      host(
        "docs.example.com",
        server("docs", "docs.example.com", { ref: "aws://default" }),
        "egress-docs",
      ),
    ]);

    expect(table.mcp).toEqual(
      parse(
        '[mcp.docs]\ntype = "http"\ndestinations = ["docs.example.com"]\n' +
          backendText("mcp.docs", "egress-docs"),
      ).mcp,
    );
  });

  test("writes a target that serves a server that only a pack declares as that server", () => {
    const { table } = gateway(
      "",
      [host("docs.example.com", server("docs", "docs.example.com"), "docs")],
      [passthrough("docs", "https://docs.example.com")],
    );

    expect(table.egress).toBeUndefined();
    expect(table.mcp).toEqual(
      parse(
        '[mcp.docs]\ntype = "http"\ndestinations = ["docs.example.com"]\n' +
          backendText("mcp.docs", "docs"),
      ).mcp,
    );
  });

  test("removes a server whose host the policy denies, for which the Box network model warns", () => {
    const text = '[mcp.denied]\ntype = "http"\ndestinations = ["denied.example.com"]\n';

    const { table, problems } = gateway(text, [
      host("denied.example.com", server("denied", "denied.example.com")),
    ]);

    expect(table.mcp).toBeUndefined();
    expect(problems).toEqual([]);
  });
});

/**
 * One project, given to the old renderer and to the derivation: the local profile's own text, what
 * Box resolves it to, and the policy. The Runtime profile that staging renders today, from
 * agentcore.json as build writes it, has the same `[egress]` and HTTP `[mcp]` tables as the
 * profile that build derives from the local profile.
 */
/**
 * The `[egress]` and HTTP `[mcp]` tables that the Runtime renderer that the derivation replaced
 * wrote for each case below, recorded before that renderer was deleted.
 */
const OLD_RENDERER = JSON.parse(
  readFileSync(join(import.meta.dir, "..", "__fixtures__", "old-renderer-tables.json"), "utf8"),
).gateway as Record<string, { egress: TomlTable | null; mcp: TomlTable }>;

/** The tables of the old renderer for `label`, as parse gives them. */
function rendered(label: string): TomlTable {
  const { egress, mcp } = OLD_RENDERER[label]!;
  return { ...(egress && { egress }), ...(Object.keys(mcp).length > 0 && { mcp }) };
}

/**
 * The `[egress]` routes of the old renderer under the keys that the gateway rule gives them: the
 * old renderer named each route after its target, and the rule names the route of the first host of
 * an entry after the entry, so that a pack table of that name merges with it. With @box/bedrock,
 * the Bedrock route is `bedrock-api-key`, the route of the pack that the Runtime profile signs in
 * with. The routes are the same, but for one change: the `github` route keeps the `env://` secret
 * of its entry, which the old renderer dropped, so the agent keeps its stand-in on AgentCore Runtime.
 */
const withEntryKeys = (egress: unknown, bedrockPack = true) =>
  Object.fromEntries(
    Object.entries(egress as TomlTable).map(([key, route]) => {
      const name =
        (
          {
            ...(bedrockPack && { bedrock: "bedrock-api-key" }),
            "egress-github": "github",
            "egress-models-api-one-example-com": "models",
          } as Record<string, string>
        )[key] ?? key;
      return [
        name,
        name === "github"
          ? { ...(route as TomlTable), secret: { ref: "env://GITHUB_TOKEN" } }
          : route,
      ];
    }),
  );

/**
 * `withEntryKeys(egress)`, with the Memory route that the old renderer sent through the gateway's
 * `agentcore` target as the additions rule now writes it: to Memory directly, with no backend.
 */
const withDirectMemory = (egress: unknown) => {
  const result = withEntryKeys(egress);
  if (Object.hasOwn(result, "agentcore")) {
    result.agentcore = {
      destinations: ["bedrock-agentcore.us-west-2.amazonaws.com"],
      secret: { ref: "aws://" },
    };
  }
  return result;
};

describe("the gateway rule and the Runtime renderer it replaced", () => {
  const TEXT = [
    'packs = ["@box/base", "@box/bedrock"]',
    'policies = ["policy.dw"]',
    "",
    "[agent]",
    'command = ["${{ workspace }}/app/agent/run"]',
    "",
    "[egress.bedrock]",
    'secret.ref = "aws://default"',
    "",
    "[egress.github]",
    'destinations = ["api.github.com"]',
    'secret.ref = "env://GITHUB_TOKEN"',
    "",
    "[egress.models]",
    'destinations = ["api.one.example.com", "api.two.example.com"]',
    "",
    "[egress.blocked]",
    'destinations = ["blocked.example.com"]',
    "",
    "[mcp.docs]",
    'type = "http"',
    'destinations = ["docs.example.com"]',
    'secret.ref = "env://DOCS_TOKEN"',
    'secret.header = "x-api-key"',
    "",
    "[mcp.notes]",
    'type = "stdio"',
    'command = ["${{ workspace }}/app/agent/notes"]',
  ].join("\n");
  /** The `[egress]` and `[mcp]` tables that Box resolves the profile to, with @box/bedrock. */
  const EGRESS = {
    bedrock: {
      destinations: ["bedrock-runtime.us-west-2.amazonaws.com"],
      secret: { ref: "aws://default" },
    },
    github: { destinations: ["api.github.com"], secret: { ref: "env://GITHUB_TOKEN" } },
    models: { destinations: ["api.one.example.com", "api.two.example.com"] },
    blocked: { destinations: ["blocked.example.com"] },
  };
  const MCP = {
    docs: {
      type: "http",
      destinations: ["docs.example.com"],
      secret: { ref: "env://DOCS_TOKEN", header: "x-api-key" },
    },
    notes: { type: "stdio", command: ["/project/app/agent/notes"] },
  };
  const HR = 'action == Box::Action::"http:request"';
  const NC = 'action == Box::Action::"net:connect"';
  const POLICY =
    `@id("no_blocked") forbid (principal, ${HR}, resource) when { context.input.host == "blocked.example.com" };\n` +
    `@id("httpbin_connect") permit (principal, ${NC}, resource) when { context.input.host == "httpbin.org" };\n` +
    `@id("httpbin_get") permit (principal, ${HR}, resource) when { context.input.host == "httpbin.org" && context.input.path == "/get" };\n`;
  const TARGETS = [
    // The user's own target, which no host of the profile takes.
    passthrough("orders", "https://orders.example.com"),
    // A target an earlier build wrote for a host the profile no longer names.
    passthrough("egress-old", "https://old.example.com"),
  ];

  /** A local profile: its text, the tables Box resolves it to, and its policy. */
  interface Fixture {
    readonly text: string;
    readonly egress: Record<string, unknown>;
    readonly mcp: Record<string, unknown>;
    readonly policy: string;
  }
  const FIXTURE: Fixture = { text: TEXT, egress: EGRESS, mcp: MCP, policy: POLICY };

  /**
   * What staging renders today for `spec`, from agentcore.json as build then writes it, and what
   * build derives from the local profile for it.
   */
  function bothProfiles(spec: ProjectSpec, { text, egress, mcp, policy }: Fixture = FIXTURE) {
    const withDefaults = structuredClone(spec);
    addBoxGatewayTargets(withDefaults, "us-west-2");
    const targets = withDefaults.agentCoreGateways[0]!.targets;
    const { parsed, failures } = parseResolvedPolicy(
      {
        path: PROFILE,
        egress,
        mcp,
        policyFiles: ["policy.dw"],
        places: profilePlaces(text, PROFILE),
        source: {
          table: parse(text) as TomlTable,
          places: profileKeyPlaces(text, PROFILE),
        },
      },
      `${policy}${boxNetworkRules(egress, mcp)}`,
      [{ file: ".box/agent/local/policy.dw", text: policy }],
    );
    const network = buildBoxNetwork(parsed, failures, {
      spec,
      runtime: RUNTIME,
      gateway: GATEWAY,
      region: "us-west-2",
      targets,
      grantedActions: [],
    });
    const written = boxNetworkEdits(
      [credentialsWriter, gatewayTargetsWriter, defaultTargetsWriter],
      [network],
      {
        spec,
        projectRoot: "/project",
        env: { GITHUB_TOKEN: "dummy-github", DOCS_TOKEN: "dummy-docs" },
        envLocal: {},
      },
    ).spec;
    const derived = deriveRuntimeProfile(
      parse(text) as TomlTable,
      runtimeProfileContext({
        spec,
        runtime: RUNTIME,
        profileFile: PROFILE,
        region: "us-west-2",
        gateway: { name: GATEWAY, targets },
        hosts: network.hosts,
        telemetry: [],
        ruleIds: new Set(),
        places: profileKeyPlaces(text, PROFILE),
      }),
    );
    return { network, written, derived };
  }
  const http = (mcp: unknown) =>
    Object.fromEntries(
      Object.entries((mcp ?? {}) as TomlTable).filter(
        ([, entry]) => (entry as { type?: unknown }).type === "http",
      ),
    );

  test("give a route a free name when a rule of the policy has the @id of its route rule", () => {
    const own =
      '@id("route_egress-models-api-two-example-com_request")\n' +
      'permit (principal, action == Box::Action::"http:request", resource) when { ' +
      'context.input.host == "api.two.example.com" };\n';
    const { network } = bothProfiles(project(TARGETS, ["agentMemory"]), {
      ...FIXTURE,
      policy: FIXTURE.policy + own,
    });

    expect(network.failures).toEqual([]);
    const keys = Object.keys(network.runtimeProfile?.egress as TomlTable);
    expect(keys).toContain("egress-models-api-two-example-com-2");
    expect(keys).not.toContain("egress-models-api-two-example-com");
  });

  test("give the same [egress] and HTTP [mcp] tables on the first build", () => {
    const { network, derived } = bothProfiles(project(TARGETS, ["agentMemory"]));
    const old = rendered("first build");

    expect(network.failures).toEqual([]);
    expect(derived.problems).toEqual([]);
    expect(Object.keys(old.egress as TomlTable).sort()).toEqual([
      "agentcore",
      "bedrock",
      "egress-github",
      "egress-httpbin-org",
      "egress-models-api-one-example-com",
      "egress-models-api-two-example-com",
      "orders",
    ]);
    expect(Object.keys(http(old.mcp))).toEqual(["docs"]);
    expect(derived.profile.egress).toEqual(withDirectMemory(old.egress));
    expect(http(derived.profile.mcp)).toEqual(http(old.mcp));
    // The model that build keeps holds the same derived profile.
    expect(network.runtimeProfile?.egress).toEqual(withDirectMemory(old.egress));
    expect(http(network.runtimeProfile?.mcp)).toEqual(http(old.mcp));
  });

  test("give the same tables on the next build, from the agentcore.json of the first build", () => {
    const first = bothProfiles(project(TARGETS, ["agentMemory"])).written;
    const { network, derived } = bothProfiles(first);
    const old = rendered("next build");

    expect(network.failures).toEqual([]);
    expect(first.agentCoreGateways[0]!.targets.map(({ name }) => name)).toContain("egress-github");
    expect(derived.profile.egress).toEqual(withDirectMemory(old.egress));
    expect(http(derived.profile.mcp)).toEqual(http(old.mcp));
  });

  test("give the same tables for a target name that TOML must quote, and a port", () => {
    const { derived } = bothProfiles(
      project([passthrough("tools.v2", "https://tools.example.com:8443/api")]),
    );
    const old = rendered("quoted target");

    const quoted = parse(
      '[egress."tools.v2"]\ndestinations = ["tools.example.com:8443"]\n' +
        backendText('egress."tools.v2"', "tools.v2"),
    ).egress as TomlTable;
    expect((old.egress as TomlTable)["tools.v2"]).toEqual(quoted["tools.v2"]);
    expect(derived.profile.egress).toEqual(withEntryKeys(old.egress));
    expect(parse(serializeRuntimeProfile(derived.profile)).egress as unknown).toEqual(
      withEntryKeys(old.egress),
    );
  });

  test("give no second problem for an entry that the Box network model rejects, and no route", () => {
    const text =
      '[egress.wide]\ndestinations = ["*.wide.example.com"]\n' +
      '[mcp.pathed]\ntype = "http"\ndestinations = ["docs.example.com/mcp"]\n';
    const egress = { wide: { destinations: ["*.wide.example.com"] } };
    const mcp = { pathed: { type: "http", destinations: ["docs.example.com/mcp"] } };

    const old = rendered("rejected entries");
    const { network, derived } = bothProfiles(project(), {
      text,
      egress,
      mcp,
      policy: "",
    });

    // The model gives one problem for each entry, where the entry is, and build stops.
    expect(
      network.failures.map(({ code, egressEntry, mcpEntry }) => [code, egressEntry ?? mcpEntry]),
    ).toEqual([
      ["EGRESS_WILDCARD_DESTINATION", "wide"],
      ["MCP_DESTINATION_NOT_ONE_HOST", "pathed"],
    ]);
    expect(derived.problems).toEqual([]);
    // The profile imports no @box/bedrock, so its Bedrock route keeps its name.
    expect(derived.profile.egress).toEqual(withEntryKeys(old.egress, false));
    expect(derived.profile.mcp).toBeUndefined();
    expect(old.mcp).toBeUndefined();
  });
});

describe("the gateway rule for a gateway of the project", () => {
  const TOOLS = {
    name: "tools",
    target: "egress-gateway-tools",
    variablePrefix: "AGENTCORE_GATEWAY_TOOLS",
    auth: "iam",
  } as const;
  const PROFILE_TEXT = 'packs = ["@box/base"]\n\n[profile]\nname = "demo"\n';
  const withGateways = (text: string) =>
    apply(parse(text) as TomlTable, { ...contextOf(text, []), projectGateways: [TOOLS] });

  test("adds an HTTP server under the gateway's name, to its host on the Runtime, through its target", () => {
    const result = withGateways(PROFILE_TEXT);

    expect(result.problems).toEqual([]);
    expect(serializeRuntimeProfile({ mcp: result.table.mcp as TomlTable })).toBe(
      "[mcp.tools]\n" +
        'type = "http"\n' +
        'destinations = [ "${{ inputs.gateways.tools.host }}" ]\n\n' +
        "[[mcp.tools.backends]]\n" +
        'url = "${{ inputs.gateway.url }}/egress-gateway-tools"\n\n' +
        "[mcp.tools.backends.auth]\n" +
        'ref = "aws://"\n\n' +
        "[mcp.tools.backends.auth.aws]\n" +
        'service = "bedrock-agentcore"\n' +
        'region = "${{ inputs.aws.region }}"\n\n',
    );
  });

  test("adds no server to the local profile's own tables when the project has no gateway", () => {
    const result = apply(parse(PROFILE_TEXT) as TomlTable, contextOf(PROFILE_TEXT, []));

    expect(result.table.mcp).toBeUndefined();
  });

  test("adds the server of a gateway whose name is a key of every object, such as constructor", () => {
    const named = { ...TOOLS, name: "constructor", target: "egress-gateway-constructor" };
    const result = apply(parse(PROFILE_TEXT) as TomlTable, {
      ...contextOf(PROFILE_TEXT, []),
      projectGateways: [named],
    });

    expect(result.problems).toEqual([]);
    expect(Object.keys(result.table.mcp as TomlTable)).toEqual(["constructor"]);
  });

  test("stops for an HTTP server of the local profile with the gateway's name that the policy denies", () => {
    const text = `${PROFILE_TEXT}\n[mcp.tools]\ntype = "http"\ndestinations = ["tools.example.com"]\n`;
    // The policy denies the server's host, so the server gets no route and no [mcp] entry.
    const denied = host("tools.example.com", server("tools", "tools.example.com"));
    const result = apply(parse(text) as TomlTable, {
      ...contextOf(text, [denied]),
      projectGateways: [TOOLS],
    });

    expect(result.problems.map(({ code, key }) => [code, key])).toEqual([
      ["RUNTIME_GATEWAY_SERVER_NAME_TAKEN", ["mcp", "tools"]],
    ]);
  });

  test("stops for a server of the local profile with the gateway's name", () => {
    const text = `${PROFILE_TEXT}\n[mcp.tools]\ncommand = ["/usr/bin/tools"]\n`;

    const result = withGateways(text);

    expect(result.problems).toEqual([
      {
        code: "RUNTIME_GATEWAY_SERVER_NAME_TAKEN",
        key: ["mcp", "tools"],
        reason:
          "[mcp.tools] has the name of the gateway 'tools' of this project. On AgentCore " +
          "Runtime, build adds the server [mcp.tools] so the agent can call that gateway. Rename " +
          "your server.",
        place: `${PROFILE}:6:1`,
      },
    ]);
  });
});

/** Whether the box on PATH has `box profile show --format json --full`. */
const boxPrintsJson = (() => {
  if (!Bun.which("box")) return false;
  const help = Bun.spawnSync(["box", "profile", "show", "--help"], { stderr: "ignore" }).stdout;
  return ["--format", "--full"].every((flag) => help.toString().includes(flag));
})();

describe("the box on PATH and the gateway rule", () => {
  test.skipIf(!boxPrintsJson)(
    "resolves the route of an [egress] entry with an env:// secret, with no value in the variable (skipped when the box on PATH has no --format json --full)",
    async () => {
      const text = [
        'packs = ["@box/base"]',
        "[profile]",
        'name = "gateway-rule-env-secret"',
        "[agent]",
        'command = ["/bin/sh"]',
        "[egress.github]",
        'destinations = ["api.github.com"]',
        'secret.ref = "env://GATEWAY_RULE_TEST_TOKEN"',
        'secret.inject = "header"',
      ].join("\n");
      const { table } = gateway(text, [
        host("api.github.com", entry("github", "api.github.com"), "egress-github"),
      ]);
      // The inputs that AgentCore Runtime gives box, as fixed values.
      const runtimeText = serializeRuntimeProfile(table)
        .replaceAll("${{ inputs.gateway.url }}", "https://gateway.example.com")
        .replaceAll("${{ inputs.aws.region }}", "us-east-1");
      const root = realpathSync(await mkdtemp(join(tmpdir(), "gateway-rule-box-")));
      try {
        // Box refuses a profile in a folder that the agent can write, but for its .box folder.
        await mkdir(join(root, ".box"));
        await writeFile(join(root, ".box", "profile.toml"), runtimeText);
        const env = { ...process.env };
        delete env.GATEWAY_RULE_TEST_TOKEN;
        const shown = Bun.spawnSync(
          ["box", "profile", "show", ".box/profile.toml", "--format", "json", "--full"],
          { cwd: root, env },
        );

        // Box refuses inject beside a backend. It reads no variable for a secret beside a backend,
        // and gives the agent a stand-in, as under agentcore dev.
        expect(shown.stderr.toString()).not.toContain("error");
        expect(shown.exitCode).toBe(0);
        const resolved = JSON.parse(shown.stdout.toString()) as {
          box_toml: { egress: Record<string, { secret?: { ref: string } }> };
        };
        expect(resolved.box_toml.egress.github?.secret?.ref).toBe("env://GATEWAY_RULE_TEST_TOKEN");
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
    120_000,
  );
});
