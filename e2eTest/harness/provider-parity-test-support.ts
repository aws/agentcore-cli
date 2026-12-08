import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import {
  BedrockAgentCoreControlClient,
  CreateApiKeyCredentialProviderCommand,
  DeleteApiKeyCredentialProviderCommand,
  GetApiKeyCredentialProviderCommand,
} from "@aws-sdk/client-bedrock-agentcore-control";

const execute = promisify(execFile);
type Resource = { kind: string; id: string; parent?: string; deleted?: boolean };
type StackResource = { ResourceType: string; PhysicalResourceId?: string };
export const missing = (error: unknown) =>
  /does not exist|Agent with name .* not found|ResourceNotFoundException|ResourceNotFound|NonExistentQueue|NoSuchEntity/.test(
    String(error),
  );

export class ProviderLive {
  readonly region = process.env.AWS_REGION ?? "us-west-2";
  readonly run = `hf${Date.now().toString(36)}${randomUUID().slice(0, 6)}`;
  readonly work = resolve(process.env.AGENTCORE_PROVIDER_WORK ?? join(tmpdir(), this.run));
  readonly project = join(this.work, this.run);
  readonly fixtureStack = `${this.run}-fixtures`;
  readonly projectStack = `AgentCore-${this.run}-default`;
  readonly ledgerPath = process.env.AGENTCORE_PROVIDER_LEDGER ?? join(this.work, "ledger.json");
  readonly resources: Resource[] = [];
  readonly privateFiles: string[] = [];
  readonly control = new BedrockAgentCoreControlClient({ region: this.region, maxAttempts: 1 });
  readonly env = {
    ...process.env,
    HOME: join(this.work, "home"),
    AWS_SHARED_CREDENTIALS_FILE:
      process.env.AWS_SHARED_CREDENTIALS_FILE ?? join(homedir(), ".aws", "credentials"),
    AWS_CONFIG_FILE: process.env.AWS_CONFIG_FILE ?? join(homedir(), ".aws", "config"),
    AWS_REGION: this.region,
    AWS_MAX_ATTEMPTS: "1",
    AWS_PAGER: "",
    AGENTCORE_TELEMETRY_DISABLED: "1",
    FORCE_COLOR: "0",
  };
  readonly entry = (process.env.AGENTCORE_CLI_PATH ?? "").split(/\s+/)[1];
  account = "";
  sequence = 0;
  cleanupFailures: string[] = [];
  private saveQueue = Promise.resolve();

  async evidence(name: string, value: unknown) {
    await mkdir(this.work, { recursive: true });
    await writeFile(join(this.work, name), JSON.stringify(value, null, 2) + "\n");
  }

  async save() {
    this.saveQueue = this.saveQueue.then(async () => {
      await mkdir(dirname(this.ledgerPath), { recursive: true });
      await writeFile(
        this.ledgerPath + ".tmp",
        JSON.stringify(
          {
            run: this.run,
            account: this.account,
            region: this.region,
            work: this.work,
            resources: this.resources,
            cleanupFailures: this.cleanupFailures,
          },
          null,
          2,
        ),
      );
      await rename(this.ledgerPath + ".tmp", this.ledgerPath);
    });
    await this.saveQueue;
  }

  async record(kind: string, id: string, parent?: string) {
    if (!this.resources.some((r) => r.kind === kind && r.id === id))
      this.resources.push({ kind, id, parent });
    await this.save();
  }

  async command(
    executable: string,
    args: string[],
    cwd = this.work,
    timeout = 90_000,
    sensitive = false,
  ) {
    const n = String(++this.sequence).padStart(3, "0");
    await this.evidence(`${n}-command.json`, { executable, args, cwd });
    try {
      const result = await execute(executable, args, {
        cwd,
        env: this.env,
        timeout,
        maxBuffer: 8 * 1024 * 1024,
      });
      await this.evidence(`${n}-result.json`, sensitive ? { redacted: true } : result);
      return result;
    } catch (error) {
      const failure = error as Error & { stdout?: string; stderr?: string; code?: number };
      const safe = sensitive
        ? { redacted: true, code: failure.code }
        : { stdout: failure.stdout, stderr: failure.stderr, code: failure.code };
      await this.evidence(`${n}-error.json`, safe);
      // execFile's Error.message includes argv; never propagate it for secret-bearing calls.
      throw new Error(`Command ${n} failed: ${JSON.stringify(safe)}`);
    }
  }

  async aws<T = Record<string, unknown>>(args: string[], sensitive = false): Promise<T> {
    const result = await this.command(
      "aws",
      [...args, "--region", this.region, "--output", "json", "--no-cli-pager"],
      this.work,
      90_000,
      sensitive,
    );
    return (result.stdout.trim() ? JSON.parse(result.stdout) : {}) as T;
  }

  async cli<T = Record<string, unknown>>(
    args: string[],
    cwd = this.project,
    timeout = 240_000,
  ): Promise<T> {
    const result = await this.command(
      "node",
      [this.entry!, ...args, "--region", this.region, "--json"],
      cwd,
      timeout,
    );
    return (result.stdout.trim() ? JSON.parse(result.stdout) : {}) as T;
  }

  async poll<T>(read: () => Promise<T | undefined>, label: string, timeout = 600_000): Promise<T> {
    const end = Date.now() + timeout;
    do {
      const result = await read();
      if (result !== undefined) return result;
      await new Promise((done) => setTimeout(done, 4000));
    } while (Date.now() < end);
    throw new Error(`Timed out: ${label}`);
  }

  async privateFile(name: string, value: string) {
    const path = join(this.work, name);
    this.privateFiles.push(path);
    await writeFile(path, value, { mode: 0o600 });
    return path;
  }

  async setup() {
    await mkdir(this.work, { recursive: true });
    try {
      const prior = JSON.parse(await readFile(this.ledgerPath, "utf8"));
      if (prior.resources?.some((r: Resource) => !r.deleted))
        throw new Error("Prior provider ledger retains resources; do not overwrite it");
      await this.evidence("previous-ledger.json", prior);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (
      !process.env.AGENTCORE_CLI_PATH?.startsWith("node ") ||
      !this.entry?.endsWith("/dist/index.js")
    )
      throw new Error("Set AGENTCORE_CLI_PATH to the built Node dist/index.js entry point");
    const identity = await this.aws<{ Account: string; Arn: string }>([
      "sts",
      "get-caller-identity",
    ]);
    this.account = identity.Account;
    if (
      this.account !== process.env.AGENTCORE_HARNESS_ACCOUNT ||
      !identity.Arn.includes(":assumed-role/Admin/")
    )
      throw new Error("Explicit account and authorized Admin role must match STS");
    const expiration = process.env.AGENTCORE_PROVIDER_CREDENTIAL_EXPIRATION;
    if (!expiration || Date.parse(expiration) - Date.now() < 60 * 60_000)
      throw new Error("Set known credential expiration at least one hour in the future");
    await this.evidence("identity.json", { ...identity, expiration });
    const mainSha256 = createHash("sha256")
      .update(await readFile(join(dirname(this.entry), "main.js")))
      .digest("hex");
    if (
      process.env.AGENTCORE_PROVIDER_CLI_SHA256 &&
      mainSha256 !== process.env.AGENTCORE_PROVIDER_CLI_SHA256
    )
      throw new Error("Built CLI artifact changed");
    await this.evidence("cli-artifact.json", { path: this.entry, mainSha256 });
    await this.save();
  }

  async createProvider(key: string) {
    await this.record("api-key-provider", this.run);
    const result = await this.control.send(
      new CreateApiKeyCredentialProviderCommand({
        name: this.run,
        apiKey: key,
        tags: { "parity-run": this.run },
      }),
    );
    await this.record("secret", result.apiKeySecretArn!.secretArn!, this.run);
    await this.record("provider-arn", result.credentialProviderArn!, this.run);
    await this.evidence("provider.json", result);
    return result.credentialProviderArn!;
  }

  async inventory(stack: string) {
    const result = await this.aws<{ StackResourceSummaries: StackResource[] }>([
      "cloudformation",
      "list-stack-resources",
      "--stack-name",
      stack,
    ]);
    for (const resource of result.StackResourceSummaries)
      if (resource.PhysicalResourceId)
        await this.record(resource.ResourceType, resource.PhysicalResourceId, stack);
    return result.StackResourceSummaries;
  }

  async fixture(keyHash: string) {
    const getAtt = (name: string, attribute = "Arn") => ({ "Fn::GetAtt": [name, attribute] });
    const template = {
      Resources: {
        Queue: {
          Type: "AWS::SQS::Queue",
          Properties: { QueueName: `${this.run}-receipts`, MessageRetentionPeriod: 3600 },
        },
        Pool: {
          Type: "AWS::Cognito::UserPool",
          Properties: { UserPoolName: `${this.run}-jwt`, UserPoolTags: { "parity-run": this.run } },
        },
        Client: {
          Type: "AWS::Cognito::UserPoolClient",
          Properties: {
            UserPoolId: { Ref: "Pool" },
            GenerateSecret: false,
            ExplicitAuthFlows: ["ALLOW_USER_PASSWORD_AUTH", "ALLOW_REFRESH_TOKEN_AUTH"],
          },
        },
        Role: {
          Type: "AWS::IAM::Role",
          Properties: {
            AssumeRolePolicyDocument: {
              Version: "2012-10-17",
              Statement: [
                {
                  Effect: "Allow",
                  Action: "sts:AssumeRole",
                  Principal: { Service: "lambda.amazonaws.com" },
                },
              ],
            },
            Policies: [
              {
                PolicyName: "Receipt",
                PolicyDocument: {
                  Version: "2012-10-17",
                  Statement: [
                    { Effect: "Allow", Action: "sqs:SendMessage", Resource: getAtt("Queue") },
                  ],
                },
              },
            ],
          },
        },
        Model: {
          Type: "AWS::Lambda::Function",
          Properties: {
            FunctionName: `${this.run}-model`,
            Runtime: "python3.12",
            Handler: "index.handler",
            Timeout: 15,
            Role: getAtt("Role"),
            Environment: {
              Variables: {
                KEY_HASH: keyHash,
                QUEUE_URL: { Ref: "Queue" },
                MARKER: `MODEL_${this.run}`,
              },
            },
            Code: {
              ZipFile: `import os,json,hashlib,boto3\nsqs=boto3.client('sqs')\ndef handler(event,context):\n    auth=event.get('headers',{}).get('authorization','')\n    key=auth[7:] if auth.startswith('Bearer ') else ''\n    digest=hashlib.sha256(key.encode()).hexdigest()\n    if digest != os.environ['KEY_HASH']:\n        return {'statusCode':401,'body':'invalid fixture credential'}\n    body=json.loads(event.get('body') or '{}')\n    receipt={'path':event.get('rawPath'),'keyHash':digest,'model':body.get('model'),'metadata':body.get('metadata'),'stream':body.get('stream')}\n    sqs.send_message(QueueUrl=os.environ['QUEUE_URL'],MessageBody=json.dumps(receipt))\n    def chunk(delta,reason=None):\n        return 'data: '+json.dumps({'id':'chatcmpl-fixture','object':'chat.completion.chunk','created':1,'model':'fixture','choices':[{'index':0,'delta':delta,'finish_reason':reason}]})+'\\n\\n'\n    data=chunk({'role':'assistant','content':os.environ['MARKER']})+chunk({},'stop')+'data: [DONE]\\n\\n'\n    return {'statusCode':200,'headers':{'content-type':'text/event-stream'},'body':data}\n`,
            },
          },
        },
        Url: {
          Type: "AWS::Lambda::Url",
          Properties: { TargetFunctionArn: getAtt("Model"), AuthType: "NONE" },
        },
        UrlPermission: {
          Type: "AWS::Lambda::Permission",
          Properties: {
            FunctionName: { Ref: "Model" },
            Action: "lambda:InvokeFunctionUrl",
            Principal: "*",
            FunctionUrlAuthType: "NONE",
          },
        },
        InvokePermission: {
          Type: "AWS::Lambda::Permission",
          Properties: {
            FunctionName: { Ref: "Model" },
            Action: "lambda:InvokeFunction",
            Principal: "*",
            InvokedViaFunctionUrl: true,
          },
        },
      },
      Outputs: {
        Url: { Value: getAtt("Url", "FunctionUrl") },
        Queue: { Value: { Ref: "Queue" } },
        Pool: { Value: { Ref: "Pool" } },
        Client: { Value: { Ref: "Client" } },
      },
    };
    await this.evidence("fixture-template.json", template);
    await this.record("stack", this.fixtureStack);
    await this.aws([
      "cloudformation",
      "create-stack",
      "--stack-name",
      this.fixtureStack,
      "--template-body",
      `file://${join(this.work, "fixture-template.json")}`,
      "--capabilities",
      "CAPABILITY_IAM",
      "--tags",
      `Key=parity-run,Value=${this.run}`,
    ]);
    const outputs = await this.poll(async () => {
      const result = await this.aws<{
        Stacks: { StackStatus: string; Outputs?: { OutputKey: string; OutputValue: string }[] }[];
      }>(["cloudformation", "describe-stacks", "--stack-name", this.fixtureStack]);
      const stack = result.Stacks[0]!;
      if (/FAILED|ROLLBACK/.test(stack.StackStatus)) throw new Error(JSON.stringify(stack));
      return stack.StackStatus === "CREATE_COMPLETE"
        ? Object.fromEntries(stack.Outputs!.map((o) => [o.OutputKey, o.OutputValue]))
        : undefined;
    }, "fixture readiness");
    await this.inventory(this.fixtureStack);
    return outputs;
  }

  async tokens(pool: string, client: string) {
    await this.record("cognito-user", this.run, pool);
    await this.aws([
      "cognito-idp",
      "admin-create-user",
      "--user-pool-id",
      pool,
      "--username",
      this.run,
      "--message-action",
      "SUPPRESS",
    ]);
    const password = `Fixture!9${randomUUID()}`;
    const passwordFile = await this.privateFile(
      "password.json",
      JSON.stringify({ UserPoolId: pool, Username: this.run, Password: password, Permanent: true }),
    );
    await this.aws(
      ["cognito-idp", "admin-set-user-password", "--cli-input-json", `file://${passwordFile}`],
      true,
    );
    const authFile = await this.privateFile(
      "auth.json",
      JSON.stringify({
        ClientId: client,
        AuthFlow: "USER_PASSWORD_AUTH",
        AuthParameters: { USERNAME: this.run, PASSWORD: password },
      }),
    );
    const result = await this.aws<{
      AuthenticationResult: { AccessToken: string; IdToken: string };
    }>(["cognito-idp", "initiate-auth", "--cli-input-json", `file://${authFile}`], true);
    return result.AuthenticationResult;
  }

  async cleanup() {
    // Failed Harness creates can provision backing resources before CFN has a usable identifier.
    // Filter strictly to this run; never sweep another tester's runtimes or identities.
    try {
      const runtimes = await this.aws<{ agentRuntimeId: string }[]>([
        "bedrock-agentcore-control",
        "list-agent-runtimes",
        "--query",
        `agentRuntimes[?starts_with(agentRuntimeName, 'harness_${this.run}_')]`,
      ]);
      for (const runtime of runtimes)
        await this.record("runtime", runtime.agentRuntimeId, this.projectStack);
      const identities = await this.aws<{ name: string }[]>([
        "bedrock-agentcore-control",
        "list-workload-identities",
        "--query",
        `workloadIdentities[?starts_with(name, 'harness_${this.run}_')]`,
      ]);
      for (const identity of identities)
        await this.record("workload-identity", identity.name, this.projectStack);
    } catch (error) {
      this.cleanupFailures.push(String(error));
    }
    // Inventory even failed creates before deleting their owning stacks.
    for (const stack of this.resources.filter((r) => r.kind === "stack")) {
      try {
        await this.inventory(stack.id);
      } catch (error) {
        if (!missing(error)) this.cleanupFailures.push(String(error));
      }
    }
    for (const resource of this.resources.filter(
      (r) => r.kind === "AWS::BedrockAgentCore::Harness",
    )) {
      try {
        const id = resource.id.split("/").at(-1)!;
        const detail = await this.cli<{
          harness: { environment?: { agentCoreRuntimeEnvironment?: { agentRuntimeId?: string } } };
        }>(["harness", "get", "--id", id], this.work);
        const runtime = detail.harness.environment?.agentCoreRuntimeEnvironment?.agentRuntimeId;
        if (runtime) await this.record("runtime", runtime, id);
        const endpoints = await this.aws<{ endpoints: { arn: string }[] }>([
          "bedrock-agentcore-control",
          "list-harness-endpoints",
          "--harness-id",
          id,
        ]);
        for (const endpoint of endpoints.endpoints) await this.record("endpoint", endpoint.arn, id);
      } catch (error) {
        if (!missing(error)) this.cleanupFailures.push(String(error));
      }
    }
    await Promise.all(
      this.resources
        .filter((r) => r.kind === "stack")
        .map(async (stack) => {
          try {
            await this.aws(["cloudformation", "delete-stack", "--stack-name", stack.id]);
            await this.poll(
              async () => {
                try {
                  const result = await this.aws<{ Stacks: { StackStatus: string }[] }>([
                    "cloudformation",
                    "describe-stacks",
                    "--stack-name",
                    stack.id,
                  ]);
                  if (result.Stacks[0]!.StackStatus === "DELETE_FAILED")
                    throw new Error(`${stack.id} DELETE_FAILED`);
                } catch (error) {
                  if (missing(error)) return true;
                  throw error;
                }
                return undefined;
              },
              `delete ${stack.id}`,
              720_000,
            );
            stack.deleted = true;
          } catch (error) {
            if (missing(error)) stack.deleted = true;
            else this.cleanupFailures.push(String(error));
          }
        }),
    );
    const probes: Record<string, (r: Resource) => string[]> = {
      "AWS::IAM::Role": (r) => ["iam", "get-role", "--role-name", r.id],
      "AWS::Lambda::Function": (r) => ["lambda", "get-function", "--function-name", r.id],
      "AWS::Lambda::Url": () => [
        "lambda",
        "get-function-url-config",
        "--function-name",
        `${this.run}-model`,
      ],
      "AWS::SQS::Queue": (r) => [
        "sqs",
        "get-queue-attributes",
        "--queue-url",
        r.id,
        "--attribute-names",
        "QueueArn",
      ],
      "AWS::Cognito::UserPool": (r) => [
        "cognito-idp",
        "describe-user-pool",
        "--user-pool-id",
        r.id,
      ],
      "AWS::BedrockAgentCore::Harness": (r) => [
        "bedrock-agentcore-control",
        "get-harness",
        "--harness-id",
        r.id.split("/").at(-1)!,
      ],
      runtime: (r) => [
        "bedrock-agentcore-control",
        "get-agent-runtime",
        "--agent-runtime-id",
        r.id,
      ],
      "workload-identity": (r) => [
        "bedrock-agentcore-control",
        "get-workload-identity",
        "--name",
        r.id,
      ],
      endpoint: (r) => [
        "bedrock-agentcore-control",
        "list-harness-endpoints",
        "--harness-id",
        r.parent!,
      ],
    };
    for (const resource of this.resources.filter((r) => probes[r.kind])) {
      try {
        await this.poll(
          async () => {
            try {
              const result = await this.aws(probes[resource.kind]!(resource));
              if (
                resource.kind === "endpoint" &&
                Array.isArray(result.endpoints) &&
                !result.endpoints.length
              )
                return true;
            } catch (error) {
              if (missing(error)) return true;
              throw error;
            }
            return undefined;
          },
          `absence ${resource.kind} ${resource.id}`,
          300_000,
        );
        resource.deleted = true;
      } catch (error) {
        this.cleanupFailures.push(String(error));
      }
    }
    const logPrefixes = [
      ...this.resources
        .filter((r) => r.kind === "runtime")
        .map((r) => ({
          prefix: `/aws/bedrock-agentcore/runtimes/${r.id}`,
          parent: r.id,
        })),
      { prefix: `/aws/lambda/${this.run}-model`, parent: this.fixtureStack },
    ];
    for (const { prefix, parent } of logPrefixes) {
      try {
        const groups = await this.aws<{ logGroups: { logGroupName: string }[] }>([
          "logs",
          "describe-log-groups",
          "--log-group-name-prefix",
          prefix,
        ]);
        for (const group of groups.logGroups) {
          await this.record("log-group", group.logGroupName, parent);
          await this.aws(["logs", "delete-log-group", "--log-group-name", group.logGroupName]);
          this.resources.find((r) => r.id === group.logGroupName)!.deleted = true;
        }
        const remaining = await this.aws<{ logGroups: unknown[] }>([
          "logs",
          "describe-log-groups",
          "--log-group-name-prefix",
          prefix,
        ]);
        if (remaining.logGroups.length) throw new Error(`Remaining log groups ${prefix}`);
      } catch (error) {
        this.cleanupFailures.push(String(error));
      }
    }
    if (this.resources.some((r) => r.kind === "api-key-provider")) {
      try {
        // Recover the underlying secret identifier if create succeeded but recording its response failed.
        const provider = await this.control.send(
          new GetApiKeyCredentialProviderCommand({ name: this.run }),
        );
        await this.record("secret", provider.apiKeySecretArn!.secretArn!, this.run);
        await this.control.send(new DeleteApiKeyCredentialProviderCommand({ name: this.run }));
        try {
          await this.control.send(new GetApiKeyCredentialProviderCommand({ name: this.run }));
          throw new Error("Owned provider still present");
        } catch (error) {
          if (!missing(error)) throw error;
        }
        for (const r of this.resources.filter((r) =>
          ["api-key-provider", "provider-arn"].includes(r.kind),
        ))
          r.deleted = true;
      } catch (error) {
        if (!missing(error)) this.cleanupFailures.push(String(error));
      }
    }
    for (const secret of this.resources.filter((r) => r.kind === "secret")) {
      try {
        // Identity owns this managed secret: direct Secrets Manager deletion is forbidden.
        // Deleting its provider removes it; verify the underlying secret independently.
        await this.poll(async () => {
          try {
            await this.aws(["secretsmanager", "describe-secret", "--secret-id", secret.id]);
          } catch (error) {
            if (missing(error)) return true;
            throw error;
          }
          return undefined;
        }, "secret absent");
        secret.deleted = true;
      } catch (error) {
        if (missing(error)) secret.deleted = true;
        else this.cleanupFailures.push(String(error));
      }
    }
    // A project template is the only published asset; remove only this run's exact content-addressed object.
    try {
      const cdk = join(this.project, "agentcore", "cdk", "cdk.out");
      const manifest = JSON.parse(
        await readFile(join(cdk, `${this.projectStack}.assets.json`), "utf8"),
      );
      for (const asset of Object.values(manifest.files ?? {}) as {
        source: { path: string };
        destinations: Record<string, { bucketName: string; objectKey: string }>;
      }[]) {
        if (asset.source.path !== `${this.projectStack}.template.json`)
          throw new Error("Unexpected asset; refusing cleanup");
        if (!(await readFile(join(cdk, asset.source.path), "utf8")).includes(this.run))
          throw new Error("Asset ownership mismatch");
        for (const dest of Object.values(asset.destinations)) {
          const id = `s3://${dest.bucketName}/${dest.objectKey}`;
          await this.record("template-object", id);
          const versions = () =>
            this.aws<{
              Versions?: { Key: string; VersionId: string }[];
              DeleteMarkers?: { Key: string; VersionId: string }[];
            }>([
              "s3api",
              "list-object-versions",
              "--bucket",
              dest.bucketName,
              "--prefix",
              dest.objectKey,
            ]);
          const stored = await versions();
          for (const object of [...(stored.Versions ?? []), ...(stored.DeleteMarkers ?? [])]) {
            if (object.Key !== dest.objectKey) continue;
            await this.aws([
              "s3api",
              "delete-object",
              "--bucket",
              dest.bucketName,
              "--key",
              dest.objectKey,
              "--version-id",
              object.VersionId,
            ]);
          }
          const remaining = await versions();
          if (
            [...(remaining.Versions ?? []), ...(remaining.DeleteMarkers ?? [])].some(
              (object) => object.Key === dest.objectKey,
            )
          )
            throw new Error(`Owned template object version remains: ${id}`);
          this.resources.find((r) => r.id === id)!.deleted = true;
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT")
        this.cleanupFailures.push(String(error));
    }
    for (const resource of this.resources) {
      if (
        resource.parent &&
        this.resources.some((r) => r.id === resource.parent && r.deleted) &&
        !probes[resource.kind] &&
        !["secret", "api-key-provider", "provider-arn"].includes(resource.kind)
      )
        resource.deleted = true;
    }
    for (const file of this.privateFiles) await rm(file, { force: true });
    await this.save();
    this.control.destroy();
    if (this.cleanupFailures.length)
      throw new Error(`Cleanup failures: ${this.cleanupFailures.join("; ")}`);
  }
}
