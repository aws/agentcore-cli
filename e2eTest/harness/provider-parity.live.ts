import { expect, test } from "vitest";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parse, stringify } from "yaml";
import { ProviderLive } from "./provider-parity-test-support";

// Explicit control, not a fallback: preserve the unsupported mapping failure in the default case.
const withoutScopeMapping = process.env.AGENTCORE_PROVIDER_NO_ADVERTISED_SCOPE === "1";
// The fake credential is valid only at our owned compatible endpoint. No provider account is used.
test.skipIf(process.env.AGENTCORE_PROVIDER_PARITY !== "1")(
  `persistent OpenAI apiBase + JWT ${withoutScopeMapping ? "control (no advertisedScopeMapping)" : "advertisedScopeMapping"}, and Gemini config retention`,
  async () => {
    const live = new ProviderLive();
    await live.setup();
    try {
      const key = randomBytes(32).toString("hex");
      const keyHash = createHash("sha256").update(key).digest("hex");
      const [fixtureResult, providerResult] = await Promise.allSettled([
        live.fixture(keyHash),
        live.createProvider(key),
      ]);
      if (fixtureResult.status === "rejected") throw fixtureResult.reason;
      if (providerResult.status === "rejected") throw providerResult.reason;
      const targets = fixtureResult.value;
      const provider = providerResult.value;
      const artifact = process.env.AGENTCORE_CDK_PACKAGE;
      if (!artifact) throw new Error("Set AGENTCORE_CDK_PACKAGE to exact unpublished L3 tarball");
      await live.cli(
        ["create", "--name", live.run, "--template", "empty", "--skip-git"],
        live.work,
        300_000,
      );
      const cdk = join(live.project, "agentcore", "cdk");
      await live.command(
        "npm",
        ["install", resolve(artifact.replace(/^file:/, "")), "--no-audit", "--no-fund", "--json"],
        cdk,
        300_000,
      );
      const lock = JSON.parse(await readFile(join(cdk, "package-lock.json"), "utf8"));
      const bytes = await readFile(artifact.replace(/^file:/, ""));
      expect(lock.packages["node_modules/@aws/agentcore-cdk"].integrity).toBe(
        `sha512-${createHash("sha512").update(bytes).digest("base64")}`,
      );
      expect(lock.packages["node_modules/aws-cdk-lib"].version).toMatch(/^2\.278\./);
      expect(lock.packages["node_modules/aws-cdk"].version).toMatch(/^2\.1149\./);
      await live.evidence("l3-artifact.json", {
        artifact,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        l3: lock.packages["node_modules/@aws/agentcore-cdk"],
        cdkLib: lock.packages["node_modules/aws-cdk-lib"].version,
        cdkCli: lock.packages["node_modules/aws-cdk"].version,
      });
      await live.cli(["config", "transactionSearch", "false"]);
      const model = {
        modelId: "fixture",
        apiKeyArn: provider,
        apiBase: `${targets.Url}v1`,
        apiFormat: "chat_completions",
        maxTokens: 32,
        additionalParams: { metadata: { purpose: "parity" } },
      };
      const jwt = {
        discoveryUrl: `https://cognito-idp.${live.region}.amazonaws.com/${targets.Pool}/.well-known/openid-configuration`,
        allowedClients: [targets.Client],
        allowedScopes: ["aws.cognito.signin.user.admin"],
        ...(withoutScopeMapping
          ? {}
          : { advertisedScopeMapping: { "aws.cognito.signin.user.admin": "api/read" } }),
      };
      await live.cli([
        "add",
        "harness",
        "--name",
        "openai",
        "--model",
        JSON.stringify({ provider: "open_ai", ...model }),
        "--memory",
        '{"mode":"disabled"}',
      ]);
      const openaiPath = join(live.project, "app", "openai", "harness.yaml");
      const spec = parse(await readFile(openaiPath, "utf8"));
      spec.model = { openAiModelConfig: model };
      spec.authorizerConfiguration = { customJWTAuthorizer: jwt };
      spec.environment = {
        agentCoreRuntimeEnvironment: {
          lifecycleConfiguration: { idleRuntimeSessionTimeout: 60, maxLifetime: 600 },
        },
      };
      await writeFile(openaiPath, stringify(spec));
      const gemini = {
        modelId: "gemini-fixture-not-invoked",
        apiKeyArn: provider,
        maxTokens: 32,
        additionalParams: { labels: { purpose: "parity" } },
      };
      await live.cli([
        "add",
        "harness",
        "--name",
        "gemini",
        "--model",
        JSON.stringify({ provider: "gemini", ...gemini }),
        "--memory",
        '{"mode":"disabled"}',
      ]);
      const geminiPath = join(live.project, "app", "gemini", "harness.yaml");
      const geminiSpec = parse(await readFile(geminiPath, "utf8"));
      geminiSpec.model = { geminiModelConfig: gemini };
      geminiSpec.environment = spec.environment;
      await writeFile(geminiPath, stringify(geminiSpec));
      const projectPath = join(live.project, "agentcore", "agentcore.json");
      const project = JSON.parse(await readFile(projectPath, "utf8"));
      project.tags = { ...project.tags, "parity-run": live.run };
      await writeFile(projectPath, JSON.stringify(project, null, 2));
      const originalYaml = await readFile(openaiPath, "utf8");
      await live.record("stack", live.projectStack);
      await live.cli(["deploy", "--yes", "--skip-bootstrap"], live.project, 900_000);
      const resources = await live.inventory(live.projectStack);
      const harnesses = resources.filter(
        (r) => r.ResourceType === "AWS::BedrockAgentCore::Harness",
      );
      expect(harnesses).toHaveLength(2);
      type Harness = {
        harnessId: string;
        status: string;
        model: { openAiModelConfig?: unknown; geminiModelConfig?: unknown };
        authorizerConfiguration?: unknown;
        environment?: { agentCoreRuntimeEnvironment?: { agentRuntimeId?: string } };
      };
      let openai: Harness | undefined;
      for (const resource of harnesses) {
        const id = resource.PhysicalResourceId!.split("/").at(-1)!;
        const { harness } = await live.cli<{ harness: Harness }>(["harness", "get", "--id", id]);
        expect(harness.status).toBe("READY");
        const runtime = harness.environment?.agentCoreRuntimeEnvironment?.agentRuntimeId;
        if (runtime) await live.record("runtime", runtime, id);
        if (harness.model.openAiModelConfig) {
          expect(harness.model.openAiModelConfig).toMatchObject(model);
          expect(harness.authorizerConfiguration).toEqual({ customJWTAuthorizer: jwt });
          openai = harness;
        } else {
          expect(harness.model.geminiModelConfig).toMatchObject(gemini);
          await live.evidence("gemini-retention-passed.json", { harness, inferenceTested: false });
        }
      }
      expect(openai).toBeDefined();
      await live.evidence("persistent-openai-jwt-passed.json", openai);
      const tokens = await live.tokens(targets.Pool!, targets.Client!);
      const tokenFile = await live.privateFile("access-token.txt", tokens.AccessToken);
      type Result = {
        stopReason: string;
        sessionId: string;
        transcript: { kind: string; text?: string }[];
      };
      for (const delegated of [false, true]) {
        const result = await live.cli<Result>([
          ...(delegated
            ? ["invoke", "--harness", openai!.harnessId]
            : ["harness", "invoke", "--id", openai!.harnessId]),
          "--bearer-token",
          `file://${tokenFile}`,
          "--session-id",
          randomUUID(),
          "--messages",
          JSON.stringify([{ role: "user", content: [{ text: "Return the fixture marker." }] }]),
          "--system-prompt",
          "Return the fixture response.",
          "--tools",
          "[]",
          "--skills",
          "[]",
          "--allowed-tools-json",
          "[]",
          "--max-tokens",
          "32",
          "--max-iterations",
          "2",
          "--timeout-seconds",
          "60",
        ]);
        expect(result.stopReason).toBe("end_turn");
        expect(result.transcript.map((r) => r.text ?? "").join("")).toContain(`MODEL_${live.run}`);
        await live.evidence(
          delegated ? "delegated-invoke-passed.json" : "direct-invoke-passed.json",
          result,
        );
      }
      const deliveries = new Map<string, unknown>();
      const receipts = await live.poll(
        async () => {
          const result = await live.aws<{ Messages?: { MessageId: string; Body: string }[] }>([
            "sqs",
            "receive-message",
            "--queue-url",
            targets.Queue!,
            "--max-number-of-messages",
            "10",
            "--wait-time-seconds",
            "10",
            "--visibility-timeout",
            "30",
          ]);
          // SQS can redeliver; zero visibility even returned one MessageId ten times in a batch.
          for (const message of result.Messages ?? [])
            deliveries.set(message.MessageId, JSON.parse(message.Body));
          return deliveries.size >= 2 ? [...deliveries.values()] : undefined;
        },
        "independent OpenAI receipts",
        90_000,
      );
      for (const receipt of receipts)
        expect(receipt).toMatchObject({
          path: "/v1/chat/completions",
          keyHash,
          model: "fixture",
          metadata: { purpose: "parity" },
          stream: true,
        });
      await live.evidence("model-receipts-passed.json", receipts);
      const after = await live.cli<{ harness: Harness }>([
        "harness",
        "get",
        "--id",
        openai!.harnessId,
      ]);
      expect(after.harness.model).toEqual(openai!.model);
      expect(after.harness.authorizerConfiguration).toEqual(openai!.authorizerConfiguration);
      expect(await readFile(openaiPath, "utf8")).toBe(originalYaml);
      // A valid ID token has no scope claim. Capture only the response; never persist the token.
      const denied = await fetch(
        `https://bedrock-agentcore.${live.region}.amazonaws.com/harnesses/invoke?harnessArn=${encodeURIComponent(`arn:aws:bedrock-agentcore:${live.region}:${live.account}:harness/${openai!.harnessId}`)}`,
        {
          method: "POST",
          signal: AbortSignal.timeout(30_000),
          headers: {
            authorization: `Bearer ${tokens.IdToken}`,
            "content-type": "application/json",
            "X-Amzn-Bedrock-AgentCore-Runtime-Session-Id": randomUUID(),
          },
          body: JSON.stringify({
            messages: [{ role: "user", content: [{ text: "scope probe" }] }],
          }),
        },
      );
      const challenge = {
        status: denied.status,
        wwwAuthenticate: denied.headers.get("www-authenticate"),
        requestId: denied.headers.get("x-amzn-requestid"),
        errorType: denied.headers.get("x-amzn-errortype"),
        body: await denied.text(),
      };
      await live.evidence("insufficient-scope-challenge.json", challenge);
      // An ID token can fail before scope validation; report only what the challenge actually says.
      await live.evidence("summary.json", {
        openaiPersistent: true,
        jwtPersistent: true,
        advertisedScopeMappingConfigured: !withoutScopeMapping,
        directBearerInvoke: true,
        delegatedBearerInvoke: true,
        independentReceipts: receipts.length,
        geminiConfigRetention: true,
        geminiInference: false,
        negativeProbePassed: [401, 403].includes(challenge.status),
        advertisedScopeChallengeObserved: challenge.wwwAuthenticate?.includes("api/read") ?? false,
      });
      expect([401, 403]).toContain(challenge.status);
    } finally {
      await live.cleanup();
    }
  },
);
