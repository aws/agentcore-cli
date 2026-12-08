import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, writeFile, rename } from "node:fs/promises";
import { join, resolve } from "node:path";
import { homedir, tmpdir } from "node:os";
import { promisify } from "node:util";
import {
  BedrockAgentCoreControlClient,
  GetHarnessCommand,
} from "@aws-sdk/client-bedrock-agentcore-control";

const execute = promisify(execFile);
export const region = process.env.AWS_REGION ?? "us-west-2";
export const modelId =
  process.env.AGENTCORE_HARNESS_MODEL ?? "us.anthropic.claude-haiku-4-5-20251001-v1:0";
export const model = { bedrockModelConfig: { modelId, maxTokens: 256, temperature: 0 } };
export const runId = `hp${Date.now().toString(36)}${randomUUID().slice(0, 6)}`;
export const work = resolve(process.env.AGENTCORE_HARNESS_EVIDENCE ?? join(tmpdir(), runId));
const ledgerPath = resolve(process.env.AGENTCORE_HARNESS_LEDGER ?? join(work, "ledger.json"));

type Resource = {
  kind:
    | "stack"
    | "harness"
    | "stack-resource"
    | "managed-runtime"
    | "managed-endpoint"
    | "log-group"
    | "cdk-template-object";
  id: string;
  parent?: string;
  deleted?: boolean;
};
const resources: Resource[] = [];
let sequence = 0;
let account = "";
let ledgerWrites = Promise.resolve();
let previousRuns: unknown[] = [];
let scenarioDeadline = Infinity;

function boundedTimeout(timeout: number): number {
  const remaining = scenarioDeadline - Date.now();
  if (remaining <= 0) throw new Error("Live scenario budget exhausted (30 minutes)");
  return Math.min(timeout, remaining);
}

export async function evidence(name: string, value: unknown): Promise<void> {
  await mkdir(work, { recursive: true });
  await writeFile(join(work, name), JSON.stringify(value, null, 2) + "\n");
}

function saveLedger(): Promise<void> {
  const contents = JSON.stringify(
    { runId, account, region, work, resources, previousRuns },
    null,
    2,
  );
  // Concurrent scenarios share one ledger, but never race the atomic replacement.
  const write = ledgerWrites.then(async () => {
    await mkdir(resolve(ledgerPath, ".."), { recursive: true });
    await writeFile(ledgerPath + ".tmp", contents);
    await rename(ledgerPath + ".tmp", ledgerPath);
  });
  ledgerWrites = write.catch(() => {});
  return write;
}

export async function record(resource: Resource): Promise<void> {
  if (!resources.some((r) => r.kind === resource.kind && r.id === resource.id))
    resources.push(resource);
  await saveLedger();
}

export async function aws<T = Record<string, unknown>>(args: string[]): Promise<T> {
  const result = await execute(
    "aws",
    [...args, "--region", region, "--output", "json", "--no-cli-pager"],
    {
      timeout: boundedTimeout(90_000),
      maxBuffer: 4 * 1024 * 1024,
      env: { ...process.env, AWS_MAX_ATTEMPTS: "2", AWS_PAGER: "" },
    },
  ).catch((error: Error & { stderr?: string }) => {
    // Cognito passwords/tokens must never appear in execFile's command-bearing error message.
    throw new Error(`${args[0]} ${args[1]}: ${error.stderr ?? error.name}`);
  });
  return (result.stdout.trim() ? JSON.parse(result.stdout) : {}) as T;
}

export async function cli<T = Record<string, unknown>>(
  args: string[],
  cwd = work,
  timeout = 240_000,
): Promise<T> {
  const [command, ...prefix] = (process.env.AGENTCORE_CLI_PATH ?? "").trim().split(/\s+/);
  if (command !== "node" || !prefix[0]?.endsWith("/dist/index.js")) {
    throw new Error(
      "Set AGENTCORE_CLI_PATH='node /absolute/path/to/dist/index.js' (built Node artifact)",
    );
  }
  const number = String(++sequence).padStart(3, "0");
  // Tokens, if supplied, must be file references rather than command-line secrets.
  const token = args.indexOf("--bearer-token");
  if (token !== -1 && !args[token + 1]?.startsWith("file://")) {
    throw new Error("The live runner only accepts file:// bearer tokens");
  }
  const commandArgs = [...prefix, ...args, "--region", region, "--json"];
  const cliSha256 = createHash("sha256")
    .update(await readFile(resolve(prefix[0]!, "..", "main.js")))
    .digest("hex");
  await evidence(`${number}-command.json`, { command, args: commandArgs, cwd, cliSha256 });
  try {
    const result = await execute(command, commandArgs, {
      cwd,
      timeout: boundedTimeout(timeout),
      maxBuffer: 8 * 1024 * 1024,
      env: {
        ...process.env,
        AWS_REGION: region,
        HOME: join(work, "home"),
        AWS_SHARED_CREDENTIALS_FILE:
          process.env.AWS_SHARED_CREDENTIALS_FILE ?? join(homedir(), ".aws", "credentials"),
        AWS_CONFIG_FILE: process.env.AWS_CONFIG_FILE ?? join(homedir(), ".aws", "config"),
        AGENTCORE_TELEMETRY_DISABLED: "1",
        FORCE_COLOR: "0",
        AWS_MAX_ATTEMPTS: "2",
      },
    });
    await evidence(`${number}-result.json`, result);
    return JSON.parse(result.stdout) as T;
  } catch (error) {
    const failure = error as Error & { stdout?: string; stderr?: string; code?: string };
    await evidence(`${number}-error.json`, {
      message: failure.message,
      stdout: failure.stdout,
      stderr: failure.stderr,
      code: failure.code,
    });
    throw error;
  } finally {
    if (args[0] === "deploy") await recordTemplateAssets(cwd);
  }
}

async function recordTemplateAssets(project: string): Promise<void> {
  const directory = join(project, "agentcore", "cdk", "cdk.out");
  let files: string[];
  try {
    files = await readdir(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  for (const file of files) {
    if (!file.endsWith(".assets.json")) continue;
    const manifest = JSON.parse(await readFile(join(directory, file), "utf8"));
    for (const asset of Object.values(manifest.files ?? {}) as {
      source: { path: string };
      destinations: Record<string, { bucketName: string; objectKey: string }>;
    }[]) {
      const owner = resources.find(
        (r) =>
          r.kind === "stack" &&
          r.id.includes(runId) &&
          asset.source.path === `${r.id}.template.json`,
      );
      if (!owner) continue;
      for (const destination of Object.values(asset.destinations))
        await record({
          kind: "cdk-template-object",
          id: `s3://${destination.bucketName}/${destination.objectKey}`,
          parent: owner.id,
        });
    }
  }
}

export async function poll<T>(
  operation: () => Promise<T | undefined>,
  label: string,
  timeout = 300_000,
): Promise<T> {
  const deadline = Date.now() + boundedTimeout(timeout);
  do {
    const result = await operation();
    if (result !== undefined) return result;
    await new Promise((r) => setTimeout(r, 3_000));
  } while (Date.now() < deadline);
  throw new Error(`Timed out: ${label}`);
}

export type Harness = {
  harnessId: string;
  harnessArn?: string;
  status: string;
  hooks?: unknown[];
  model?: unknown;
  tools?: unknown[];
  allowedTools?: string[];
  systemPrompt?: unknown[];
  maxTokens?: number;
  maxIterations?: number;
  timeoutSeconds?: number;
  environment?: { agentCoreRuntimeEnvironment?: { agentRuntimeId?: string } };
  environmentVariables?: Record<string, string>;
};

const control = new BedrockAgentCoreControlClient({ region, maxAttempts: 2 });

export async function ready(id: string): Promise<Harness> {
  return poll(
    async () => {
      // AWS CLI 2.38's older response model drops remoteMcp.outboundAuth. Read with the
      // same current SDK as the shipped CLI instead of mistaking that for service data loss.
      const { harness: state } = await control.send(new GetHarnessCommand({ harnessId: id }), {
        abortSignal: AbortSignal.timeout(boundedTimeout(90_000)),
      });
      if (!state?.harnessId || !state.status) throw new Error(`Missing harness state for ${id}`);
      if (state.status.endsWith("FAILED")) {
        throw new Error(JSON.stringify(state));
      }
      const runtime = state.environment?.agentCoreRuntimeEnvironment?.agentRuntimeId;
      if (runtime) await record({ kind: "managed-runtime", id: runtime, parent: id });
      if (!resources.some((r) => r.kind === "managed-endpoint" && r.parent === id)) {
        const result = await aws<{ endpoints: { arn: string }[] }>([
          "bedrock-agentcore-control",
          "list-harness-endpoints",
          "--harness-id",
          id,
        ]);
        for (const endpoint of result.endpoints) {
          await record({ kind: "managed-endpoint", id: endpoint.arn, parent: id });
        }
      }
      return state.status === "READY"
        ? { ...state, harnessId: state.harnessId, status: state.status }
        : undefined;
    },
    `harness ${id} READY`,
    600_000,
  );
}

export async function stackResources(stack: string): Promise<void> {
  const result = await aws<{
    StackResourceSummaries: { ResourceType: string; PhysicalResourceId?: string }[];
  }>(["cloudformation", "list-stack-resources", "--stack-name", stack]);
  for (const r of result.StackResourceSummaries) {
    if (r.PhysicalResourceId) {
      await record({ kind: "stack-resource", id: r.PhysicalResourceId, parent: stack });
    }
  }
}

export async function waitStack(stack: string): Promise<Record<string, string>> {
  return poll(
    async () => {
      await stackResources(stack);
      const state = await aws<{
        Stacks: { StackStatus: string; Outputs?: { OutputKey: string; OutputValue: string }[] }[];
      }>(["cloudformation", "describe-stacks", "--stack-name", stack]);
      const status = state.Stacks[0]!.StackStatus;
      if (status.includes("FAILED") || status.includes("ROLLBACK")) {
        await evidence(
          `${stack}-events.json`,
          await aws(["cloudformation", "describe-stack-events", "--stack-name", stack]),
        );
        throw new Error(`${stack}: ${status}`);
      }
      if (!status.endsWith("_COMPLETE")) return undefined;
      return Object.fromEntries(
        (state.Stacks[0]!.Outputs ?? []).map((o) => [o.OutputKey, o.OutputValue]),
      );
    },
    `${stack} complete`,
    600_000,
  );
}

export async function setup(): Promise<Record<string, string>> {
  await mkdir(work, { recursive: true });
  try {
    const previous = JSON.parse(await readFile(ledgerPath, "utf8"));
    const { previousRuns: history = [], ...run } = previous;
    previousRuns = [...history, run];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const identity = await aws<{ Account: string; Arn: string }>(["sts", "get-caller-identity"]);
  account = identity.Account;
  if (!process.env.AGENTCORE_HARNESS_ACCOUNT || account !== process.env.AGENTCORE_HARNESS_ACCOUNT) {
    throw new Error(`Explicit AGENTCORE_HARNESS_ACCOUNT must match caller ${account}`);
  }
  await evidence("identity.json", identity);
  const stack = `${runId}-targets`;
  const arn = (service: string, resource: string) =>
    `arn:aws:${service}:${region}:${account}:${resource}`;
  const getAtt = (name: string, attribute = "Arn") => ({ "Fn::GetAtt": [name, attribute] });
  const allow = (action: string | string[], resource: unknown) => ({
    Effect: "Allow",
    Action: action,
    Resource: resource,
  });
  const role = (service: string, statements: unknown[]) => ({
    Type: "AWS::IAM::Role",
    Properties: {
      AssumeRolePolicyDocument: {
        Version: "2012-10-17",
        Statement: [{ Effect: "Allow", Principal: { Service: service }, Action: "sts:AssumeRole" }],
      },
      Policies: [
        { PolicyName: "Parity", PolicyDocument: { Version: "2012-10-17", Statement: statements } },
      ],
    },
  });
  const template = {
    Resources: {
      Memory: {
        Type: "AWS::BedrockAgentCore::Memory",
        Properties: { Name: `${runId}_memory`, EventExpiryDuration: 3 },
      },
      UserPool: { Type: "AWS::Cognito::UserPool", Properties: { UserPoolName: `${runId}-jwt` } },
      UserPoolClient: {
        Type: "AWS::Cognito::UserPoolClient",
        Properties: {
          UserPoolId: { Ref: "UserPool" },
          GenerateSecret: false,
          ExplicitAuthFlows: ["ALLOW_USER_PASSWORD_AUTH", "ALLOW_REFRESH_TOKEN_AUTH"],
        },
      },
      Queue: {
        Type: "AWS::SQS::Queue",
        Properties: { QueueName: `${runId}-events`, MessageRetentionPeriod: 3600 },
      },
      Topic: { Type: "AWS::SNS::Topic", Properties: { TopicName: `${runId}-events` } },
      Bus: { Type: "AWS::Events::EventBus", Properties: { Name: `${runId}-events` } },
      Rule: {
        Type: "AWS::Events::Rule",
        Properties: {
          EventBusName: { Ref: "Bus" },
          EventPattern: { source: ["bedrock-agentcore.harness"] },
          Targets: [{ Arn: getAtt("Queue"), Id: "Audit" }],
        },
      },
      QueuePolicy: {
        Type: "AWS::SQS::QueuePolicy",
        Properties: {
          Queues: [{ Ref: "Queue" }],
          PolicyDocument: {
            Version: "2012-10-17",
            Statement: [
              {
                ...allow("sqs:SendMessage", getAtt("Queue")),
                Principal: { Service: "sns.amazonaws.com" },
                Condition: { ArnEquals: { "aws:SourceArn": { Ref: "Topic" } } },
              },
              {
                ...allow("sqs:SendMessage", getAtt("Queue")),
                Principal: { Service: "events.amazonaws.com" },
                Condition: { ArnEquals: { "aws:SourceArn": getAtt("Rule") } },
              },
            ],
          },
        },
      },
      Subscription: {
        Type: "AWS::SNS::Subscription",
        Properties: {
          TopicArn: { Ref: "Topic" },
          Protocol: "sqs",
          Endpoint: getAtt("Queue"),
        },
      },
      LambdaRole: role("lambda.amazonaws.com", [allow("sqs:SendMessage", getAtt("Queue"))]),
      Hook: {
        Type: "AWS::Lambda::Function",
        Properties: {
          FunctionName: `${runId}-hook`,
          Runtime: "python3.13",
          Handler: "index.handler",
          Timeout: 10,
          Role: getAtt("LambdaRole"),
          Environment: { Variables: { QUEUE: { Ref: "Queue" } } },
          Code: {
            ZipFile: [
              "import json, os, boto3",
              "sqs = boto3.client('sqs')",
              "def handler(event, context):",
              "    sqs.send_message(QueueUrl=os.environ['QUEUE'], MessageBody=json.dumps({'lambda':event}))",
              "    denied = event['name'].startswith('deny')",
              "    return {'decision': 'deny' if denied else 'allow', 'reason': 'parity-denied' if denied else 'parity-allowed'}",
            ].join("\n"),
          },
        },
      },
      HarnessRole: role("bedrock-agentcore.amazonaws.com", [
        allow(["ecr-public:GetAuthorizationToken", "sts:GetServiceBearerToken"], "*"),
        {
          ...allow("cloudwatch:PutMetricData", "*"),
          Condition: { StringEquals: { "cloudwatch:namespace": "bedrock-agentcore" } },
        },
        allow(
          [
            "bedrock-agentcore:CreateEvent",
            "bedrock-agentcore:ListEvents",
            "bedrock-agentcore:GetEvent",
            "bedrock-agentcore:RetrieveMemoryRecords",
          ],
          getAtt("Memory", "MemoryArn"),
        ),
        allow(
          ["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream"],
          ["arn:aws:bedrock:*::foundation-model/*", arn("bedrock", "inference-profile/*")],
        ),
        allow("lambda:InvokeFunction", getAtt("Hook")),
        allow("sns:Publish", { Ref: "Topic" }),
        allow("events:PutEvents", getAtt("Bus")),
        allow(
          [
            "logs:CreateLogGroup",
            "logs:CreateLogStream",
            "logs:PutLogEvents",
            "logs:DescribeLogStreams",
          ],
          arn("logs", "log-group:/aws/bedrock-agentcore/runtimes/*"),
        ),
        allow("logs:DescribeLogGroups", arn("logs", "log-group:*")),
        allow(
          [
            "bedrock-agentcore:GetWorkloadAccessToken",
            "bedrock-agentcore:GetWorkloadAccessTokenForJWT",
            "bedrock-agentcore:GetWorkloadAccessTokenForUserId",
          ],
          [
            arn("bedrock-agentcore", "workload-identity-directory/default"),
            arn(
              "bedrock-agentcore",
              `workload-identity-directory/default/workload-identity/harness_${runId}*`,
            ),
          ],
        ),
        allow(
          [
            "xray:PutTraceSegments",
            "xray:PutTelemetryRecords",
            "xray:GetSamplingRules",
            "xray:GetSamplingTargets",
          ],
          "*",
        ),
      ]),
    },
    Outputs: {
      MemoryArn: { Value: getAtt("Memory", "MemoryArn") },
      MemoryId: { Value: getAtt("Memory", "MemoryId") },
      UserPoolId: { Value: { Ref: "UserPool" } },
      UserPoolClientId: { Value: { Ref: "UserPoolClient" } },
      HookArn: { Value: getAtt("Hook") },
      RoleArn: { Value: getAtt("HarnessRole") },
      TopicArn: { Value: { Ref: "Topic" } },
      BusArn: { Value: getAtt("Bus") },
      QueueUrl: { Value: { Ref: "Queue" } },
    },
  };
  await evidence("targets-template.json", template);
  await aws([
    "cloudformation",
    "create-stack",
    "--stack-name",
    stack,
    "--template-body",
    `file://${join(work, "targets-template.json")}`,
    "--capabilities",
    "CAPABILITY_IAM",
    "--tags",
    `Key=TestRun,Value=${runId}`,
  ]);
  await record({ kind: "stack", id: stack });
  const outputs = await waitStack(stack);
  scenarioDeadline = Date.now() + 30 * 60_000;
  return outputs;
}

function redactTraceCredentials(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactTraceCredentials);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => {
        if (/access.?key|secret.?key|session.?token|authorization|bearer/i.test(key))
          return [key, "[REDACTED]"];
        if (key === "Document" && typeof item === "string") {
          return [key, JSON.stringify(redactTraceCredentials(JSON.parse(item)))];
        }
        return [key, redactTraceCredentials(item)];
      }),
    );
  }
  return value;
}

export async function retrieveTrace(
  traceId: string,
): Promise<{ destination: string; traces: unknown[] }> {
  const { Destination = "XRay" } = await aws<{ Destination?: string }>([
    "xray",
    "get-trace-segment-destination",
  ]);
  if (Destination !== "CloudWatchLogs") {
    const result = await aws<{ Traces?: unknown[] }>([
      "xray",
      "batch-get-traces",
      "--trace-ids",
      traceId,
    ]);
    return { destination: Destination, traces: (result.Traces ?? []).map(redactTraceCredentials) };
  }
  // Transaction Search stores spans in CloudWatch Logs; BatchGetTraces cannot retrieve them.
  const { RetrievalToken } = await aws<{ RetrievalToken: string }>([
    "xray",
    "start-trace-retrieval",
    "--trace-ids",
    traceId,
    "--start-time",
    String(Math.floor(Date.now() / 1000) - 900),
    "--end-time",
    String(Math.floor(Date.now() / 1000) + 5),
  ]);
  return poll(
    async () => {
      const result = await aws<{ RetrievalStatus: string; Traces?: unknown[] }>([
        "xray",
        "list-retrieved-traces",
        "--retrieval-token",
        RetrievalToken,
        "--trace-format",
        "XRAY",
      ]);
      if (result.RetrievalStatus === "FAILED") throw new Error("Trace retrieval failed");
      return result.RetrievalStatus === "COMPLETE"
        ? { destination: Destination, traces: (result.Traces ?? []).map(redactTraceCredentials) }
        : undefined;
    },
    "CloudWatch trace retrieval",
    30_000,
  );
}

export type HookPayload = {
  hookEventId: string;
  name: string;
  event: string;
  sessionId: string;
  context: Record<string, unknown>;
};
export const deliveries: { source: string; payload: HookPayload }[] = [];

export async function received(queue: string, sessionId: string, names: string[]) {
  return poll(
    async () => {
      const result = await aws<{ Messages?: { Body: string; ReceiptHandle: string }[] }>([
        "sqs",
        "receive-message",
        "--queue-url",
        queue,
        "--wait-time-seconds",
        "10",
        "--max-number-of-messages",
        "10",
      ]);
      for (const message of result.Messages ?? []) {
        const body = JSON.parse(message.Body);
        deliveries.push(
          body.lambda
            ? { source: "lambda", payload: body.lambda }
            : body.Message
              ? { source: "sns", payload: JSON.parse(body.Message) }
              : { source: "eventBridge", payload: body.detail },
        );
        await aws([
          "sqs",
          "delete-message",
          "--queue-url",
          queue,
          "--receipt-handle",
          message.ReceiptHandle,
        ]);
      }
      await evidence("deliveries.json", deliveries);
      const matching = deliveries.filter((d) => d.payload.sessionId === sessionId);
      return names.every((name) => matching.some((d) => d.payload.name === name))
        ? matching
        : undefined;
    },
    `independent hook delivery ${names.join(",")}`,
    120_000,
  );
}

function missing(error: unknown): boolean {
  return /ResourceNotFoundException|Stack with id .* does not exist|NonExistentQueue|NoSuchEntity/.test(
    String(error),
  );
}

export async function cleanup(): Promise<void> {
  scenarioDeadline = Infinity;
  if (resources.length) {
    const identity = await aws<{ Account: string }>(["sts", "get-caller-identity"]);
    if (identity.Account !== account)
      throw new Error("Refusing cleanup: AWS account changed since setup");
    await evidence("cleanup-identity.json", identity);
  }
  const failures: string[] = [];
  const initiated = new Set<string>();
  // Start independent workload deletes together, but keep shared fixture targets until afterward.
  await Promise.allSettled(
    resources
      .filter((r) => r.kind === "harness" || (r.kind === "stack" && r.id !== `${runId}-targets`))
      .map(async (r) => {
        await aws(
          r.kind === "harness"
            ? ["bedrock-agentcore-control", "delete-harness", "--harness-id", r.id]
            : ["cloudformation", "delete-stack", "--stack-name", r.id],
        );
        initiated.add(r.id);
      }),
  );
  // Only IDs recorded by this process can reach a delete call.
  for (const r of [...resources].reverse()) {
    if (
      r.deleted ||
      r.kind === "stack-resource" ||
      r.kind === "managed-runtime" ||
      r.kind === "managed-endpoint" ||
      r.kind === "cdk-template-object"
    )
      continue;
    try {
      if (r.kind === "harness") {
        if (!initiated.has(r.id))
          await aws(["bedrock-agentcore-control", "delete-harness", "--harness-id", r.id]).catch(
            (e) => {
              if (!missing(e)) throw e;
            },
          );
        await poll(async () => {
          try {
            await aws(["bedrock-agentcore-control", "get-harness", "--harness-id", r.id]);
          } catch (e) {
            if (missing(e)) return true;
            throw e;
          }
          return undefined;
        }, `delete harness ${r.id}`);
      } else if (r.kind === "stack") {
        if (!initiated.has(r.id))
          await aws(["cloudformation", "delete-stack", "--stack-name", r.id]).catch((e) => {
            if (!missing(e)) throw e;
          });
        await poll(
          async () => {
            try {
              const result = await aws<{ Stacks: { StackStatus: string }[] }>([
                "cloudformation",
                "describe-stacks",
                "--stack-name",
                r.id,
              ]);
              if (result.Stacks[0]?.StackStatus === "DELETE_COMPLETE") return true;
              if (result.Stacks[0]?.StackStatus === "DELETE_FAILED")
                throw new Error(`${r.id} DELETE_FAILED`);
            } catch (e) {
              if (missing(e)) return true;
              throw e;
            }
            return undefined;
          },
          `delete stack ${r.id}`,
          600_000,
        );
        for (const child of resources.filter((c) => c.parent === r.id)) child.deleted = true;
      } else {
        await aws(["logs", "delete-log-group", "--log-group-name", r.id]).catch((e) => {
          if (!missing(e)) throw e;
        });
      }
      r.deleted = true;
      await saveLedger();
    } catch (e) {
      failures.push(`${r.kind} ${r.id}: ${String(e)}`);
    }
  }
  for (const runtime of resources.filter((r) => r.kind === "managed-runtime")) {
    try {
      await poll(
        async () => {
          try {
            await aws([
              "bedrock-agentcore-control",
              "get-agent-runtime",
              "--agent-runtime-id",
              runtime.id,
            ]);
          } catch (e) {
            if (missing(e)) return true;
            throw e;
          }
          return undefined;
        },
        `managed runtime ${runtime.id} deleted`,
        300_000,
      );
      runtime.deleted = true;
      const groups = await aws<{ logGroups: { logGroupName: string }[] }>([
        "logs",
        "describe-log-groups",
        "--log-group-name-prefix",
        `/aws/bedrock-agentcore/runtimes/${runtime.id}`,
      ]);
      for (const group of groups.logGroups) {
        await record({ kind: "log-group", id: group.logGroupName, parent: runtime.id });
        await aws(["logs", "delete-log-group", "--log-group-name", group.logGroupName]);
        resources.find((r) => r.kind === "log-group" && r.id === group.logGroupName)!.deleted =
          true;
      }
      await saveLedger();
    } catch (e) {
      failures.push(`managed runtime ${runtime.id}: ${String(e)}`);
    }
  }
  for (const endpoint of resources.filter((r) => r.kind === "managed-endpoint")) {
    try {
      await aws([
        "bedrock-agentcore-control",
        "get-harness-endpoint",
        "--harness-id",
        endpoint.parent!,
        "--endpoint-name",
        endpoint.id.split("/").at(-1)!,
      ]);
      failures.push(`endpoint still exists: ${endpoint.id}`);
    } catch (e) {
      if (missing(e)) endpoint.deleted = true;
      else failures.push(`endpoint ${endpoint.id}: ${String(e)}`);
    }
  }
  await saveLedger();
  for (const asset of resources.filter((r) => r.kind === "cdk-template-object")) {
    try {
      if (!resources.some((r) => r.kind === "stack" && r.id === asset.parent && r.deleted)) {
        failures.push(`Retained template asset for an undeleted stack: ${asset.id}`);
        continue;
      }
      const url = new URL(asset.id);
      const bucket = url.hostname;
      const key = url.pathname.slice(1);
      const versions = async () => {
        const result = await aws<{
          Versions?: { Key: string; VersionId: string }[];
          DeleteMarkers?: { Key: string; VersionId: string }[];
        }>(["s3api", "list-object-versions", "--bucket", bucket, "--prefix", key]);
        return [...(result.Versions ?? []), ...(result.DeleteMarkers ?? [])].filter(
          (v) => v.Key === key,
        );
      };
      for (const version of await versions())
        await aws([
          "s3api",
          "delete-object",
          "--bucket",
          bucket,
          "--key",
          key,
          "--version-id",
          version.VersionId,
        ]);
      if ((await versions()).length) failures.push(`Retained template versions: ${asset.id}`);
      else asset.deleted = true;
      await saveLedger();
    } catch (error) {
      failures.push(`template asset ${asset.id}: ${String(error)}`);
    }
  }
  await writeFile(join(work, "bearer-token.txt"), "");
  await evidence("cleanup.json", { failures, resources });
  control.destroy();
  if (failures.length) throw new Error(`Cleanup incomplete:\n${failures.join("\n")}`);
}
