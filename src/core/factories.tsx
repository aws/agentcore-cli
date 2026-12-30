import { BedrockAgentCoreControlClient } from "@aws-sdk/client-bedrock-agentcore-control";
import { BedrockAgentCoreClient } from "@aws-sdk/client-bedrock-agentcore";
import { IAMClient } from "@aws-sdk/client-iam";
import { CloudWatchLogsClient } from "@aws-sdk/client-cloudwatch-logs";
import { CloudFormationClient } from "@aws-sdk/client-cloudformation";
import { XRayClient } from "@aws-sdk/client-xray";
import { ApplicationSignalsClient } from "@aws-sdk/client-application-signals";
import { SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import type {
  CreateRegistryControlClient,
  CreateRegistryDataClient,
  CreateApplicationSignalsClient,
  CreateCloudFormationClient,
  CreateControlClient,
  CreateDataClient,
  CreateIamClient,
  CreateLogsClient,
  CreateSecretsManagerClient,
  CreateXrayClient,
} from "./types";

// createControlClient / createDataClient are the production factories injected
// into CoreClient at the app edge (src/index.ts). They live here — rather than
// inline in index.ts — so tests (the record/replay fixture layer) can reuse the
// exact same construction when talking to the live APIs in record mode.

export const createRegistryControlClient: CreateRegistryControlClient = async (config) => {
  const { AgentRegistryControlClient } = await import("@aws-sdk/client-agent-registry-control");
  return new AgentRegistryControlClient(config);
};

export const createRegistryDataClient: CreateRegistryDataClient = async (config) => {
  const { AgentRegistryClient } = await import("@aws-sdk/client-agent-registry");
  return new AgentRegistryClient(config);
};

export const createControlClient: CreateControlClient = (config) =>
  new BedrockAgentCoreControlClient({ ...config });

export const createDataClient: CreateDataClient = (config) =>
  new BedrockAgentCoreClient({ ...config });

export const createIamClient: CreateIamClient = (config) => new IAMClient({ ...config });

export const createLogsClient: CreateLogsClient = (config) =>
  new CloudWatchLogsClient({ ...config });

export const createXrayClient: CreateXrayClient = (config) => new XRayClient({ ...config });

export const createApplicationSignalsClient: CreateApplicationSignalsClient = (config) =>
  new ApplicationSignalsClient({ ...config });

export const createCloudFormationClient: CreateCloudFormationClient = (config) =>
  new CloudFormationClient({ ...config });

export const createSecretsManagerClient: CreateSecretsManagerClient = (config) =>
  new SecretsManagerClient({ ...config });
