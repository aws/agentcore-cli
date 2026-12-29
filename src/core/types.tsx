import type { AgentRegistryClient } from "@aws-sdk/client-agent-registry";
import type { AgentRegistryControlClient } from "@aws-sdk/client-agent-registry-control";
import type { BedrockAgentCoreControlClient } from "@aws-sdk/client-bedrock-agentcore-control";
import type { BedrockAgentCoreClient } from "@aws-sdk/client-bedrock-agentcore";
import type { IAMClient } from "@aws-sdk/client-iam";
import type { CloudWatchLogsClient } from "@aws-sdk/client-cloudwatch-logs";
import type { CloudFormationClient } from "@aws-sdk/client-cloudformation";
import type { XRayClient } from "@aws-sdk/client-xray";
import type { ApplicationSignalsClient } from "@aws-sdk/client-application-signals";
import type { SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import type { AwsCredentialIdentity, AwsCredentialIdentityProvider } from "@smithy/types";

// AwsCredentials is an explicit credential source for a call: either resolved
// credentials or a provider that resolves them. Callers that rely on the SDK's own
// default credential chain leave it unset. Every v3 client accepts this same shape,
// so it comes from the shared Smithy types rather than any one client's config.
export type AwsCredentials = AwsCredentialIdentity | AwsCredentialIdentityProvider;
export type AwsCredentialProvider = AwsCredentialIdentityProvider;

// CoreOptions is the standard trailing argument for Core operations. It carries
// the per-call settings a handler resolves from context (the AWS region and an
// optional endpoint URL override) and is translated into a ClientConfig by the
// sub-clients. `credentials` is for callers that must not use the default chain —
// a project deploy runs against its target's credentials.
//
// It stays separate from ClientConfig because the two name the same things
// differently: CoreOptions uses the vocabulary of the CLI's flags and context
// (`endpointUrl`), ClientConfig uses the SDK's (`endpoint`). `toClientConfig` is the
// translation, and it is the only place that has to know both.
export interface CoreOptions {
  region: string;
  endpointUrl?: string;
  credentials?: AwsCredentials;
}

// ClientConfig is the per-request configuration handed to the client factories. It
// is spread directly into the SDK client constructor, so its fields mirror the
// SDK's own option names (e.g. `endpoint` for a custom endpoint URL).
export interface ClientConfig {
  region: string;
  endpoint?: string;
  credentials?: AwsCredentials;
}

export type CredentialedClientConfig = {
  region: string;
  credentials: AwsCredentials;
};

// Factories construct an SDK client from a ClientConfig. Injecting these (rather
// than the clients themselves) lets CoreClient create/cache one client per config
// while keeping construction swappable for unit tests.
export type CreateRegistryControlClient = (
  config: ClientConfig,
) => Promise<AgentRegistryControlClient>;
export type CreateRegistryDataClient = (config: ClientConfig) => Promise<AgentRegistryClient>;
export type CreateControlClient = (config: ClientConfig) => BedrockAgentCoreControlClient;
export type CreateDataClient = (config: ClientConfig) => BedrockAgentCoreClient;
export type CreateIamClient = (config: ClientConfig) => IAMClient;
export type CreateLogsClient = (config: ClientConfig) => CloudWatchLogsClient;
export type CreateXrayClient = (config: ClientConfig) => XRayClient;
export type CreateApplicationSignalsClient = (config: ClientConfig) => ApplicationSignalsClient;
export type CreateCloudFormationClient = (config: CredentialedClientConfig) => CloudFormationClient;
export type CreateSecretsManagerClient = (config: CredentialedClientConfig) => SecretsManagerClient;
export type CoreFetch = (
  ...args: Parameters<typeof globalThis.fetch>
) => ReturnType<typeof globalThis.fetch>;

// AwsClients hands out configured SDK clients. CoreClient implements it and its
// sub-clients (HarnessClient, etc.) consume it, so they all share the same
// cached connections rather than constructing their own. Both accessors take a
// full ClientConfig so callers can request any client customization (region,
// endpoint, ...).
export interface AwsClients {
  control(config: ClientConfig): BedrockAgentCoreControlClient;
  data(config: ClientConfig): BedrockAgentCoreClient;
  iam(config: ClientConfig): IAMClient;
  // logs reads the CloudWatch Logs streams AgentCore writes batch-evaluation
  // results to. CloudWatch is a distinct service from the AgentCore data plane,
  // so it gets its own client/factory rather than reusing `data`.
  logs(config: ClientConfig): CloudWatchLogsClient;
  // xray and applicationSignals enable CloudWatch Transaction Search on deploy so
  // agent spans land in `aws/spans` for evaluations to read.
  xray(config: ClientConfig): XRayClient;
  applicationSignals(config: ClientConfig): ApplicationSignalsClient;
}

export interface RegistryAwsClients {
  registryControl(config: ClientConfig): Promise<AgentRegistryControlClient>;
  registryData(config: ClientConfig): Promise<AgentRegistryClient>;
}
