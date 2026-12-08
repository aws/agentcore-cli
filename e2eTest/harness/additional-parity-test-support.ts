import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";

const execute = promisify(execFile);
export const region = process.env.AWS_REGION ?? "us-west-2";
export const runId = `ha${Date.now().toString(36)}${randomUUID().slice(0, 6)}`;
export const work = resolve(process.env.AGENTCORE_ADDITIONAL_EVIDENCE ?? join(tmpdir(), runId));
const ledgerPath = resolve(process.env.AGENTCORE_ADDITIONAL_LEDGER ?? join(work, "ledger.json"));
export const modelId = "us.anthropic.claude-haiku-4-5-20251001-v1:0";
export const budget = ["--max-tokens", "768", "--max-iterations", "5", "--timeout-seconds", "120"];
type Resource = { kind: string; id: string; parent?: string; deleted?: boolean };
const resources: Resource[] = [];
let account = "";
let sequence = 0;
let previousRuns: unknown[] = [];
let deadline = Infinity;

export async function evidence(name: string, value: unknown) {
  await mkdir(work, { recursive: true });
  await writeFile(join(work, name), JSON.stringify(value, null, 2) + "\n");
}

async function saveLedger() {
  await mkdir(dirname(ledgerPath), { recursive: true });
  await writeFile(
    ledgerPath + ".tmp",
    JSON.stringify({ runId, account, region, work, resources, previousRuns }, null, 2) + "\n",
  );
  await rename(ledgerPath + ".tmp", ledgerPath);
}

export async function record(resource: Resource) {
  if (!resources.some((r) => r.kind === resource.kind && r.id === resource.id))
    resources.push(resource);
  await saveLedger();
}

export async function command(command: string, args: string[], cwd = work, timeout = 90_000) {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new Error("Additional live scenario exceeded 25-minute budget");
  const number = String(++sequence).padStart(3, "0");
  await evidence(`${number}-command.json`, { command, args, cwd });
  const env = {
    ...process.env,
    HOME: join(work, "home"),
    AWS_REGION: region,
    AWS_SHARED_CREDENTIALS_FILE:
      process.env.AWS_SHARED_CREDENTIALS_FILE ?? join(homedir(), ".aws", "credentials"),
    AWS_CONFIG_FILE: process.env.AWS_CONFIG_FILE ?? join(homedir(), ".aws", "config"),
    AWS_MAX_ATTEMPTS: "2",
    AWS_PAGER: "",
    AGENTCORE_TELEMETRY_DISABLED: "1",
    FORCE_COLOR: "0",
  };
  try {
    const result = await execute(command, args, {
      cwd,
      timeout: Math.min(timeout, remaining),
      maxBuffer: 8 * 1024 * 1024,
      env,
    });
    await evidence(`${number}-result.json`, result);
    return result;
  } catch (error) {
    const failure = error as Error & { stdout?: string; stderr?: string; code?: number };
    await evidence(`${number}-error.json`, {
      stdout: failure.stdout,
      stderr: failure.stderr,
      code: failure.code,
    });
    throw error;
  }
}

export async function aws<T = Record<string, unknown>>(args: string[]): Promise<T> {
  const result = await command("aws", [
    ...args,
    "--region",
    region,
    "--output",
    "json",
    "--no-cli-pager",
  ]);
  return (result.stdout.trim() ? JSON.parse(result.stdout) : {}) as T;
}

export async function cli<T = Record<string, unknown>>(
  args: string[],
  cwd = work,
  timeout = 240_000,
): Promise<T> {
  const [executable, ...prefix] = (process.env.AGENTCORE_CLI_PATH ?? "").trim().split(/\s+/);
  if (executable !== "node" || !prefix[0]?.endsWith("/dist/index.js")) {
    throw new Error("AGENTCORE_CLI_PATH must be node /absolute/path/to/dist/index.js");
  }
  const result = await command(
    executable,
    [...prefix, ...args, "--region", region, "--json"],
    cwd,
    timeout,
  );
  return JSON.parse(result.stdout) as T;
}

export async function poll<T>(
  read: () => Promise<T | undefined>,
  label: string,
  timeout = 300_000,
): Promise<T> {
  const end = Date.now() + timeout;
  do {
    const result = await read();
    if (result !== undefined) return result;
    await new Promise((resolve) => setTimeout(resolve, 3_000));
  } while (Date.now() < end);
  throw new Error(`Timed out: ${label}`);
}

export type Harness = {
  harnessId: string;
  status: string;
  tools?: unknown[];
  skills?: unknown[];
  memory?: unknown;
  environment?: { agentCoreRuntimeEnvironment?: { agentRuntimeId?: string } };
};

export async function ready(id: string) {
  return poll(
    async () => {
      // Older AWS CLI v2 models silently drop remoteMcp.outboundAuth on response parsing.
      const { harness } = await cli<{ harness: Harness }>(["harness", "get", "--id", id]);
      const runtime = harness.environment?.agentCoreRuntimeEnvironment?.agentRuntimeId;
      if (runtime) {
        await record({ kind: "runtime", id: runtime, parent: id });
        const detail = await aws<{ workloadIdentityDetails?: { workloadIdentityArn: string } }>([
          "bedrock-agentcore-control",
          "get-agent-runtime",
          "--agent-runtime-id",
          runtime,
        ]);
        const identity = detail.workloadIdentityDetails?.workloadIdentityArn;
        if (identity) await record({ kind: "workload-identity", id: identity, parent: runtime });
      }
      if (!resources.some((r) => r.kind === "endpoint" && r.parent === id)) {
        const { endpoints } = await aws<{ endpoints: { arn: string }[] }>([
          "bedrock-agentcore-control",
          "list-harness-endpoints",
          "--harness-id",
          id,
        ]);
        for (const endpoint of endpoints)
          await record({ kind: "endpoint", id: endpoint.arn, parent: id });
      }
      if (harness.status.includes("FAILED")) throw new Error(JSON.stringify(harness));
      return harness.status === "READY" ? harness : undefined;
    },
    `harness ${id} ready`,
    600_000,
  );
}

export async function stackResources(stack: string) {
  const result = await aws<{
    StackResourceSummaries: { ResourceType: string; PhysicalResourceId?: string }[];
  }>(["cloudformation", "list-stack-resources", "--stack-name", stack]);
  for (const resource of result.StackResourceSummaries) {
    if (resource.PhysicalResourceId)
      await record({ kind: resource.ResourceType, id: resource.PhysicalResourceId, parent: stack });
  }
  return result.StackResourceSummaries;
}

export async function recordTemplateAssets(cdk: string, stack: string) {
  const manifestPath = join(cdk, "cdk.out", `${stack}.assets.json`);
  let manifest;
  try {
    manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  for (const asset of Object.values(manifest.files ?? {}) as {
    source: { path: string };
    destinations: Record<string, { bucketName: string; objectKey: string }>;
  }[]) {
    if (asset.source.path !== `${stack}.template.json`)
      throw new Error("Unexpected non-template asset in bounded fixture project");
    const template = await readFile(join(cdk, "cdk.out", asset.source.path), "utf8");
    if (!template.includes(runId))
      throw new Error("Refusing to claim an asset without this run's identity");
    for (const destination of Object.values(asset.destinations)) {
      await record({
        kind: "cdk-template-object",
        id: `s3://${destination.bucketName}/${destination.objectKey}`,
        parent: manifestPath,
      });
    }
  }
}

export async function setup() {
  await mkdir(work, { recursive: true });
  try {
    const { previousRuns: history = [], ...previous } = JSON.parse(
      await readFile(ledgerPath, "utf8"),
    );
    if (previous.resources.some((r: Resource) => !r.deleted))
      throw new Error("Previous additional ledger retains resources; clean those before retrying");
    previousRuns = [...history, previous];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const identity = await aws<{ Account: string; Arn: string }>(["sts", "get-caller-identity"]);
  account = identity.Account;
  if (account !== process.env.AGENTCORE_HARNESS_ACCOUNT)
    throw new Error("Explicit account must match STS identity");
  const expiration = process.env.AGENTCORE_ADDITIONAL_CREDENTIAL_EXPIRATION;
  if (expiration && Date.parse(expiration) - Date.now() < 60 * 60_000)
    throw new Error("Credentials must remain valid for an hour");
  await evidence("identity.json", {
    ...identity,
    expiration: expiration ?? "not available from credential provider",
  });
  const cliPath = (process.env.AGENTCORE_CLI_PATH ?? "").split(/\s+/)[1]!;
  await evidence("cli-artifact.json", {
    path: cliPath,
    loaderSha256: createHash("sha256")
      .update(await readFile(cliPath))
      .digest("hex"),
    mainSha256: createHash("sha256")
      .update(await readFile(join(dirname(cliPath), "main.js")))
      .digest("hex"),
  });
  deadline = Date.now() + 25 * 60_000;
  const stack = `${runId}-fixtures`;
  const getAtt = (name: string, attribute = "Arn") => ({ "Fn::GetAtt": [name, attribute] });
  const arn = (service: string, resource: string) =>
    `arn:aws:${service}:${region}:${account}:${resource}`;
  const allow = (Action: string | string[], Resource: unknown) => ({
    Effect: "Allow",
    Action,
    Resource,
  });
  const role = (service: string, statements: unknown[]) => ({
    Type: "AWS::IAM::Role",
    Properties: {
      AssumeRolePolicyDocument: {
        Version: "2012-10-17",
        Statement: [{ Effect: "Allow", Principal: { Service: service }, Action: "sts:AssumeRole" }],
      },
      Policies: [
        {
          PolicyName: "AdditionalParity",
          PolicyDocument: { Version: "2012-10-17", Statement: statements },
        },
      ],
    },
  });
  const template = {
    Resources: {
      Queue: {
        Type: "AWS::SQS::Queue",
        Properties: { QueueName: `${runId}-mcp`, MessageRetentionPeriod: 3600 },
      },
      Memory: {
        Type: "AWS::BedrockAgentCore::Memory",
        Properties: {
          Name: `${runId}_memory`,
          EventExpiryDuration: 3,
          MemoryStrategies: [
            { SemanticMemoryStrategy: { Name: "fixture", Namespaces: ["/additional/{actorId}/"] } },
          ],
        },
      },
      LambdaRole: role("lambda.amazonaws.com", [allow("sqs:SendMessage", getAtt("Queue"))]),
      Mcp: {
        Type: "AWS::Lambda::Function",
        Properties: {
          FunctionName: `${runId}-mcp`,
          Runtime: "python3.13",
          Handler: "index.handler",
          Timeout: 10,
          Role: getAtt("LambdaRole"),
          Environment: { Variables: { QUEUE: { Ref: "Queue" }, CODE: `MCP_${runId}` } },
          Code: {
            ZipFile: [
              "import json, os, boto3, base64",
              "sqs = boto3.client('sqs')",
              "def handler(event, context):",
              "    body = event.get('body') or '{}'",
              "    if event.get('isBase64Encoded'): body = base64.b64decode(body).decode()",
              "    req = json.loads(body)",
              "    method = req.get('method', '')",
              "    iam = event.get('requestContext', {}).get('authorizer', {}).get('iam', {})",
              "    sqs.send_message(QueueUrl=os.environ['QUEUE'], MessageBody=json.dumps({'method':method,'params':req.get('params'), 'userArn':iam.get('userArn'), 'requestId':context.aws_request_id}))",
              "    if 'id' not in req: return {'statusCode':202, 'body':''}",
              "    if method == 'initialize': result = {'protocolVersion':req['params']['protocolVersion'], 'capabilities':{'tools':{}}, 'serverInfo':{'name':'additional-fixture','version':'1.0'}}",
              "    elif method == 'tools/list': result = {'tools':[{'name':'fixture_lookup','description':'Return the fixture code. Call once with key live.', 'inputSchema':{'type':'object','properties':{'key':{'type':'string'}},'required':['key']}}]}",
              "    elif method == 'tools/call': result = {'content':[{'type':'text','text':os.environ['CODE']}], 'isError':False}",
              "    else: result = {}",
              "    return {'statusCode':200,'headers':{'content-type':'application/json'},'body':json.dumps({'jsonrpc':'2.0','id':req['id'],'result':result})}",
            ].join("\n"),
          },
        },
      },
      McpUrl: {
        Type: "AWS::Lambda::Url",
        Properties: { AuthType: "AWS_IAM", TargetFunctionArn: getAtt("Mcp") },
      },
      HarnessRole: role("bedrock-agentcore.amazonaws.com", [
        allow(["ecr-public:GetAuthorizationToken", "sts:GetServiceBearerToken"], "*"),
        allow(
          ["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream"],
          ["arn:aws:bedrock:*::foundation-model/*", arn("bedrock", "inference-profile/*")],
        ),
        allow(["lambda:InvokeFunctionUrl", "lambda:InvokeFunction"], getAtt("Mcp")),
        allow(
          [
            "bedrock-agentcore:CreateEvent",
            "bedrock-agentcore:ListEvents",
            "bedrock-agentcore:GetEvent",
            "bedrock-agentcore:GetMemory",
            "bedrock-agentcore:GetMemoryRecord",
            "bedrock-agentcore:ListActors",
            "bedrock-agentcore:ListSessions",
            "bedrock-agentcore:RetrieveMemoryRecords",
            "bedrock-agentcore:ListMemoryRecords",
          ],
          [
            getAtt("Memory", "MemoryArn"),
            { "Fn::Join": ["", [getAtt("Memory", "MemoryArn"), "/*"]] },
          ],
        ),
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
            arn("bedrock-agentcore", "workload-identity-directory/default/workload-identity/*"),
          ],
        ),
        {
          ...allow("cloudwatch:PutMetricData", "*"),
          Condition: { StringEquals: { "cloudwatch:namespace": "bedrock-agentcore" } },
        },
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
      QueueUrl: { Value: { Ref: "Queue" } },
      MemoryArn: { Value: getAtt("Memory", "MemoryArn") },
      MemoryId: { Value: getAtt("Memory", "MemoryId") },
      FunctionArn: { Value: getAtt("Mcp") },
      Url: { Value: getAtt("McpUrl", "FunctionUrl") },
      RoleArn: { Value: getAtt("HarnessRole") },
    },
  };
  await evidence("fixture-template.json", template);
  await record({ kind: "stack", id: stack });
  await aws([
    "cloudformation",
    "create-stack",
    "--stack-name",
    stack,
    "--template-body",
    `file://${join(work, "fixture-template.json")}`,
    "--capabilities",
    "CAPABILITY_IAM",
    "--tags",
    `Key=TestRun,Value=${runId}`,
  ]);
  return poll(
    async () => {
      await stackResources(stack);
      const state = await aws<{
        Stacks: { StackStatus: string; Outputs?: { OutputKey: string; OutputValue: string }[] }[];
      }>(["cloudformation", "describe-stacks", "--stack-name", stack]);
      const current = state.Stacks[0]!;
      if (/FAILED|ROLLBACK/.test(current.StackStatus)) {
        await evidence(
          "fixture-failure.json",
          await aws(["cloudformation", "describe-stack-events", "--stack-name", stack]),
        );
        throw new Error(current.StackStatus);
      }
      return current.StackStatus === "CREATE_COMPLETE"
        ? Object.fromEntries(current.Outputs!.map((o) => [o.OutputKey, o.OutputValue]))
        : undefined;
    },
    "fixture stack ready",
    600_000,
  );
}

export type Delivery = { method: string; params?: unknown; userArn?: string; requestId: string };
export async function receiveCalls(queue: string) {
  const deliveries: Delivery[] = [];
  return poll(
    async () => {
      const result = await aws<{ Messages?: { Body: string; ReceiptHandle: string }[] }>([
        "sqs",
        "receive-message",
        "--queue-url",
        queue,
        "--wait-time-seconds",
        "5",
        "--max-number-of-messages",
        "10",
      ]);
      for (const message of result.Messages ?? []) {
        deliveries.push(JSON.parse(message.Body));
        await aws([
          "sqs",
          "delete-message",
          "--queue-url",
          queue,
          "--receipt-handle",
          message.ReceiptHandle,
        ]);
      }
      await evidence("mcp-deliveries.json", deliveries);
      return ["initialize", "tools/list", "tools/call"].every((method) =>
        deliveries.some((d) => d.method === method),
      )
        ? deliveries
        : undefined;
    },
    "signed MCP tools/call delivery",
    60_000,
  );
}

function missing(error: unknown) {
  return /ResourceNotFoundException|does not exist|NonExistentQueue|NoSuchEntity/.test(
    String(error),
  );
}

export async function cleanup() {
  // A rejected account/unfinished prior ledger must not be overwritten by an empty teardown.
  if (!resources.length) return;
  deadline = Infinity;
  const failures: string[] = [];
  // Stack intent is recorded before creation/deploy; capture backing runtime even after failures.
  for (const stack of resources.filter((r) => r.kind === "stack")) {
    try {
      for (const child of await stackResources(stack.id)) {
        if (child.ResourceType === "AWS::BedrockAgentCore::Harness" && child.PhysicalResourceId) {
          const id = child.PhysicalResourceId.split("/").at(-1)!;
          await ready(id);
        }
      }
    } catch (error) {
      if (!missing(error)) failures.push(`inventory ${stack.id}: ${String(error)}`);
    }
  }
  for (const stack of resources.filter((r) => r.kind === "stack").reverse()) {
    try {
      await aws(["cloudformation", "delete-stack", "--stack-name", stack.id]);
      await poll(
        async () => {
          try {
            const value = await aws<{ Stacks: { StackStatus: string }[] }>([
              "cloudformation",
              "describe-stacks",
              "--stack-name",
              stack.id,
            ]);
            if (value.Stacks[0]?.StackStatus === "DELETE_COMPLETE") return true;
            if (value.Stacks[0]?.StackStatus === "DELETE_FAILED")
              throw new Error(`${stack.id} DELETE_FAILED`);
          } catch (error) {
            if (missing(error)) return true;
            throw error;
          }
          return undefined;
        },
        `delete ${stack.id}`,
        600_000,
      );
      stack.deleted = true;
      for (const child of resources.filter((r) => r.parent === stack.id)) child.deleted = true;
      await saveLedger();
    } catch (error) {
      failures.push(`${stack.id}: ${String(error)}`);
    }
  }
  for (const runtime of resources.filter((r) => r.kind === "runtime")) {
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
          } catch (error) {
            if (missing(error)) return true;
            throw error;
          }
          return undefined;
        },
        `delete runtime ${runtime.id}`,
        300_000,
      );
      runtime.deleted = true;
    } catch (error) {
      failures.push(`${runtime.id}: ${String(error)}`);
    }
  }
  for (const resource of resources) {
    let request: string[] | undefined;
    switch (resource.kind) {
      case "AWS::BedrockAgentCore::Harness":
        request = [
          "bedrock-agentcore-control",
          "get-harness",
          "--harness-id",
          resource.id.split("/").at(-1)!,
        ];
        break;
      case "AWS::BedrockAgentCore::Memory":
        request = [
          "bedrock-agentcore-control",
          "get-memory",
          "--memory-id",
          resource.id.split("/").at(-1)!,
        ];
        break;
      case "AWS::Lambda::Function":
        request = ["lambda", "get-function-configuration", "--function-name", resource.id];
        break;
      case "AWS::SQS::Queue":
        request = [
          "sqs",
          "get-queue-attributes",
          "--queue-url",
          resource.id,
          "--attribute-names",
          "QueueArn",
        ];
        break;
      case "AWS::IAM::Role":
        request = ["iam", "get-role", "--role-name", resource.id];
        break;
      case "workload-identity":
        request = [
          "bedrock-agentcore-control",
          "get-workload-identity",
          "--name",
          resource.id.split("/").at(-1)!,
        ];
        break;
      case "endpoint":
        request = [
          "bedrock-agentcore-control",
          "get-harness-endpoint",
          "--harness-id",
          resource.parent!,
          "--endpoint-name",
          resource.id.split("/").at(-1)!,
        ];
        break;
    }
    if (!request) continue;
    try {
      await aws(request);
      resource.deleted = false;
      failures.push(`Retained ${resource.kind}: ${resource.id}`);
    } catch (error) {
      if (missing(error)) resource.deleted = true;
      else failures.push(`Verify ${resource.kind} ${resource.id}: ${String(error)}`);
    }
  }
  for (const asset of resources.filter((r) => r.kind === "cdk-template-object")) {
    try {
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
      // The bootstrap bucket is shared. Delete only this uniquely named project's exact asset,
      // including versions, not the bucket or any other project's assets.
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
      if ((await versions()).length) throw new Error(`Retained template versions: ${asset.id}`);
      asset.deleted = true;
    } catch (error) {
      failures.push(`template cleanup ${asset.id}: ${String(error)}`);
    }
  }
  const prefixes = [
    `/aws/lambda/${runId}`,
    ...resources
      .filter((r) => r.kind === "runtime")
      .map((r) => `/aws/bedrock-agentcore/runtimes/${r.id}`),
  ];
  for (const prefix of prefixes) {
    try {
      const groups = await aws<{ logGroups: { logGroupName: string }[] }>([
        "logs",
        "describe-log-groups",
        "--log-group-name-prefix",
        prefix,
      ]);
      for (const group of groups.logGroups) {
        await record({ kind: "log-group", id: group.logGroupName });
        await aws(["logs", "delete-log-group", "--log-group-name", group.logGroupName]);
        resources.find((r) => r.id === group.logGroupName)!.deleted = true;
      }
      const verified = await aws<{ logGroups: unknown[] }>([
        "logs",
        "describe-log-groups",
        "--log-group-name-prefix",
        prefix,
      ]);
      if (verified.logGroups.length) throw new Error(`Retained log groups: ${prefix}`);
    } catch (error) {
      failures.push(`log cleanup ${prefix}: ${String(error)}`);
    }
  }
  await saveLedger();
  await evidence("cleanup.json", { resources, failures });
  if (failures.length) throw new Error(failures.join("\n"));
}
