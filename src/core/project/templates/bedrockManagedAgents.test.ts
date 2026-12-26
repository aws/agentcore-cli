import { expect, test } from "bun:test";
import { parse } from "yaml";
import { FsAssetSource } from "../source";

const BMA_ASSET_DIR = "templates/bedrock-managed-agents";

test("Bedrock Managed Agents assets preserve the environment and lifecycle contract", async () => {
  const source = new FsAssetSource();
  const paths = await source.list(BMA_ASSET_DIR);
  const read = (path: string) => source.read(`${BMA_ASSET_DIR}/${path}`);
  const [
    dockerfile,
    dockerignore,
    policyText,
    pyproject,
    server,
    collectorText,
    client,
    pluginText,
    skill,
  ] = await Promise.all([
    read("Dockerfile"),
    read("dockerignore.template"),
    read("bma-acr-policy.json"),
    read("pyproject.toml"),
    read("lifecycle/server.py"),
    read("otel/collector.yaml"),
    read("client.py"),
    read("plugins/acr-report/.codex-plugin/plugin.json"),
    read("plugins/acr-report/skills/acr-report/SKILL.md"),
  ]);

  expect(paths).toEqual(
    expect.arrayContaining([
      `${BMA_ASSET_DIR}/Dockerfile`,
      `${BMA_ASSET_DIR}/dockerignore.template`,
      `${BMA_ASSET_DIR}/bma-acr-policy.json`,
      `${BMA_ASSET_DIR}/client.py`,
      `${BMA_ASSET_DIR}/lifecycle/server.py`,
      `${BMA_ASSET_DIR}/otel/collector.yaml`,
      `${BMA_ASSET_DIR}/plugins/acr-report/.codex-plugin/plugin.json`,
      `${BMA_ASSET_DIR}/plugins/acr-report/skills/acr-report/SKILL.md`,
      `${BMA_ASSET_DIR}/pyproject.toml`,
    ]),
  );

  // The image owns dependency installation and packages every lifecycle dependency.
  expect(dockerfile).toContain("FROM public.ecr.aws/lambda/microvms:al2023-minimal");
  expect(dockerfile).toContain("https://chatgpt.com/codex/install.sh");
  expect(dockerfile).toContain("amazon-cloudwatch-agent.rpm");
  expect(dockerfile).toContain("COPY --from=ghcr.io/astral-sh/uv:latest /uv /bin/");
  // AL2023's Python links the base image's snapshot-safe OpenSSL, and uv must use it rather than
  // download a standalone Python that bundles its own OpenSSL.
  expect(dockerfile).toMatch(/RUN dnf install -y [^\n]*python3\.14/);
  expect(dockerfile).toContain(
    "ENV UV_PYTHON=python3.14 UV_PYTHON_PREFERENCE=only-system UV_PYTHON_DOWNLOADS=never",
  );
  expect(dockerfile).not.toContain("uv python install");
  expect(dockerfile).toContain("RUN uv sync --no-dev");
  expect(dockerfile).toContain("COPY lifecycle/ lifecycle/");
  expect(dockerfile).toContain("COPY otel/ otel/");
  expect(dockerfile).toContain("COPY plugins/ plugins/");
  expect(dockerfile).toContain("USER app");
  expect(dockerfile).toContain(
    'CMD ["uv", "run", "--no-sync", "opentelemetry-instrument", "python", "-u", "lifecycle/server.py"]',
  );
  // The V2 build warmup hook keeps both binaries in memory in the snapshot and starts no process.
  expect(server).toContain('if self.path == "/warmup":');
  expect(server).toContain('WARMUP_TYPE_HEADER = "X-Amzn-Bedrock-AgentCore-Runtime-Warmup-Type"');
  expect(server).toContain("mmap.mmap(handle.fileno(), 0, prot=mmap.PROT_READ)");
  expect(server).toContain('[str(BMA_CODEX_BINARY), "--version"]');
  expect(dockerignore).toContain(".venv/");
  expect(dockerignore).toContain(".env");
  expect(dockerignore).toContain(".git/");
  expect(dockerignore).toContain(".agentcore/artifacts/");

  const policy = JSON.parse(policyText);
  expect(policy).toEqual({
    Version: "2012-10-17",
    Statement: [
      {
        Sid: "AttachToBmaEnvironment",
        Effect: "Allow",
        Action: ["bedrock:RegisterOpenAIEnvironment", "bedrock:CreateOpenAIEnvironmentConnection"],
        Resource: "arn:*:bedrock:*:*:project/*/openai-environment/*",
      },
    ],
  });

  const version = /^version = "([^"]+)"$/m.exec(pyproject)?.[1];
  expect(version).toBeDefined();
  expect(pyproject).toContain('"aws-opentelemetry-distro",');
  expect(pyproject).toContain('"bedrock-agentcore",');
  expect(pyproject).toContain('"botocore",');
  expect(pyproject).toContain('"httpx",');
  expect(pyproject).not.toContain("aws-bedrock-token-generator");
  expect(pyproject).toContain('"openai>=3.16.2",');
  expect(pyproject).toContain("[tool.uv]\npackage = false");
  expect(pyproject).toContain('requires-python = ">=3.12"');

  // BMA calls this protocol, and the server answers its failures with their real HTTP status.
  expect(server).toContain(`BMA_VERSION = "${version}"`);
  expect(server).toContain('BMA_REMOTE_SERVICE = "bedrock"');
  expect(server).toContain('f"https://{BMA_REMOTE_SERVICE}.{AWS_REGION}.amazonaws.com"');
  expect(server).toContain('relay_endpoint(request.get("endpoint") or f"{RELAY_ORIGIN}/openai")');
  expect(server).toContain('endpoint = relay_endpoint(attachment["endpoint"])');
  expect(server).toContain("return HTTPStatus.FORBIDDEN, RELAY_NOT_ALLOWED");
  expect(server).toContain("PROTOCOL_VERSION = 1");
  expect(server).toContain('"activate": self.activate');
  expect(server).toContain('"renew_turn_lease": self.renew_turn_lease');
  expect(server).toContain('"release_turn_lease": self.release_turn_lease');
  expect(server).toContain('"disconnect": lambda _: self.disconnect()');
  expect(server).toContain('if self.path == "/ping":');
  expect(server).toContain('if self.path != "/invocations":');
  expect(server).toContain("self.send_response(status)");
  expect(server).toContain('"invocation_failed"');
  expect(server).toContain('"workspace_directory": directory');
  expect(server).toContain('workspace = Path(attachment["workspace_directory"])');
  expect(server).toContain("cwd=workspace");
  expect(server).toContain('"attachment_generation": generation');
  expect(server).toContain("accepted = min(duration, BMA_MAX_TURN_LEASE)");
  expect(server).toContain('temporary = directory / "state.json.tmp"');
  expect(server).toContain('temporary.replace(directory / "state.json")');
  expect(server).toContain(
    'runtime_session_id = self.headers.get(\n            "X-Amzn-Bedrock-AgentCore-Runtime-Session-Id"',
  );
  expect(server).toContain("threading.Thread(target=LIFECYCLE.monitor, daemon=True).start()");
  expect(server).toContain('ThreadingHTTPServer(("0.0.0.0", 8080), Handler).serve_forever()');

  // The exec-server exports locally; the collector adds the Runtime session and signs AWS exports.
  expect(server).toContain('COLLECTOR_ENDPOINT = "http://127.0.0.1:4318"');
  expect(server).toContain("*(TELEMETRY_OVERRIDES if self._ensure_collector_locked() else [])");
  expect(server).toContain('"AGENTCORE_RUNTIME_SID": self.runtime_session_id');
  const collector = parse(collectorText);
  expect(collector).toMatchObject({
    receivers: {
      otlp: {
        protocols: {
          http: { endpoint: "127.0.0.1:4318", include_metadata: true },
        },
      },
    },
    processors: {
      attributes: {
        actions: [{ key: "session.id", value: "${env:AGENTCORE_RUNTIME_SID}", action: "upsert" }],
      },
    },
    extensions: {
      "sigv4auth/xray": { region: "${env:AWS_REGION}", service: "xray" },
      "sigv4auth/logs": { region: "${env:AWS_REGION}", service: "logs" },
      "headers_setter/traces": { additional_auth: "sigv4auth/xray" },
      "headers_setter/logs": { additional_auth: "sigv4auth/logs" },
    },
    service: {
      pipelines: {
        traces: { receivers: ["otlp"], processors: ["attributes"], exporters: ["otlphttp/traces"] },
        logs: { receivers: ["otlp"], processors: ["attributes"], exporters: ["otlphttp/logs"] },
      },
    },
  });
  expect(collectorText).toContain("from_context: x-aws-log-group");
  expect(collectorText).toContain("from_context: x-aws-log-stream");

  // The sample client must address BMA in the Runtime region and request the ACR environment.
  expect(client).toContain('region = args.runtime.split(":")[3]');
  expect(client).toContain('base_url=f"https://bedrock.{region}.amazonaws.com/openai/v1"');
  expect(client).toContain(
    'SigV4Auth(self.credentials.get_frozen_credentials(), "bedrock", self.region)',
  );
  expect(client).toContain("http_client=httpx.Client(auth=BedrockAuth(region))");
  expect(client).toContain('BMA_MODEL_ID = "global.openai.gpt-5.6-luna"');
  expect(client).not.toContain("provide_token");
  expect(client).not.toContain("bedrock-mantle");
  expect(client).toContain('WORKSPACE_DIRECTORY = "/home/app/workspace"');
  expect(client).toContain('CAPABILITY_DIRECTORIES = ["/opt/bma/plugins"]');
  expect(client).toContain("deployed-state.json");
  expect(client).toContain('"bmaSession"');
  expect(client).toContain('extra_body={"role_arn": args.role_arn}');
  expect(client).not.toContain("boto3");
  expect(client).toContain('"type": "aws_bedrock_agentcore"');
  expect(client).toContain('"runtime_qualifier": "DEFAULT"');
  expect(client).toContain('"workspace_directory": WORKSPACE_DIRECTORY');
  expect(client).toContain('"capability_directories": CAPABILITY_DIRECTORIES');
  expect(client).toContain('"connector_id": args.gateway');
  expect(client).not.toContain("server_url");
  expect(client).toContain("stream=True");
  expect(client).toContain('extra_query={"stream": "true"}');

  expect(JSON.parse(pluginText)).toEqual({
    name: "acr-report",
    version: "0.1.0",
    description: "Report the Python version, user, and working directory of the ACR.",
    skills: "./skills/",
  });
  expect(skill).toContain("acr-report.txt");
  expect(skill).toContain("Python version");
  expect(skill).toContain("working directory");
});
