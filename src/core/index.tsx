import type { AgentRegistryClient } from "@aws-sdk/client-agent-registry";
import type { AgentRegistryControlClient } from "@aws-sdk/client-agent-registry-control";
import { BedrockAgentCoreControlClient } from "@aws-sdk/client-bedrock-agentcore-control";
import { BedrockAgentCoreClient } from "@aws-sdk/client-bedrock-agentcore";
import { IAMClient } from "@aws-sdk/client-iam";
import { CloudWatchLogsClient } from "@aws-sdk/client-cloudwatch-logs";
import { XRayClient } from "@aws-sdk/client-xray";
import { ApplicationSignalsClient } from "@aws-sdk/client-application-signals";
import { EvalClient } from "./eval";
import { GatewayClient } from "./gateway";
import { HarnessClient } from "./harness";
import type { OpenHarnessShell } from "./harnessShell";
import { IdentityClient } from "./identity";
import { MemoryClient } from "./memory";
import { createRegistryControlClient, createRegistryDataClient } from "./factories";
import { RegistryClient } from "./registry";
import { PaymentClient } from "./payment";
import { PolicyClient } from "./policy";
import { CloudWatchClient, ObservabilityClient } from "./observability/index";
import { RuntimeClient } from "./runtime";
import type { OpenRuntimeShell } from "./runtime";
import type {
  AwsClients,
  AwsCredentials,
  ClientConfig,
  CoreFetch,
  CreateRegistryControlClient,
  CreateRegistryDataClient,
  CreateApplicationSignalsClient,
  CreateCloudFormationClient,
  CreateControlClient,
  CreateDataClient,
  CreateIamClient,
  CreateLogsClient,
  CreateXrayClient,
} from "./types";
import type { Logger } from "../logging";
import type { ProjectManager } from "../handlers/project/types";
import { FsProjectManager } from "./project";
import { BedrockAgentImporter, type CoreBedrockAgentImporter } from "./project/bedrockAgentImport";
import { FsProjectMigrator } from "./project/migrate";
import type { ProjectMigrator } from "../handlers/project/migrate/types";

export type {
  AwsClients,
  ClientConfig,
  CoreFetch,
  CreateRegistryControlClient,
  CreateRegistryDataClient,
  CreateApplicationSignalsClient,
  CreateControlClient,
  CreateCloudFormationClient,
  CreateDataClient,
  CreateIamClient,
  CreateLogsClient,
  CreateXrayClient,
} from "./types";

type CoreClientConfig = {
  createCloudFormationClient?: CreateCloudFormationClient;
  createRegistryControlClient?: CreateRegistryControlClient;
  createRegistryDataClient?: CreateRegistryDataClient;
  createControlClient: CreateControlClient;
  createDataClient: CreateDataClient;
  createIamClient: CreateIamClient;
  createLogsClient: CreateLogsClient;
  createXrayClient: CreateXrayClient;
  createApplicationSignalsClient: CreateApplicationSignalsClient;
  logger: Logger;
  fetch?: CoreFetch;
  newSessionId?: () => string;
  now?: () => number;
  bedrockAgentImporter?: CoreBedrockAgentImporter;
  projectMigrator?: ProjectMigrator;
  openRuntimeShell?: OpenRuntimeShell;
  openHarnessShell?: OpenHarnessShell;
};

// CoreClient is the single entry point to the Bedrock AgentCore APIs. It owns the
// underlying SDK clients (one per config, created on demand from the injected
// factories) and exposes feature-scoped sub-clients such as `harness`, keeping the
// surface modular as more features are added.
export class CoreClient implements AwsClients {
  private registryControlClients = new ClientCache<Promise<AgentRegistryControlClient>>();
  private readonly createRegistryControlClient: CreateRegistryControlClient;
  private registryDataClients = new ClientCache<Promise<AgentRegistryClient>>();
  private readonly createRegistryDataClient: CreateRegistryDataClient;
  private controlClients = new ClientCache<BedrockAgentCoreControlClient>();
  private dataClients = new ClientCache<BedrockAgentCoreClient>();
  private iamClients = new ClientCache<IAMClient>();
  private logsClients = new ClientCache<CloudWatchLogsClient>();
  private xrayClients = new ClientCache<XRayClient>();
  private applicationSignalsClients = new ClientCache<ApplicationSignalsClient>();

  private readonly createControlClient: CreateControlClient;
  private readonly createDataClient: CreateDataClient;
  private readonly createIamClient: CreateIamClient;
  private readonly createLogsClient: CreateLogsClient;
  private readonly createXrayClient: CreateXrayClient;
  private readonly createApplicationSignalsClient: CreateApplicationSignalsClient;
  private logger: Logger;

  // Feature-scoped sub-clients. Access as e.g. `coreClient.harness.getHarness(...)`.
  readonly harness: HarnessClient;
  readonly identity: IdentityClient = new IdentityClient(this);
  readonly memory: MemoryClient = new MemoryClient(this);
  readonly runtime: RuntimeClient;
  readonly gateway: GatewayClient;
  readonly eval: EvalClient;
  readonly observability: ObservabilityClient;
  readonly policy: PolicyClient;
  readonly registry: RegistryClient;
  readonly payment: PaymentClient;

  readonly projectManager: ProjectManager;
  readonly bedrockAgentImporter: CoreBedrockAgentImporter;
  readonly projectMigrator: ProjectMigrator;
  readonly fetch: CoreFetch;

  constructor(config: CoreClientConfig) {
    this.createRegistryControlClient =
      config.createRegistryControlClient ?? createRegistryControlClient;
    this.createRegistryDataClient = config.createRegistryDataClient ?? createRegistryDataClient;
    this.createControlClient = config.createControlClient;
    this.createDataClient = config.createDataClient;
    this.createIamClient = config.createIamClient;
    this.createLogsClient = config.createLogsClient;
    this.createXrayClient = config.createXrayClient;
    this.createApplicationSignalsClient = config.createApplicationSignalsClient;
    this.logger = config.logger;
    const fetch = config.fetch ?? globalThis.fetch;
    const cloudWatch = new CloudWatchClient(this);
    this.fetch = fetch;
    this.harness = new HarnessClient(this, config.openHarnessShell);
    this.runtime = new RuntimeClient(
      this,
      fetch,
      this.logger.child({ module: "runtime" }),
      config.openRuntimeShell,
    );
    this.gateway = new GatewayClient(this, fetch, this.logger.child({ module: "gateway" }));
    this.policy = new PolicyClient(this, this.logger.child({ module: "policy" }));
    this.registry = new RegistryClient(this);
    this.payment = new PaymentClient(this);
    // EvalClient shares the injected fetch: dataset content is served from a
    // presigned S3 URL, outside the SDK seam the other operations use. The logger
    // is used for batch-evaluation result-log diagnostics.
    this.eval = new EvalClient(
      this,
      fetch,
      this.logger.child({ module: "eval" }),
      config.newSessionId,
      config.now,
      cloudWatch,
    );

    this.observability = new ObservabilityClient(this);

    this.projectManager = new FsProjectManager({
      logger: this.logger.child({ module: "projectManager" }),
      createCloudFormationClient: config.createCloudFormationClient,
      identity: this.identity,
      enableTransactionSearch: (target, credentials) =>
        this.observability.enableTransactionSearch(
          { region: target.region, credentials },
          target.account,
        ),
    });
    this.bedrockAgentImporter = config.bedrockAgentImporter ?? new BedrockAgentImporter();
    // Shares the CloudFormation client factory, so stack reads go through the same
    // record/replay seam as deploy.
    this.projectMigrator =
      config.projectMigrator ??
      new FsProjectMigrator({
        logger: this.logger.child({ module: "projectMigrator" }),
        createCloudFormationClient: config.createCloudFormationClient,
        identity: this.identity,
      });
  }

  registryControl(config: ClientConfig): Promise<AgentRegistryControlClient> {
    return this.registryControlClients.get(config, this.createRegistryControlClient);
  }

  registryData(config: ClientConfig): Promise<AgentRegistryClient> {
    return this.registryDataClients.get(config, this.createRegistryDataClient);
  }

  // control returns the control-plane client for `config`, creating and caching it
  // on first use.
  control(config: ClientConfig): BedrockAgentCoreControlClient {
    return this.controlClients.get(config, this.createControlClient);
  }

  // data returns the data-plane client for `config`, creating and caching it on
  // first use.
  data(config: ClientConfig): BedrockAgentCoreClient {
    return this.dataClients.get(config, this.createDataClient);
  }

  // iam returns the IAM client for `config`, creating and caching it on first
  // use (used to provision default execution roles).
  iam(config: ClientConfig): IAMClient {
    return this.iamClients.get(config, this.createIamClient);
  }

  // logs returns the CloudWatch Logs client for `config`, creating and caching it
  // on first use (used to read batch-evaluation result log streams).
  logs(config: ClientConfig): CloudWatchLogsClient {
    return this.logsClients.get(config, this.createLogsClient);
  }

  // xray returns the X-Ray client for `config`, creating and caching it on first
  // use (used to enable CloudWatch Transaction Search on deploy).
  xray(config: ClientConfig): XRayClient {
    return this.xrayClients.get(config, this.createXrayClient);
  }

  // applicationSignals returns the Application Signals client for `config`,
  // creating and caching it on first use (used to enable Transaction Search).
  applicationSignals(config: ClientConfig): ApplicationSignalsClient {
    return this.applicationSignalsClients.get(config, this.createApplicationSignalsClient);
  }
}

// ClientCache holds one SDK client per distinct configuration, so callers asking for
// the same region (and endpoint, and credentials) share a connection.
//
// Credentials cannot be part of a serialized key: they are either a provider function
// or an object of resolved credentials, and JSON.stringify drops a function silently.
// That would map two targets in the same region onto one client, and the second would
// then run with the first one's credentials. They are keyed by object identity in an
// outer WeakMap instead, with the serializable fields keyed inside it.
class ClientCache<T> {
  private readonly withDefaultChain = new Map<string, T>();
  private readonly byCredentials = new WeakMap<object, Map<string, T>>();

  get(config: ClientConfig, create: (config: ClientConfig) => T): T {
    const clients = this.forCredentials(config.credentials);
    const key = configKey(config);
    let client = clients.get(key);
    if (!client) {
      client = create(config);
      clients.set(key, client);
    }
    return client;
  }

  private forCredentials(credentials: AwsCredentials | undefined): Map<string, T> {
    if (!credentials) return this.withDefaultChain;
    let clients = this.byCredentials.get(credentials);
    if (!clients) {
      clients = new Map();
      this.byCredentials.set(credentials, clients);
    }
    return clients;
  }
}

// configKey names the fields that change how a client is constructed. It is built
// field by field rather than by serializing the config, so two callers that list the
// same fields in a different order still map to the same client.
function configKey({ region, endpoint }: ClientConfig): string {
  return JSON.stringify([region, endpoint ?? null]);
}
