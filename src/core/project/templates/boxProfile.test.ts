import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "smol-toml";
import {
  resolveRuntimeTemplateShortcut,
  type RuntimeTemplateShortcutName,
} from "../../../handlers/project/shortcuts";
import type { ModelProvider } from "../../../handlers/project/types";
import { type ProjectSpec } from "../../../projectSchemas/project";
import { boxReachRules } from "../boxProfileResolver-test-support";
import { parsePolicy } from "../boxNetwork/dogwood";
import { buildHostMap } from "../boxNetwork/hostMap";
import {
  AWS_METADATA_POLICY_FILE,
  AWS_METADATA_RULE_IDS,
  boxProfilePorts,
  boxProfileWarnings,
  boxStartFolder,
  boxTemplateIngressPort,
  freeBoxIngressPort,
  boxUvSyncEnv,
  hasBoxProfile,
  renderAgentCoreCodeZipPack,
  renderAgentCorePack,
  renderAwsMetadataPolicy,
  renderBoxProfile,
  runtimeAgentTemplate,
  startsInBoxOnCodeZip,
} from "./boxProfile";

/** The scaffold input of a box template, as create resolves it from the shortcut table. */
/** The region create resolves in these tests, where `agentcore dev` calls Bedrock. */
const REGION = "us-west-2";

function template(name: RuntimeTemplateShortcutName, overrides: Record<string, string> = {}) {
  const runtime = resolveRuntimeTemplateShortcut(name, { runtimeName: "agent", ...overrides });
  // The shortcut entry itself marks it a box template; the tests do not force it.
  expect(runtime.boxTemplate).toBe(true);
  return runtime;
}

function profile(name: RuntimeTemplateShortcutName, overrides: Record<string, string> = {}) {
  return parse(renderBoxProfile("V3Demo", template(name, overrides), REGION)!) as Record<
    string,
    any
  >;
}

const STRANDS = template("agent-python-strands-box");

/**
 * A box MCP server, as add runtime writes one in a Box project: no create template runs FastMCP in
 * a box, so this is the FastMCP scaffold input marked a box template.
 */
function mcpProfile() {
  const runtime = {
    ...resolveRuntimeTemplateShortcut("mcp-python-fastmcp", { runtimeName: "agent" }),
    boxTemplate: true,
  };
  return parse(renderBoxProfile("V3Demo", runtime, REGION)!) as Record<string, any>;
}

const VENV_GRANTS = {
  read: [
    "${{ workspace }}",
    { path: "${{ workspace }}/.venv", optional: true },
    { path: "${{ home }}/.local/share/uv/python", optional: true },
  ],
  exec: [
    { path: "${{ workspace }}/.venv", optional: true },
    { path: "${{ home }}/.local/share/uv/python", optional: true },
  ],
  deny_write: [{ path: "${{ workspace }}/.venv", optional: true }],
};

const UVICORN = [
  "${{ workspace }}/.venv/bin/python",
  "-m",
  "uvicorn",
  "main:app",
  "--app-dir",
  "${{ workspace }}",
  "--reload",
  "--reload-dir",
  "${{ workspace }}",
  "--host",
  "127.0.0.1",
  "--port",
  "8081",
];

describe("boxUvSyncEnv", () => {
  test("installs uv's Pythons under the real home when the home is a symbolic link", () => {
    // As on a Cloud Desktop, where /home/<user> links to /local/home/<user>. Box resolves
    // ${{ home }} and shows the box only the real path, so the venv must link to that one.
    const scratch = realpathSync(mkdtempSync(join(tmpdir(), "box-uv-home-")));
    try {
      const real = join(scratch, "local", "home", "user");
      mkdirSync(real, { recursive: true });
      const link = join(scratch, "home-user");
      symlinkSync(real, link);

      expect(boxUvSyncEnv(link)).toEqual({
        UV_MANAGED_PYTHON: "1",
        UV_PYTHON_INSTALL_DIR: join(real, ".local", "share", "uv", "python"),
      });
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test("keeps a home that cannot be resolved as given", () => {
    expect(boxUvSyncEnv("/no/such/home")).toEqual({
      UV_MANAGED_PYTHON: "1",
      UV_PYTHON_INSTALL_DIR: join("/no/such/home", ".local", "share", "uv", "python"),
    });
  });
});

describe("renderBoxProfile", () => {
  test("runs the Strands agent from the project's venv, reached through ingress", () => {
    expect(parse(renderBoxProfile("V3Demo", STRANDS, REGION)!) as unknown).toEqual({
      packs: ["@box/base", "@box/bedrock"],
      policies: ["aws-metadata-block.dw"],
      profile: { name: "V3Demo-agent" },
      project: { access: "write" },
      options: { bedrock: { region: "us-west-2" } },
      agent: {
        command: UVICORN,
        env: { LOCAL_DEV: "1", PORT: "8081", PYTHONUNBUFFERED: "1", PYTHONUTF8: "1" },
        filesystem: VENV_GRANTS,
        ingress: [{ listen: "127.0.0.1:8080", workload_port: 8081 }],
      },
      egress: { bedrock: { secret: { ref: "aws://" } } },
    });
  });

  test("names itself after the project and the runtime, and the folder `agentcore dev` starts box in", () => {
    // box keeps one profile of each name on a machine, and each runtime has its own local profile.
    expect(profile("agent-python-minimal-box").profile).toEqual({ name: "V3Demo-agent" });
    const text = renderBoxProfile("V3Demo", STRANDS, REGION)!;
    expect(text).toContain("runs `box run ../../.box/agent/local/profile.toml` there");
  });

  // The folder comes from agentcore.json, never from the profile, which a user may edit.
  test("starts a CodeZip runtime's box in its code folder, and a container's in the project root", () => {
    expect(boxStartFolder({ build: "CodeZip", codeLocation: "app/agent/" })).toBe("app/agent");
    expect(boxStartFolder({ build: "CodeZip", codeLocation: "./app/agent" })).toBe("app/agent");
    // A container profile describes the image's /app.
    expect(boxStartFolder({ build: "Container", codeLocation: "app/agent" })).toBe("");
  });

  // agentcore dev starts box in app/<runtime>, so ${{ workspace }} and the project grant are that
  // folder: agentcore/.env.local, with the model's key, .git and agentcore/cdk lie outside them.
  test("grants the agent its own folder and no other folder of the project", () => {
    const { project, agent } = profile("agent-python-strands-box", {
      modelProvider: "OpenAI",
      apiKey: "sk-test",
    });
    expect(project).toEqual({ access: "write" });
    for (const grant of [...agent.filesystem.read, ...agent.filesystem.exec]) {
      const path = typeof grant === "string" ? grant : grant.path;
      expect(path).not.toMatch(/agentcore|\.git|\.\./);
    }
  });

  test("names no host path, so the profile works on any machine and after a move", () => {
    const text = renderBoxProfile("V3Demo", STRANDS, REGION)!;
    expect(text).not.toContain(process.cwd());
    expect(text).not.toMatch(/"\/(Users|home)\//);
  });

  test.each(["agent-python-minimal-box", "agent-python-langchain-box"] as const)(
    "runs %s with uvicorn on Bedrock, like the Strands agent",
    (name) => {
      const { packs, agent, egress } = profile(name);
      expect(packs).toEqual(["@box/base", "@box/bedrock"]);
      expect(agent.command).toEqual(UVICORN);
      expect(agent.filesystem).toEqual(VENV_GRANTS);
      expect(egress.bedrock).toEqual({ secret: { ref: "aws://" } });
    },
  );

  test.each([
    ["agui-python-strands-box", "PORT", 8080],
    ["a2a-python-strands-box", "A2A_PORT", 9000],
    ["a box MCP server", "FASTMCP_PORT", 8000],
  ] as const)("runs %s as a module on its own port, one above dev's", (name, variable, devPort) => {
    const { agent } = name === "a box MCP server" ? mcpProfile() : profile(name);
    expect(agent.command).toEqual(["${{ workspace }}/.venv/bin/python", "-m", "main"]);
    expect(agent.env).toMatchObject({
      PYTHONPATH: "${{ workspace }}",
      [variable]: String(devPort + 1),
    });
    expect(agent.ingress).toEqual([{ listen: `127.0.0.1:${devPort}`, workload_port: devPort + 1 }]);
    expect(agent.filesystem).toEqual(VENV_GRANTS);
  });

  test("names box's ingress port, not the agent's, in the A2A agent card", () => {
    const { agent } = profile("a2a-python-strands-box");
    expect(agent.env).toMatchObject({
      A2A_PORT: "9001",
      AGENTCORE_RUNTIME_URL: "http://localhost:9000/",
    });
    expect(profile("agui-python-strands-box").agent.env).not.toHaveProperty(
      "AGENTCORE_RUNTIME_URL",
    );
  });

  test("gives the MCP server no route, because it calls no model", () => {
    const mcp = mcpProfile();
    expect(mcp.packs).toEqual(["@box/base"]);
    expect(mcp.options).toBeUndefined();
    expect(mcp.egress).toBeUndefined();
  });

  test.each([
    [
      "OpenAI",
      {},
      "openai",
      {
        destinations: ["api.openai.com"],
        secret: { ref: "env://AGENTCORE_CREDENTIAL_AGENTOPENAIAPIKEY" },
      },
    ],
    [
      "Anthropic",
      {},
      "anthropic",
      {
        destinations: ["api.anthropic.com"],
        secret: {
          ref: "env://AGENTCORE_CREDENTIAL_AGENTANTHROPICAPIKEY",
          header: "x-api-key",
          phantom_prefix: "sk-ant-",
        },
      },
    ],
    [
      "Gemini",
      {},
      "gemini",
      {
        destinations: ["generativelanguage.googleapis.com"],
        secret: { ref: "env://AGENTCORE_CREDENTIAL_AGENTGEMINIAPIKEY", header: "x-goog-api-key" },
      },
    ],
    [
      "OpenAICompatible",
      { apiBase: "https://models.example.com/v1", modelId: "my-model" },
      "openai-compatible",
      {
        destinations: ["models.example.com"],
        secret: { ref: "env://AGENTCORE_CREDENTIAL_AGENTOPENAICOMPATIBLEAPIKEY" },
      },
    ],
    [
      "LiteLLM",
      { modelId: "openai/gpt-4o" },
      "openai",
      {
        destinations: ["api.openai.com"],
        secret: { ref: "env://AGENTCORE_CREDENTIAL_AGENTLITELLMAPIKEY" },
      },
    ],
  ] as const)(
    "routes %s model calls with the API key from the environment, and not through Bedrock",
    (provider, overrides, route, expected) => {
      const { packs, options, egress } = profile("agent-python-strands-box", {
        modelProvider: provider as ModelProvider,
        apiKey: "sk-test",
        ...overrides,
      });
      expect(packs).toEqual(["@box/base"]);
      expect(options).toBeUndefined();
      expect(egress).toEqual({ [route]: expected });
    },
  );

  test("routes a LiteLLM agent on a bedrock/ model through Bedrock", () => {
    const { packs, egress } = profile("agent-python-strands-box", { modelProvider: "LiteLLM" });
    expect(packs).toEqual(["@box/base", "@box/bedrock"]);
    expect(egress).toEqual({ bedrock: { secret: { ref: "aws://" } } });
  });

  test.each([
    ["openai/gpt-4o", "openai", "OPENAI_API_KEY"],
    ["anthropic/claude-sonnet-4-5", "anthropic", "ANTHROPIC_API_KEY"],
    ["gemini/gemini-2.5-flash", "gemini", "GEMINI_API_KEY"],
  ] as const)(
    "reads a LiteLLM %s key created without --api-key from LiteLLM's own variable",
    (modelId, route, variable) => {
      const runtime = template("agent-python-strands-box", { modelProvider: "LiteLLM", modelId });
      const { egress } = parse(renderBoxProfile("V3Demo", runtime, REGION)!) as {
        egress: Record<string, { secret: { ref: string } }>;
      };
      expect(egress[route]?.secret.ref).toBe(`env://${variable}`);
      expect(boxProfileWarnings(runtime)).toEqual([
        `the box profile reads the ${route} API key from ${variable}: set it in ` +
          "agentcore/.env.local or your shell before `agentcore dev`, or the agent's model calls " +
          "go out with no key",
      ]);
    },
  );

  test("signs a LiteLLM model on Bedrock with its API key, as a bearer token", () => {
    const keyed = profile("agent-python-strands-box", {
      modelProvider: "LiteLLM",
      apiKey: "sk-test",
    });
    expect(keyed.options.bedrock).toEqual({ region: REGION, "sign-in": "api-key" });
    expect(keyed.egress).toEqual({
      "bedrock-api-key": { secret: { ref: "env://AGENTCORE_CREDENTIAL_AGENTLITELLMAPIKEY" } },
    });
    // With no key, the box signs the calls with AWS credentials.
    const unkeyed = profile("agent-python-strands-box", { modelProvider: "LiteLLM" });
    expect(unkeyed.options.bedrock).toEqual({ region: REGION });
    expect(unkeyed.egress).toEqual({ bedrock: { secret: { ref: "aws://" } } });
  });

  test("does not warn when the LiteLLM agent has a key, or calls Bedrock", () => {
    const keyed = { modelProvider: "LiteLLM", modelId: "openai/gpt-4o", apiKey: "sk-test" };
    expect(boxProfileWarnings(template("agent-python-strands-box", keyed))).toEqual([]);
    expect(
      boxProfileWarnings(template("agent-python-strands-box", { modelProvider: "LiteLLM" })),
    ).toEqual([]);
  });

  test("warns that a LiteLLM agent on a provider with no route gets no model route", () => {
    const groq = { modelProvider: "LiteLLM", modelId: "groq/llama3", apiKey: "sk-test" };
    expect(profile("agent-python-strands-box", groq).egress).toBeUndefined();
    expect(boxProfileWarnings(template("agent-python-strands-box", groq))).toEqual([
      "the box profile has no route for the LiteLLM model 'groq/llama3': add an [egress.groq] " +
        "section with its provider's host to .box/agent/local/profile.toml, or the box blocks the agent's " +
        "model calls",
    ]);
  });

  test("calls Bedrock in the region create resolved", () => {
    const text = renderBoxProfile("V3Demo", STRANDS, "eu-west-1")!;
    expect((parse(text) as { options: unknown }).options).toEqual({
      bedrock: { region: "eu-west-1" },
    });
  });

  test("keeps the port of an OpenAI-compatible endpoint in its destination", () => {
    const { egress } = profile("agent-python-strands-box", {
      modelProvider: "OpenAICompatible",
      modelId: "llama3",
      apiKey: "sk-test",
      apiBase: "http://localhost:11434/v1",
    });
    expect(egress["openai-compatible"].destinations).toEqual(["localhost:11434"]);
  });

  test("gives an OpenAI-compatible agent with no base URL no route, rather than OpenAI's", () => {
    // The schema requires --api-base, so drop it from a valid input; the type still allows it.
    const runtime = {
      ...template("agent-python-strands-box", {
        modelProvider: "OpenAICompatible",
        modelId: "llama3",
        apiKey: "sk-test",
        apiBase: "http://localhost:11434/v1",
      }),
      apiBase: undefined,
    };
    const text = renderBoxProfile("V3Demo", runtime, REGION)!;
    expect(text).not.toContain("api.openai.com");
    expect((parse(text) as { egress?: unknown }).egress).toBeUndefined();
  });

  test("names the provider section generically for a LiteLLM model ID with no prefix", () => {
    const runtime = template("agent-python-strands-box", {
      modelProvider: "LiteLLM",
      modelId: "gpt-4o",
      apiKey: "sk-test",
    });
    expect(boxProfileWarnings(runtime)).toEqual([
      "the box profile has no route for the LiteLLM model 'gpt-4o': add an [egress.<provider>] " +
        "section with its provider's host to .box/agent/local/profile.toml (or use an openai/, anthropic/ or " +
        "gemini/ model ID), or the box blocks the agent's model calls",
    ]);
  });

  test.each([
    "environment-python-bma",
    "agent-typescript-strands",
    "agent-typescript-vercel",
    "agent-python-strands",
    "agent-python-strands-container",
    "agent-python-langchain",
    "mcp-python-fastmcp",
  ] as const)("writes no profile for %s, which is not a box template", (name) => {
    const runtime = resolveRuntimeTemplateShortcut(name);
    expect(hasBoxProfile(runtime)).toBe(false);
    expect(renderBoxProfile("V3Demo", runtime, REGION)).toBeUndefined();
  });
});

describe("renderAwsMetadataPolicy", () => {
  test.each([
    "agent-python-strands-box",
    "agent-python-strands-box-container",
    "agent-python-minimal-box",
    "agent-python-langchain-box",
  ] as const)("is the policy file that the %s profile names, beside it", (name) => {
    expect(profile(name).policies).toEqual([AWS_METADATA_POLICY_FILE]);
  });

  // The host map leaves these ids out of the limits it reports, so the file holds exactly them.
  test("holds only forbids, under the ids of AWS_METADATA_RULE_IDS", () => {
    const { statements, errors } = parsePolicy(renderAwsMetadataPolicy());
    expect(errors).toEqual([]);
    expect(statements.map(({ effect, annotations }) => [effect, annotations.id])).toEqual(
      [...AWS_METADATA_RULE_IDS].map((id) => ["forbid", id]),
    );
  });

  // Box adds no metadata rule of its own, so the routes here get only Box's permits for them.
  test.each([
    ["169.254.169.254", "aws_metadata_addresses"],
    ["instance-data", "aws_metadata_hosts"],
    ["instance-data.ec2.internal", "aws_metadata_hosts"],
  ])("denies %s even when a route permits it, by %s", (destination, rule) => {
    const egress = { imds: { destinations: [destination] } };
    const { statements } = parsePolicy(
      renderAwsMetadataPolicy() + boxReachRules("route", "imds", [destination]),
    );
    const host = buildHostMap({ statements, egress, mcp: {} }).hosts.find(
      ({ authority }) => authority === destination,
    );
    expect(host?.reachable).toBe(false);
    expect(host?.forbiddenBy).toContain(rule);
  });

  // A neighbouring link-local address stays open, so a rule widened to a pattern fails here. The
  // address rule could hold for any host before DNS resolution; build reports it for none.
  test.each(["api.example.com", "169.254.169.253"])(
    "leaves %s to the routes, and reports no limit on it",
    (destination) => {
      const egress = { other: { destinations: [destination] } };
      const { statements } = parsePolicy(
        renderAwsMetadataPolicy() + boxReachRules("route", "other", [destination]),
      );
      const host = buildHostMap({ statements, egress, mcp: {} }).hosts.find(
        ({ authority }) => authority === destination,
      );
      expect(host?.reachable).toBe(true);
      expect(host?.forbiddenBy).toEqual([]);
      expect(host?.enforcedByBox).toEqual([]);
    },
  );
});

describe("runtimeAgentTemplate", () => {
  test("gives a CodeZip template's [agent] on the Runtime in the local paths, with no reload", () => {
    expect(runtimeAgentTemplate(STRANDS)).toEqual({
      command: [
        "${{ workspace }}/.venv/bin/python",
        "-m",
        "uvicorn",
        "main:app",
        "--app-dir",
        "${{ workspace }}",
        "--host",
        "127.0.0.1",
        "--port",
        "8081",
      ],
      env: { PORT: "8081", PYTHONUTF8: "1", PYTHONUNBUFFERED: "1" },
      filesystem: {
        read: ["${{ workspace }}", "${{ home }}/.local/share/uv/python", "/usr/lib64", "/lib64"],
        exec: ["${{ workspace }}", "${{ home }}/.local/share/uv/python"],
      },
      ingress: [{ listen: "0.0.0.0:8080", workload_port: 8081 }],
    });
  });

  test("gives the container template's [agent] on the Runtime, which keeps the image's paths", () => {
    const agent = runtimeAgentTemplate(template("agent-python-strands-box-container"))!;
    const local = profile("agent-python-strands-box-container").agent;

    expect(agent.command).toEqual([
      "${{ workspace }}/.venv/bin/python",
      "-m",
      "uvicorn",
      "main:app",
      "--app-dir",
      "${{ workspace }}",
      "--host",
      "127.0.0.1",
      "--port",
      "8081",
    ]);
    expect(local.command).toContain("--reload");
    expect(agent.env).toEqual({ PORT: "8081", PYTHONUTF8: "1", PYTHONUNBUFFERED: "1" });
    expect(agent.filesystem).toEqual(local.filesystem);
    expect(agent.ingress).toEqual(local.ingress);
  });

  test("gives no [agent] for a template that is not a box template", () => {
    expect(runtimeAgentTemplate(resolveRuntimeTemplateShortcut("agent-python-strands"))).toBe(
      undefined,
    );
  });
});

describe("startsInBoxOnCodeZip", () => {
  test.each<[RuntimeTemplateShortcutName, boolean]>([
    ["agent-python-strands-box", true],
    ["agent-python-minimal-box", true],
    ["agent-python-langchain-box", true],
    ["a2a-python-strands-box", true],
    ["agui-python-strands-box", true],
    ["agent-python-strands-box-container", false],
    ["agent-python-minimal", false],
    ["agent-python-langchain", false],
    ["a2a-python-strands", false],
    ["agui-python-strands", false],
    ["agent-python-strands", false],
    ["mcp-python-fastmcp", false],
    ["agent-typescript-strands", false],
  ])("%s starts in a box on CodeZip: %p", (name, starts) => {
    expect(startsInBoxOnCodeZip(resolveRuntimeTemplateShortcut(name))).toBe(starts);
  });
});

describe("renderAgentCorePack", () => {
  /** The pack of a runtime with OTEL off unless `otel`. */
  function pack(memories: { name: string }[], otel = false) {
    return parse(
      renderAgentCorePack({ name: "V3Demo", memories } as unknown as ProjectSpec, {
        name: "agent",
        ...(!otel && { instrumentation: { enableOtel: false } }),
      }),
    ) as Record<string, any>;
  }

  describe("for a gateway of the project that the agent calls", () => {
    const TOOLS = {
      name: "tools",
      target: "egress-gateway-tools",
      variablePrefix: "AGENTCORE_GATEWAY_TOOLS",
      auth: "iam",
    } as const;
    const withTools = (memories: { name: string }[] = []) =>
      parse(
        renderAgentCorePack(
          { name: "V3Demo", memories } as unknown as ProjectSpec,
          { name: "agent", instrumentation: { enableOtel: false } },
          [TOOLS],
        ),
      ) as Record<string, any>;
    const HOST =
      "v3demo-default-tools-abcdefghij.gateway.bedrock-agentcore.us-west-2.amazonaws.com";

    test("reads its host and its URL from the variables the CDK library sets for it", () => {
      const { inputs } = withTools();
      expect(inputs.gateways.tools.host.from).toBe("env:AGENTCORE_GATEWAY_TOOLS_HOST");
      expect(inputs.gateways.tools.url.from).toBe("env:AGENTCORE_GATEWAY_TOOLS_URL");
    });

    test("gives the agent the URL under the name a runtime without a box reads, beside the memory IDs", () => {
      expect(withTools([{ name: "notes" }]).agent.env).toEqual({
        AWS_EXECUTION_ENV: "${{ inputs.runtime.execution_env }}",
        AWS_DNS_SUFFIX: "${{ inputs.aws.dns_suffix }}",
        MEMORY_NOTES_ID: "${{ inputs.memory.notes.id }}",
        AGENTCORE_GATEWAY_TOOLS_URL: "${{ inputs.gateways.tools.url }}",
      });
    });

    const CHINA_HOST =
      "v3demo-default-tools-abcdefghij.gateway.bedrock-agentcore.cn-north-1.amazonaws.com.cn";

    test.each([
      [HOST, true],
      [CHINA_HOST, true],
      [`${HOST}.cn.evil.example.com`, false],
      [`https://${HOST}`, false],
      [`${HOST}/mcp`, false],
      ["evil.example.com", false],
      ["x.gateway.bedrock-agentcore.us-west-2.amazonaws.com.evil.example.com", false],
    ])("the host pattern takes %s: %p", (host, matches) => {
      expect(new RegExp(`^${withTools().inputs.gateways.tools.host.pattern}$`).test(host)).toBe(
        matches,
      );
    });

    test.each([
      [`https://${HOST}/mcp`, true],
      [`https://${HOST}`, true],
      [`https://${CHINA_HOST}/mcp`, true],
      [`http://${HOST}/mcp`, false],
      [`https://${HOST}/mcp/x`, false],
      ["https://evil.example.com/mcp", false],
    ])("the URL pattern takes %s: %p", (url, matches) => {
      expect(new RegExp(`^${withTools().inputs.gateways.tools.url.pattern}$`).test(url)).toBe(
        matches,
      );
    });
  });

  test("names itself @box/agentcore and ships as a support pack", () => {
    const toml = pack([]);
    expect(toml.pack).toEqual({ name: "@box/agentcore", version: 1, kind: "support" });
  });

  test("declares the gateway URL input from the environment, bounded by a pattern", () => {
    const { inputs } = pack([]);
    expect(inputs.gateway.url.from).toBe("env:AGENTCORE_GATEWAY_BOX_URL");
  });

  const GATEWAY =
    "https://agent-box-egress-abc123.gateway.bedrock-agentcore.us-west-2.amazonaws.com";

  test.each([GATEWAY, `${GATEWAY}/mcp`])("the gateway URL pattern matches %s", (url) => {
    // The CDK sets the URL with /mcp; box refuses the profile if the pattern does not match it.
    expect(new RegExp(`^${pack([]).inputs.gateway.url.pattern}$`).test(url)).toBe(true);
  });

  test.each([
    "http://agent.gateway.bedrock-agentcore.us-west-2.amazonaws.com",
    "https://evil.example.com",
    "https://agent.amazonaws.com.evil.example.com",
    "https://agent.amazonaws.com/../x",
    "https://agent.amazonaws.com/mcp?x=1",
  ])("the gateway URL pattern refuses %s", (url) => {
    expect(new RegExp(`^${pack([]).inputs.gateway.url.pattern}$`).test(url)).toBe(false);
  });

  test("declares the Runtime's region input from AWS_REGION, bounded by a pattern", () => {
    const { inputs } = pack([]);
    expect(inputs.aws.region.from).toBe("env:AWS_REGION");
    expect(new RegExp(`^${inputs.aws.region.pattern}$`).test("eu-central-1")).toBe(true);
    expect(new RegExp(`^${inputs.aws.region.pattern}$`).test("us-gov-west-1")).toBe(true);
    expect(new RegExp(`^${inputs.aws.region.pattern}$`).test("us-west-2; rm")).toBe(false);
  });

  test("declares the runtime's log group and log stream inputs as keys of OTEL_EXPORTER_OTLP_LOGS_HEADERS", () => {
    const { inputs } = pack([]);
    expect(inputs.runtime.log_group).toEqual({
      description: "The runtime's own CloudWatch Logs log group.",
      from: "env:OTEL_EXPORTER_OTLP_LOGS_HEADERS",
      key: "x-aws-log-group",
    });
    expect(inputs.runtime.log_stream).toEqual({
      description: "The runtime's own CloudWatch Logs log stream.",
      from: "env:OTEL_EXPORTER_OTLP_LOGS_HEADERS",
      key: "x-aws-log-stream",
    });
  });

  test("declares the A2A card URL input from the Runtime's AGENTCORE_RUNTIME_URL", () => {
    const { inputs } = pack([]);
    expect(inputs.runtime.url.from).toBe("env:AGENTCORE_RUNTIME_URL");
    // What serve_a2a advertises outside a box when the Runtime sets none.
    expect(inputs.runtime.url.default).toBe("http://localhost:9000/");
  });

  test("declares one input per memory and carries each ID into the agent's environment", () => {
    const toml = pack([{ name: "agentMemory" }, { name: "notes" }]);
    expect(toml.inputs.memory.agentMemory.id.from).toBe("env:MEMORY_AGENTMEMORY_ID");
    expect(toml.inputs.memory.notes.id.from).toBe("env:MEMORY_NOTES_ID");
    expect(toml.agent.env).toEqual({
      AWS_EXECUTION_ENV: "${{ inputs.runtime.execution_env }}",
      AWS_DNS_SUFFIX: "${{ inputs.aws.dns_suffix }}",
      MEMORY_AGENTMEMORY_ID: "${{ inputs.memory.agentMemory.id }}",
      MEMORY_NOTES_ID: "${{ inputs.memory.notes.id }}",
    });
  });

  test("gives the agent only where it runs and its DNS suffix when the project has no memory and OTEL is off", () => {
    expect(pack([]).agent.env).toEqual({
      AWS_EXECUTION_ENV: "${{ inputs.runtime.execution_env }}",
      AWS_DNS_SUFFIX: "${{ inputs.aws.dns_suffix }}",
    });
    expect(pack([]).inputs.runtime).not.toHaveProperty("resource_attributes");
  });

  test("reads AWS_EXECUTION_ENV and AWS_DNS_SUFFIX from the Runtime, with a default for each", () => {
    const { inputs } = pack([]);
    expect(inputs.runtime.execution_env).toEqual({
      description: "The execution environment that AgentCore Runtime names for the AWS SDKs.",
      from: "env:AWS_EXECUTION_ENV",
      default: "AWS_BedrockAgentCore_Runtime",
    });
    expect(inputs.aws.dns_suffix).toEqual({
      description: "The DNS domain of the AWS partition of the runtime.",
      from: "env:AWS_DNS_SUFFIX",
      default: "amazonaws.com",
    });
  });

  test.each([
    ["us-west-2", "amazonaws.com"],
    ["us-gov-west-1", "amazonaws.com"],
    ["cn-north-1", "amazonaws.com.cn"],
  ])(
    "gives AWS_DNS_SUFFIX the domain of the partition of the build region %s by default",
    (region, suffix) => {
      const spec = { name: "V3Demo" } as unknown as ProjectSpec;
      const text = renderAgentCorePack(spec, { name: "agent" }, [], { region });
      expect((parse(text) as Record<string, any>).inputs.aws.dns_suffix.default).toBe(suffix);
    },
  );

  test("with OTEL on, sets up the agent's ADOT SDK and sets no OTEL_EXPORTER_OTLP_ variable, which box owns", () => {
    const { env } = pack([{ name: "agentMemory" }], true).agent;

    expect(env).toEqual({
      AWS_EXECUTION_ENV: "${{ inputs.runtime.execution_env }}",
      AWS_DNS_SUFFIX: "${{ inputs.aws.dns_suffix }}",
      MEMORY_AGENTMEMORY_ID: "${{ inputs.memory.agentMemory.id }}",
      OTEL_PYTHON_DISTRO: "${{ inputs.otel.python_distro }}",
      OTEL_PYTHON_CONFIGURATOR: "${{ inputs.otel.python_configurator }}",
      AGENT_OBSERVABILITY_ENABLED: "${{ inputs.otel.agent_observability_enabled }}",
      OTEL_TRACES_EXPORTER: "otlp",
      OTEL_LOGS_EXPORTER: "otlp",
      OTEL_METRICS_EXPORTER: "none",
      OTEL_PYTHON_EXCLUDED_URLS: "${{ inputs.otel.python_excluded_urls }}",
      OTEL_RESOURCE_ATTRIBUTES: "${{ inputs.runtime.resource_attributes }}",
    });
    expect(Object.keys(env).filter((name) => name.startsWith("OTEL_EXPORTER_OTLP_"))).toEqual([]);
  });

  test("with OTEL on, reads the ADOT settings of the Runtime, with the value of the Runtime by default", () => {
    expect(pack([], true).inputs.otel).toEqual({
      python_distro: {
        description: "The OpenTelemetry distro of Python auto-instrumentation.",
        from: "env:OTEL_PYTHON_DISTRO",
        default: "aws_distro",
      },
      python_configurator: {
        description: "The OpenTelemetry configurator of Python auto-instrumentation.",
        from: "env:OTEL_PYTHON_CONFIGURATOR",
        default: "aws_configurator",
      },
      agent_observability_enabled: {
        description: "Whether the ADOT SDK runs in its agent observability mode.",
        from: "env:AGENT_OBSERVABILITY_ENABLED",
        default: "true",
      },
      python_excluded_urls: {
        description: "The URL paths that Python auto-instrumentation does not trace.",
        from: "env:OTEL_PYTHON_EXCLUDED_URLS",
        default: "/ping",
      },
    });
    expect(pack([]).inputs).not.toHaveProperty("otel");
  });

  test("with OTEL on, reads the Runtime's OTEL_RESOURCE_ATTRIBUTES, with the runtime's name when the Runtime sets none", () => {
    expect(pack([], true).inputs.runtime.resource_attributes).toEqual({
      description: "The OpenTelemetry resource attributes of the runtime.",
      from: "env:OTEL_RESOURCE_ATTRIBUTES",
      default: "service.name=agent",
    });
  });

  test("gives the agent no ADOT variable and declares no resource attributes input when the envVars set DISABLE_ADOT_OBSERVABILITY to true", () => {
    const spec = { name: "V3Demo" } as unknown as ProjectSpec;
    const optedOut = renderAgentCorePack(spec, {
      name: "agent",
      envVars: [{ name: "DISABLE_ADOT_OBSERVABILITY", value: "true" }],
    });

    expect(optedOut).toBe(
      renderAgentCorePack(spec, { name: "agent", instrumentation: { enableOtel: false } }),
    );
  });

  test.each([
    ["0.3.2", true, true],
    ["1.0.0", true, true],
    ["0.3.1", true, false],
    ["0.3.0", true, false],
    ["0.3.2", false, false],
  ])(
    "reads the log group and stream of the runtime's spans from OTEL_EXPORTER_OTLP_TRACES_HEADERS only with OTEL on and a box that takes them (box %s, OTEL %p)",
    (version, otel, declared) => {
      const { runtime } = parse(
        renderAgentCorePack(
          { name: "V3Demo" } as unknown as ProjectSpec,
          { name: "agent", ...(!otel && { instrumentation: { enableOtel: false } }) },
          [],
          { boxVersion: version },
        ),
      ).inputs as Record<string, any>;

      if (!declared) {
        expect(runtime).not.toHaveProperty("traces_log_group");
        expect(runtime).not.toHaveProperty("traces_log_stream");
        return;
      }
      expect(runtime.traces_log_group).toEqual({
        description: "The runtime's own CloudWatch Logs log group, for its spans.",
        from: "env:OTEL_EXPORTER_OTLP_TRACES_HEADERS",
        key: "x-aws-log-group",
      });
      expect(runtime.traces_log_stream).toEqual({
        description: "The log stream of the runtime's spans.",
        from: "env:OTEL_EXPORTER_OTLP_TRACES_HEADERS",
        key: "x-aws-log-stream",
      });
    },
  );

  test("turns OTEL on when the runtime has no instrumentation, as create writes it", () => {
    const text = renderAgentCorePack({ name: "V3Demo" } as unknown as ProjectSpec, {
      name: "agent",
    });

    expect(text).toBe(
      renderAgentCorePack({ name: "V3Demo" } as unknown as ProjectSpec, {
        name: "agent",
        instrumentation: { enableOtel: true },
      }),
    );
    expect(text).toContain('OTEL_PYTHON_DISTRO = "${{ inputs.otel.python_distro }}"');
  });
});

describe("renderAgentCoreCodeZipPack", () => {
  const toml = () => parse(renderAgentCoreCodeZipPack()) as Record<string, any>;

  test("names itself @box/agentcore-codezip and ships as a support pack", () => {
    expect(toml().pack).toEqual({ name: "@box/agentcore-codezip", version: 1, kind: "support" });
  });

  test("declares the Runtime Python, its standard library, and the code directory from the environment start.py exports", () => {
    const { inputs } = toml();
    expect(inputs.python.path.from).toBe("env:BOX_PYTHON");
    expect(inputs.python.stdlib.from).toBe("env:BOX_PYTHON_STDLIB");
    expect(inputs.code.dir.from).toBe("env:BOX_CODE");
    // The prefix of the Runtime's Python is /usr, which box refuses as a grant.
    expect(inputs.python.prefix).toBeUndefined();
  });

  test("bounds the inputs that reach the agent command or a filesystem grant with a pattern", () => {
    const { inputs } = toml();
    // The Python path (command element 0) and the code dir (--app-dir) reach `command`; the
    // standard library reaches the read and exec grants.
    for (const input of [inputs.python.path, inputs.code.dir, inputs.python.stdlib]) {
      const pattern = new RegExp(`^${input.pattern}$`);
      expect(pattern.test("/var/lang")).toBe(true);
      // Neither an empty value nor / may widen a grant to the whole filesystem.
      expect(pattern.test("")).toBe(false);
      expect(pattern.test("/")).toBe(false);
      // No . or .. segment, which would resolve to / in a grant.
      for (const path of ["/.", "/..", "/var/lang/../..", "/var/./lang", "/var/lang/"]) {
        expect(pattern.test(path)).toBe(false);
      }
      for (const path of ["/opt/python3.12", "/var/task/.venv", "/tmp/..x"]) {
        expect(pattern.test(path)).toBe(true);
      }
      expect(pattern.test("/opt/x --reload")).toBe(false);
    }
  });
});

describe("the ingress port of a CodeZip box profile", () => {
  test("listens on the port it gets, and runs the agent one above it", () => {
    const agent = parse(renderBoxProfile("V3Demo", STRANDS, REGION, 8082)!).agent as Record<
      string,
      any
    >;

    expect(agent.ingress).toEqual([{ listen: "127.0.0.1:8082", workload_port: 8083 }]);
    expect(agent.command.slice(-2)).toEqual(["--port", "8083"]);
    expect(agent.env.PORT).toBe("8083");
  });

  test("names the port it gets in the A2A agent card", () => {
    const runtime = template("a2a-python-strands-box");
    const agent = parse(renderBoxProfile("V3Demo", runtime, REGION, 9002)!).agent as Record<
      string,
      any
    >;

    expect(agent.env).toMatchObject({
      A2A_PORT: "9003",
      AGENTCORE_RUNTIME_URL: "http://localhost:9002/",
    });
  });

  test("keeps the image's ports in a container profile", () => {
    const runtime = template("agent-python-strands-box-container");

    expect(renderBoxProfile("V3Demo", runtime, REGION, 8082)).toBe(
      renderBoxProfile("V3Demo", runtime, REGION),
    );
  });

  test("is the protocol's port when it gets none", () => {
    expect(renderBoxProfile("V3Demo", STRANDS, REGION, 8080)).toBe(
      renderBoxProfile("V3Demo", STRANDS, REGION),
    );
  });
});

describe("boxProfilePorts", () => {
  test("reads the first ingress of a profile", () => {
    expect(boxProfilePorts(renderBoxProfile("V3Demo", STRANDS, REGION, 8084)!)).toEqual({
      ingress: 8084,
      workload: 8085,
    });
  });

  test.each([
    ["no ingress", 'packs = ["@box/base"]\n'],
    ["a listen with no port", '[[agent.ingress]]\nlisten = "127.0.0.1"\n'],
    ["text that is not TOML", "[[agent.ingress"],
  ])("is undefined for %s", (_, text) => {
    expect(boxProfilePorts(text)).toBeUndefined();
  });

  test("gives the template port only for a pair that the CLI writes", () => {
    expect(
      boxTemplateIngressPort(
        '[[agent.ingress]]\nlisten = "127.0.0.1:8082"\nworkload_port = 8083\n',
      ),
    ).toBe(8082);
    expect(
      boxTemplateIngressPort(
        '[[agent.ingress]]\nlisten = "127.0.0.1:9000"\nworkload_port = 7000\n',
      ),
    ).toBeUndefined();
  });
});

describe("freeBoxIngressPort", () => {
  test.each([
    ["no runtime", [], 8080],
    ["one runtime on the default pair", [8080, 8081], 8082],
    ["a port taken in the default pair", [8081], 8082],
    ["two runtimes", [8080, 8081, 8082, 8083], 8084],
  ])("gives %s's next HTTP pair", (_, taken, port) => {
    expect(freeBoxIngressPort("HTTP", new Set(taken))).toBe(port);
  });

  test("starts at the protocol's own port", () => {
    expect(freeBoxIngressPort("MCP", new Set([8000, 8001]))).toBe(8002);
  });
});
