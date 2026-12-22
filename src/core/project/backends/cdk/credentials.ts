import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import {
  ResourceNotFoundException,
  type Oauth2ProviderConfigInput,
  type PaymentProviderConfigurationInput,
  type PaymentProviderConfigurationOutput,
} from "@aws-sdk/client-bedrock-agentcore-control";
import { MalformedServiceResponseError, ProjectStateError } from "../../../../errors/errors";
import type { CoreIdentityClient } from "../../../../handlers/identity/types";
import type { Project, ProjectEvent } from "../../../../handlers/project/types";
import type {
  ApiKeyCredential,
  Credential,
  CredentialType,
  OAuthCredential,
  PaymentCredential,
} from "../../../../projectSchemas/credential";
import {
  CREDENTIAL_ENV_PREFIX,
  credentialEnvironmentVariableNames,
  credentialEnvVarName,
} from "../../../../projectSchemas/credential";
import type { CoreOptions } from "../../../types";
import {
  PaymentEnvironmentSchema,
  AmazonPayRegionSchema,
} from "../../../../projectSchemas/payment";
import { ENV_LOCAL_RELATIVE_PATH, EnvLocalFile } from "../../envLocal";
import type { CdkCredentialProvider } from "./toolkit";

/** A provisioned provider, in the shape the synthesized CDK app reads back. */
export type DeployedCredential = {
  credentialProviderArn: string;
  clientSecretArn?: string;
  /**
   * Which kind of provider the ARN belongs to. Recorded so a teardown knows which
   * providers it owns without the spec that declared them — `agentcore remove all`
   * empties the spec before the deploy that tears the target down.
   */
  authorizerType?: CredentialType;
};
export type DeployedCredentials = Record<string, DeployedCredential>;

/**
 * Whether the project keeps v0's credential provider names: a v0 project, or one
 * `agentcore migrate` converted from v0 (`migratedFrom: "v1"`), whose deployed agent
 * code and providers still use them.
 */
function keepsV0CredentialNames(project: Project): boolean {
  return project.legacy !== undefined || project.spec.migratedFrom === "v1";
}

function previousProviderName(
  project: Project,
  targetName: string,
  credentialName: string,
): string {
  if (keepsV0CredentialNames(project)) return credentialName;
  return `${project.name}_${targetName}_${credentialName}`;
}

/**
 * The Identity name a credential's provider is created under. Existing payment
 * providers keep the physical name in deployed state. New payment providers need
 * a name whose ARN CreatePaymentConnector can accept.
 *
 * A raw v0 project without recorded payment state keeps v0's bare credential
 * name. Other existing payment providers use the recorded physical name, so
 * upgrading the CLI does not replace one that agent code may still use.
 */
function providerName(
  project: Project,
  targetName: string,
  credential: CredentialProviderRef,
  recorded: DeployedCredentials,
): string {
  if (credential.authorizerType === "PaymentCredentialProvider") {
    const existing = recorded[credential.name];
    if (existing)
      return paymentProviderNameFromArn(credential.name, existing.credentialProviderArn);
    if (project.legacy) return credential.name;

    const parts = [project.name, targetName, credential.name];
    const suffix = createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 16);
    const prefix = parts.join("-").replaceAll("_", "-");
    return `${prefix.slice(0, PROVIDER_NAME_MAX_LENGTH - suffix.length - 1)}-${suffix}`;
  }
  return previousProviderName(project, targetName, credential.name);
}

const PROVIDER_NAME_MAX_LENGTH = 128;
const CONNECTOR_PAYMENT_NAME_PATTERN = /^[a-zA-Z0-9.-]+$/;

function paymentProviderNameFromArn(credentialName: string, arn: string): string {
  const name = /\/paymentcredentialprovider\/([^/]+)$/.exec(arn)?.[1];
  if (!name) {
    throw new ProjectStateError(
      `Credential '${credentialName}' has an invalid recorded payment provider ARN '${arn}' ` +
        "in agentcore/.cli/deployed-state.json.",
    );
  }
  return name;
}

/** Checks recorded ARNs before deploy can write any provider or CloudFormation resource. */
export function assertPaymentConnectorCredentials(
  project: Project,
  targetName: string,
  recorded: DeployedCredentials,
): void {
  for (const manager of project.spec.payments ?? []) {
    for (const connector of manager.connectors) {
      if (!connector.credentialName) continue;
      const existing = recorded[connector.credentialName];
      if (!existing) continue;
      const name = paymentProviderNameFromArn(
        connector.credentialName,
        existing.credentialProviderArn,
      );
      if (CONNECTOR_PAYMENT_NAME_PATTERN.test(name)) continue;
      throw new ProjectStateError(
        `Payment connector '${connector.name}' in manager '${manager.name}' cannot use ` +
          `credential '${connector.credentialName}' on target '${targetName}': its recorded ` +
          `provider ARN '${existing.credentialProviderArn}' has a provider name that ` +
          `CreatePaymentConnector rejects. Create a payment credential under a different ` +
          `name, point the connector to it, then deploy. The existing provider is unchanged.`,
      );
    }
  }
}

const DELETE_COMMANDS: Record<CredentialType, string> = {
  ApiKeyCredentialProvider: "delete-api-key-credential-provider",
  OAuthCredentialProvider: "delete-oauth2-credential-provider",
  PaymentCredentialProvider: "delete-payment-credential-provider",
};

/**
 * The Identity operations provisioning uses, narrowed from the Core client that
 * backs the `agentcore identity` commands. Narrowed rather than taken whole so
 * tests fake six calls instead of ten.
 */
export type CredentialProviderCalls = Pick<
  CoreIdentityClient,
  | "listTagsForResource"
  | "getApiKeyCredentialProvider"
  | "createApiKeyCredentialProvider"
  | "updateApiKeyCredentialProvider"
  | "getOauth2CredentialProvider"
  | "createOauth2CredentialProvider"
  | "updateOauth2CredentialProvider"
  | "getPaymentCredentialProvider"
  | "createPaymentCredentialProvider"
  | "updatePaymentCredentialProvider"
  // Deletes undo what a failed deploy created and remove what a torn-down target
  // owns. A provider that already existed is never deleted by a deploy.
  | "deleteApiKeyCredentialProvider"
  | "deleteOauth2CredentialProvider"
  | "deletePaymentCredentialProvider"
>;

type ProviderDeletes = Pick<
  CredentialProviderCalls,
  | "deleteApiKeyCredentialProvider"
  | "deleteOauth2CredentialProvider"
  | "deletePaymentCredentialProvider"
>;

export type CredentialProvisionInput = {
  region: string;
  /** Credential provider shared with the rest of the deployment preflight. */
  credentials: CdkCredentialProvider;
  targetName: string;
  /** Existing target state, used to preserve deployed payment provider names. */
  recorded?: DeployedCredentials;
};

export type CredentialProvisioner = (
  project: Project,
  input: CredentialProvisionInput,
) => AsyncGenerator<ProjectEvent, DeployedCredentials>;

/** A credential's spec name and provider kind, enough to name and delete its provider. */
export type CredentialProviderRef = Pick<Credential, "name" | "authorizerType"> & {
  physicalName?: string;
};

export type CredentialRemovalInput = CredentialProvisionInput & {
  /** The credentials whose providers to delete. The caller decides the set. */
  providers: readonly CredentialProviderRef[];
};

export type CredentialRemover = (
  project: Project,
  input: CredentialRemovalInput,
) => AsyncGenerator<ProjectEvent, void>;

/**
 * The providers a target recorded that its spec no longer declares. Deploy deletes
 * these after the stack update, and teardown deletes them together with the declared
 * ones, so a credential dropped from the spec does not leave its provider behind.
 *
 * A recorded entry without `authorizerType` was written by a CLI that named providers
 * by the bare credential name, so nothing exists under the scoped name and the entry
 * is skipped.
 */
export function orphanedCredentials(
  recorded: DeployedCredentials,
  declared: readonly Credential[],
): CredentialProviderRef[] {
  const names = new Set(declared.map(({ name }) => name));
  return Object.entries(recorded).flatMap(([name, { authorizerType }]) =>
    authorizerType && !names.has(name)
      ? [providerRefFromRecorded({ name, authorizerType }, recorded)]
      : [],
  );
}

/** Carries a payment provider's recorded physical name into an explicit removal. */
export function providerRefFromRecorded(
  credential: CredentialProviderRef,
  recorded: DeployedCredentials,
): CredentialProviderRef {
  const existing = recorded[credential.name];
  return existing && credential.authorizerType === "PaymentCredentialProvider"
    ? {
        name: credential.name,
        authorizerType: credential.authorizerType,
        physicalName: paymentProviderNameFromArn(credential.name, existing.credentialProviderArn),
      }
    : { name: credential.name, authorizerType: credential.authorizerType };
}

/**
 * Deletes the given credentials' providers under their target-scoped names.
 *
 * Every kind is deleted. A provider's name is scoped to this project and target, so
 * nothing outside this target can be using it. A provider that is already gone is
 * not an error, and a provider that cannot be deleted is reported rather than
 * failing the deploy that already changed the stack.
 *
 * A v0 project's providers carry the bare credential name, so another project in the
 * account can be using the same API key or OAuth provider; those are never deleted.
 * Payment providers are deleted, as v0's own teardown deleted them.
 */
export function createCredentialRemover(identity: ProviderDeletes): CredentialRemover {
  return async function* removeCredentials(
    project,
    { region, credentials, targetName, providers },
  ) {
    const options: CoreOptions = { region, credentials };
    for (const { name, authorizerType, physicalName } of providers) {
      const provider =
        physicalName ?? providerName(project, targetName, { name, authorizerType }, {});
      if (keepsV0CredentialNames(project) && authorizerType !== "PaymentCredentialProvider") {
        yield {
          type: "step",
          message: `Leaving credential provider '${provider}' in place: v0 projects can share it`,
        };
        continue;
      }
      yield { type: "step", message: `removing credential provider '${provider}'` };
      try {
        await deleteProvider(identity, authorizerType, provider, options);
      } catch (error) {
        if (error instanceof ResourceNotFoundException) continue;
        yield {
          type: "step",
          message:
            `Could not remove credential provider '${provider}': ${(error as Error).message}. ` +
            `Delete it with 'aws bedrock-agentcore-control ${DELETE_COMMANDS[authorizerType]}'.`,
        };
      }
    }
  };
}

/** A declared credential paired with the Identity provider name it resolves to. */
type NamedCredential = { credential: Credential; provider: string };

/**
 * Provisions the credential providers a project declares, before synthesis: the
 * synthesized app reads their ARNs from `deployed-state.json`, so a project with
 * credentials can't synthesize until they exist.
 *
 * A provider is created when absent and updated when present, so editing a secret
 * in `.env.local` and redeploying pushes the new value. A provider whose secret the
 * CLI cannot see — nothing in `.env.local` and no external reference — is left
 * exactly as it is rather than failing the deploy.
 */
export function createCredentialProvisioner(
  identity: CredentialProviderCalls,
  processEnv: Record<string, string | undefined> = process.env,
): CredentialProvisioner {
  return async function* provisionCredentials(
    project,
    { region, credentials, targetName, recorded = {} },
  ) {
    const declared = project.spec.credentials;
    if (declared.length === 0) return {};

    // Credential variables set in the process environment win over the file, so a
    // deploy can be handed its secrets without writing them to disk first.
    const needed = new Set(declared.flatMap(credentialEnvironmentVariableNames));
    for (const credential of declared) {
      if (
        credential.authorizerType === "OAuthCredentialProvider" &&
        credential.clientId === undefined &&
        credential.providerConfig === undefined
      ) {
        needed.add(credentialEnvVarName(credential.name, "_CLIENT_ID"));
      }
    }
    const env = await new EnvLocalFile(project.rootPath).read({
      select: (name) => needed.has(name),
      overrides: credentialEnvironment(processEnv),
    });
    // Every Identity call runs against the deployment target's own credentials
    // rather than the default chain, in the region the target deploys to.
    const options: CoreOptions = { region, credentials };

    // Every name is composed and checked before the first lookup, so one that is
    // too long fails the deploy before it touches Identity.
    const named: NamedCredential[] = declared.map((credential) => {
      const provider = providerName(project, targetName, credential, recorded);
      if (provider.length > PROVIDER_NAME_MAX_LENGTH) {
        throw new ProjectStateError(
          `Credential '${credential.name}' would create a credential provider named ` +
            `'${provider}' for target '${targetName}', which is ${provider.length} characters. ` +
            `Provider names are at most ${PROVIDER_NAME_MAX_LENGTH} characters. Shorten the ` +
            `credential name or the target name.`,
        );
      }
      return { credential, provider };
    });

    // Resolve every credential before writing any: look up existing providers and
    // validate the secret each one needs. A missing secret then fails before the
    // first provider is written, not partway through the list.
    const plans: (NamedCredential & { provision: Provision })[] = [];
    for (const { credential, provider } of named) {
      // A bare v0 provider may belong to another target, so its existence does
      // not prove this target lost state.
      if (
        credential.authorizerType === "PaymentCredentialProvider" &&
        !recorded[credential.name] &&
        !keepsV0CredentialNames(project)
      ) {
        const previousName = previousProviderName(project, targetName, credential.name);
        if (
          previousName !== provider &&
          (await undefinedWhenAbsent(() =>
            identity.getPaymentCredentialProvider(previousName, options),
          ))
        ) {
          throw new ProjectStateError(
            `Payment credential '${credential.name}' has no provider recorded for target ` +
              `'${targetName}' in agentcore/.cli/deployed-state.json, but provider ` +
              `'${previousName}' exists in AWS. Restore the target's deployed-state.json ` +
              `entry, or delete that provider if unused, then re-deploy.`,
          );
        }
      }
      plans.push({
        credential,
        provider,
        provision: await resolveCredential(
          identity,
          credential,
          provider,
          options,
          env,
          project.rootPath,
        ),
      });
    }

    const deployId = randomUUID();
    const provisioned: DeployedCredentials = {};
    // Providers this deploy brought into existence, so a later failure can undo them
    // rather than leaving one behind that nothing records.
    const created: NamedCredential[] = [];
    try {
      for (const { credential, provider, provision } of plans) {
        yield { type: "step", message: `preparing credential provider '${provider}'` };
        if ("reuse" in provision) {
          provisioned[credential.name] = provision.reuse;
          continue;
        }
        // Recorded before the write, not after: a create whose response then fails
        // validation has already created the provider, and rollback has to know about
        // it. A create that never reached the service leaves nothing to delete, which
        // rollback treats as already gone.
        if (provision.kind === "create") created.push({ credential, provider });
        provisioned[credential.name] = await provision.write(deployId);
      }
    } catch (error) {
      yield* rollback(identity, created, deployId, options);
      throw error;
    }
    return provisioned;
  };
}

const DEPLOY_TAG = "agentcore:deploy-id";

// A failed create can mean the response was lost or another deploy took the name.
// Look up the current owner even when the original response contained no ARN.
async function* rollback(
  identity: CredentialProviderCalls,
  created: NamedCredential[],
  deployId: string,
  options: CoreOptions,
): AsyncGenerator<ProjectEvent, void> {
  for (const { credential, provider } of [...created].reverse()) {
    try {
      const kind = credential.authorizerType;
      const current =
        kind === "ApiKeyCredentialProvider"
          ? await identity.getApiKeyCredentialProvider(provider, options)
          : kind === "OAuthCredentialProvider"
            ? await identity.getOauth2CredentialProvider(provider, options)
            : await identity.getPaymentCredentialProvider(provider, options);
      const arn = current.credentialProviderArn;
      const tags = arn ? await identity.listTagsForResource(arn, options) : undefined;
      if (tags?.[DEPLOY_TAG] !== deployId) {
        yield {
          type: "step",
          message: `Skipped removal of credential provider '${provider}': could not verify this deploy's ownership.`,
        };
        continue;
      }
      await deleteProvider(identity, kind, provider, options);
      yield {
        type: "step",
        message: `Removed credential provider '${provider}' created by this deploy.`,
      };
    } catch (error) {
      if (error instanceof ResourceNotFoundException) continue;
      yield {
        type: "step",
        message: `Could not remove credential provider '${provider}': ${(error as Error).message}. Check ownership before the next deploy.`,
      };
    }
  }
}

function deleteProvider(
  identity: ProviderDeletes,
  kind: CredentialType,
  provider: string,
  options: CoreOptions,
): Promise<unknown> {
  switch (kind) {
    case "ApiKeyCredentialProvider":
      return identity.deleteApiKeyCredentialProvider(provider, options);
    case "OAuthCredentialProvider":
      return identity.deleteOauth2CredentialProvider(provider, options);
    case "PaymentCredentialProvider":
      return identity.deletePaymentCredentialProvider(provider, options);
  }
}

/**
 * What a credential needs: an existing provider to leave alone, or a write —
 * `create` for a provider that does not exist yet, `update` for one that does —
 * deferred until every credential has been resolved.
 */
type Provision =
  | { reuse: DeployedCredential }
  | { kind: "create" | "update"; write: (deployId: string) => Promise<DeployedCredential> };

function resolveCredential(
  identity: CredentialProviderCalls,
  credential: Credential,
  provider: string,
  options: CoreOptions,
  env: Record<string, string | undefined>,
  rootPath: string,
): Promise<Provision> {
  switch (credential.authorizerType) {
    case "ApiKeyCredentialProvider":
      return resolveApiKey(identity, credential, provider, options, env, rootPath);
    case "OAuthCredentialProvider":
      return resolveOauth2(identity, credential, provider, options, env, rootPath);
    case "PaymentCredentialProvider":
      return resolvePayment(identity, credential, provider, options, env, rootPath);
  }
}

async function resolveApiKey(
  identity: CredentialProviderCalls,
  credential: ApiKeyCredential,
  provider: string,
  options: CoreOptions,
  env: Record<string, string | undefined>,
  rootPath: string,
): Promise<Provision> {
  const { name } = credential;
  // Provider names are account-global, so one already under this target's scoped
  // name is the one this credential resolves to.
  const existing = await undefinedWhenAbsent(() =>
    identity.getApiKeyCredentialProvider(provider, options),
  );

  const secret = credential.secretRef
    ? { apiKeySecretConfig: credential.secretRef, apiKeySecretSource: "EXTERNAL" as const }
    : secretFromEnv(env, name, (apiKey) => ({ apiKey }));
  if (!secret) {
    // Nothing to write. An existing provider keeps whatever secret it holds; an
    // absent one cannot be created at all.
    if (existing) return { reuse: apiKeyProvision(provider, existing) };
    throw missingSecret(name, credentialEnvVarName(name), "secretRef", rootPath);
  }

  const input = { name: provider, ...secret };
  if (existing) {
    return {
      kind: "update",
      write: async () =>
        apiKeyProvision(provider, await identity.updateApiKeyCredentialProvider(input, options)),
    };
  }
  return {
    kind: "create",
    write: async (deployId) =>
      apiKeyProvision(
        provider,
        await identity.createApiKeyCredentialProvider(
          { ...input, tags: { [DEPLOY_TAG]: deployId } },
          options,
        ),
      ),
  };
}

async function resolveOauth2(
  identity: CredentialProviderCalls,
  credential: OAuthCredential,
  provider: string,
  options: CoreOptions,
  env: Record<string, string | undefined>,
  rootPath: string,
): Promise<Provision> {
  const existing = await undefinedWhenAbsent(() =>
    identity.getOauth2CredentialProvider(provider, options),
  );
  if (existing) requireVendorMatch(credential.name, provider, credential.vendor, existing);

  const secret: Record<string, unknown> | undefined = credential.clientSecretRef
    ? { clientSecretConfig: credential.clientSecretRef, clientSecretSource: "EXTERNAL" }
    : secretFromEnv(env, credential.name, (clientSecret) => ({ clientSecret }), "_CLIENT_SECRET");
  if (!secret) {
    if (existing) return { reuse: oauth2Provision(provider, existing) };
    throw missingSecret(
      credential.name,
      credentialEnvVarName(credential.name, "_CLIENT_SECRET"),
      "clientSecretRef",
      rootPath,
    );
  }

  // Projects created by older CLIs kept the client id in .env.local rather than
  // agentcore.json, so fall back to that legacy variable when the spec has none.
  const clientId = credential.clientId ?? env[credentialEnvVarName(credential.name, "_CLIENT_ID")];
  const config = credential.providerConfig
    ? vendorConfigWithSecret(credential.name, credential.providerConfig, secret)
    : guidedCustomConfig(credential, clientId, secret);
  const input = {
    name: provider,
    // The spec's vendor is free-form so a new service vendor works without
    // a CLI release; the service rejects values it does not know.
    credentialProviderVendor: credential.vendor as never,
    oauth2ProviderConfigInput: config,
  };
  if (existing) {
    return {
      kind: "update",
      write: async () =>
        oauth2Provision(provider, await identity.updateOauth2CredentialProvider(input, options)),
    };
  }
  return {
    kind: "create",
    write: async (deployId) =>
      oauth2Provision(
        provider,
        await identity.createOauth2CredentialProvider(
          { ...input, tags: { [DEPLOY_TAG]: deployId } },
          options,
        ),
      ),
  };
}

/**
 * The credential variables an environment carries. Filtered to the credential prefix
 * so a deploy reads the secrets it was handed and nothing else from the environment.
 */
function credentialEnvironment(
  processEnv: Record<string, string | undefined>,
): Record<string, string | undefined> {
  return Object.fromEntries(
    Object.entries(processEnv).filter(([key]) => key.startsWith(CREDENTIAL_ENV_PREFIX)),
  );
}

/**
 * A payment provider's fields all come from the environment — the vendor's own
 * identifiers as well as its secrets — so the credential is written only when every
 * one of them is present, and an existing provider is otherwise left alone.
 */
async function resolvePayment(
  identity: CredentialProviderCalls,
  credential: PaymentCredential,
  provider: string,
  options: CoreOptions,
  env: Record<string, string | undefined>,
  rootPath: string,
): Promise<Provision> {
  const { name } = credential;
  const existing = await undefinedWhenAbsent(() =>
    identity.getPaymentCredentialProvider(provider, options),
  );
  if (existing) requireVendorMatch(name, provider, credential.provider, existing);

  const fields = paymentFields(credential, env);
  if ("missing" in fields) {
    // A configured external source is an update request. Do not silently ignore it
    // when other vendor fields needed to send that update are absent.
    if (existing && !("secretRef" in credential && credential.secretRef)) {
      return { reuse: paymentProvision(provider, existing) };
    }
    throw missingPaymentSecrets(name, fields.missing, rootPath);
  }

  const input = {
    name: provider,
    credentialProviderVendor: credential.provider,
    providerConfigurationInput: fields.configuration,
  };
  if (existing) {
    requirePaymentSourceMatch(credential, provider, existing.providerConfigurationOutput);
    return {
      kind: "update",
      write: async () =>
        paymentProvision(provider, await identity.updatePaymentCredentialProvider(input, options)),
    };
  }
  return {
    kind: "create",
    write: async (deployId) =>
      paymentProvision(
        provider,
        await identity.createPaymentCredentialProvider(
          { ...input, tags: { [DEPLOY_TAG]: deployId } },
          options,
        ),
      ),
  };
}

function requirePaymentSourceMatch(
  credential: PaymentCredential,
  provider: string,
  configuration: PaymentProviderConfigurationOutput | undefined,
): void {
  let source: string | undefined;
  switch (credential.provider) {
    case "Stripe":
      source = configuration?.stripeConfiguration?.restrictedKeySource;
      break;
    case "PayPal":
      source = configuration?.payPalConfiguration?.clientSecretSource;
      break;
    case "AmazonPay":
      source = configuration?.amazonPayConfiguration?.authorizationTokenSource;
      break;
    default:
      return;
  }
  // Identity may omit this metadata when external-secrets support is disabled.
  // Absence is not evidence of MANAGED ownership; let Identity validate the update.
  if (source !== "MANAGED" && source !== "EXTERNAL") return;
  const desired = credential.secretRef ? "EXTERNAL" : "MANAGED";
  if (source === desired) return;
  throw new ProjectStateError(
    `Credential '${credential.name}' cannot change provider '${provider}' from ${source} to ` +
      `${desired}. Create a credential with a different name and point its connectors to it, ` +
      "then deploy. The existing provider is unchanged.",
  );
}

/**
 * Collects a payment vendor's configuration from the environment, or reports every
 * variable that is unset so the user can fill them in one pass.
 */
function paymentFields(
  credential: PaymentCredential,
  env: Record<string, string | undefined>,
): { configuration: PaymentProviderConfigurationInput } | { missing: string[] } {
  const read = (suffix: string) => {
    const value = env[credentialEnvVarName(credential.name, suffix)];
    return value?.trim() ? value : undefined;
  };
  const invalid = (field: string): never => {
    throw new ProjectStateError(`Credential '${credential.name}' has an invalid ${field}`);
  };
  const environment = read("_ENVIRONMENT");
  const region = read("_AMAZON_PAY_REGION");
  if (
    (credential.provider === "PayPal" || credential.provider === "AmazonPay") &&
    environment !== undefined &&
    !PaymentEnvironmentSchema.safeParse(environment).success
  ) {
    invalid("environment (expected SANDBOX or LIVE)");
  }
  if (
    credential.provider === "AmazonPay" &&
    region !== undefined &&
    !AmazonPayRegionSchema.safeParse(region).success
  )
    invalid("Amazon Pay merchant region (expected NA or EU)");
  if (credential.provider === "Stripe") {
    const restricted = credential.secretRef ? undefined : read("_RESTRICTED_KEY");
    const publishable = read("_PUBLISHABLE_KEY");
    if (restricted !== undefined && !/^rk_(test|live)_\S+$/.test(restricted))
      invalid("Stripe restricted key");
    if (publishable !== undefined && !/^pk_(test|live)_\S+$/.test(publishable))
      invalid("Stripe publishable key");
    if (restricted && publishable && restricted.split("_")[1] !== publishable.split("_")[1]) {
      invalid("Stripe key mode combination");
    }
  }
  const missing = credentialEnvironmentVariableNames(credential)
    .filter((key) => key !== credentialEnvVarName(credential.name, "_PUBLISHABLE_KEY"))
    .filter((key) => !env[key]?.trim());
  if (missing.length > 0) return { missing };

  switch (credential.provider) {
    case "CoinbaseCDP":
      return {
        configuration: {
          coinbaseCdpConfiguration: {
            apiKeyId: read("_API_KEY_ID")!,
            apiKeySecret: read("_API_KEY_SECRET")!,
            walletSecret: read("_WALLET_SECRET")!,
          },
        },
      };
    case "StripePrivy":
      return {
        configuration: {
          stripePrivyConfiguration: {
            appId: read("_APP_ID")!,
            appSecret: read("_APP_SECRET")!,
            authorizationPrivateKey: read("_AUTHORIZATION_PRIVATE_KEY")!,
            authorizationId: read("_AUTHORIZATION_ID")!,
          },
        },
      };
    case "Stripe":
      return {
        configuration: {
          stripeConfiguration: {
            // Omitted source selects managed storage without requiring the BYOS flag.
            ...(credential.secretRef
              ? { restrictedKeyConfig: credential.secretRef, restrictedKeySource: "EXTERNAL" }
              : { restrictedKey: read("_RESTRICTED_KEY")! }),
            ...(read("_PUBLISHABLE_KEY") && { publishableKey: read("_PUBLISHABLE_KEY") }),
          },
        },
      };
    case "PayPal":
      return {
        configuration: {
          payPalConfiguration: {
            clientId: read("_CLIENT_ID")!,
            environment: PaymentEnvironmentSchema.parse(environment),
            ...(credential.secretRef
              ? { clientSecretConfig: credential.secretRef, clientSecretSource: "EXTERNAL" }
              : { clientSecret: read("_CLIENT_SECRET")! }),
          },
        },
      };
    case "AmazonPay":
      return {
        configuration: {
          amazonPayConfiguration: {
            merchantId: read("_MERCHANT_ID")!,
            storeId: read("_STORE_ID")!,
            environment: PaymentEnvironmentSchema.parse(environment),
            amazonPayRegion: AmazonPayRegionSchema.parse(region),
            ...(credential.secretRef
              ? {
                  authorizationTokenConfig: credential.secretRef,
                  authorizationTokenSource: "EXTERNAL",
                }
              : {
                  authorizationToken: read("_AUTHORIZATION_TOKEN")!,
                }),
          },
        },
      };
  }
}

/**
 * Reads a credential's secret from `.env.local`, shaped into the request field it
 * fills, or undefined when the variable is unset.
 */
function secretFromEnv<T>(
  env: Record<string, string | undefined>,
  name: string,
  field: (secret: string) => T,
  suffix = "",
): T | undefined {
  const secret = env[credentialEnvVarName(name, suffix)];
  return secret ? field(secret) : undefined;
}

/**
 * Refuses an existing provider whose vendor is not the one the credential declares.
 *
 * Provider names are account-global within a provider kind, so the name a credential
 * resolves to can already be taken by a provider of a different vendor. Reusing it
 * would record an unrelated provider's ARN as this credential's — a Stripe provider
 * standing in for a Coinbase connector — and updating it would push one vendor's
 * configuration at another vendor's provider. Neither is recoverable by the user
 * without knowing it happened, so both fail here instead.
 */
function requireVendorMatch(
  name: string,
  provider: string,
  declared: string,
  existing: { credentialProviderVendor?: string },
): void {
  const actual = existing.credentialProviderVendor;
  if (!actual || actual === declared) return;
  throw new ProjectStateError(
    `Credential '${name}' declares vendor '${declared}', but a credential provider named ` +
      `'${provider}' already exists in this account with vendor '${actual}'. Provider names ` +
      `are shared across an account: rename the credential, or delete the existing provider ` +
      `if nothing else uses it.`,
  );
}

/**
 * A provider lookup that treats "not found" as absent. Identity throws for a
 * provider that does not exist yet, which is the normal first-deploy case.
 */
async function undefinedWhenAbsent<T>(send: () => Promise<T>): Promise<T | undefined> {
  try {
    return await send();
  } catch (error) {
    if (error instanceof ResourceNotFoundException) return undefined;
    throw error;
  }
}

// The two provider families report their secret under different response fields,
// so each maps its own; both record the same shape in deployed-state.json.
function apiKeyProvision(
  provider: string,
  response: { credentialProviderArn?: string; apiKeySecretArn?: { secretArn?: string } },
): DeployedCredential {
  return deployedCredential(
    provider,
    "ApiKeyCredentialProvider",
    response.credentialProviderArn,
    response.apiKeySecretArn?.secretArn,
  );
}

function oauth2Provision(
  provider: string,
  response: { credentialProviderArn?: string; clientSecretArn?: { secretArn?: string } },
): DeployedCredential {
  return deployedCredential(
    provider,
    "OAuthCredentialProvider",
    response.credentialProviderArn,
    response.clientSecretArn?.secretArn,
  );
}

// A payment provider holds several secrets rather than one, each reported under its
// vendor's own field, so only the provider ARN is recorded.
function paymentProvision(
  provider: string,
  response: { credentialProviderArn?: string },
): DeployedCredential {
  return deployedCredential(
    provider,
    "PaymentCredentialProvider",
    response.credentialProviderArn,
    undefined,
  );
}

function deployedCredential(
  provider: string,
  authorizerType: CredentialType,
  credentialProviderArn: string | undefined,
  secretArn: string | undefined,
): DeployedCredential {
  return {
    credentialProviderArn: requireArn(credentialProviderArn, provider),
    ...(secretArn && { clientSecretArn: secretArn }),
    authorizerType,
  };
}

/**
 * Injects the secret into a complete, spec-supplied vendor config. The spec
 * keeps provider configs secret-free, so the one vendor key it carries is the
 * only place the secret can go.
 */
function vendorConfigWithSecret(
  name: string,
  providerConfig: Record<string, unknown>,
  secret: Record<string, unknown>,
): Oauth2ProviderConfigInput {
  const entries = Object.entries(providerConfig);
  const [configKey, vendorConfig] = entries[0] ?? [];
  if (
    entries.length !== 1 ||
    !configKey ||
    typeof vendorConfig !== "object" ||
    vendorConfig === null ||
    Array.isArray(vendorConfig)
  ) {
    throw new ProjectStateError(
      `Credential '${name}' has a providerConfig with ${entries.length} entries; it must hold ` +
        `exactly one vendor config object (for example { "customOauth2ProviderConfig": { ... } }).`,
    );
  }
  return { [configKey]: { ...vendorConfig, ...secret } } as unknown as Oauth2ProviderConfigInput;
}

function guidedCustomConfig(
  credential: OAuthCredential,
  clientId: string | undefined,
  secret: Record<string, unknown>,
): Oauth2ProviderConfigInput {
  // The spec's schema requires discoveryUrl for a guided credential; this guards
  // a spec written before that rule rather than a reachable state.
  if (!credential.discoveryUrl) {
    throw new ProjectStateError(
      `Credential '${credential.name}' needs either a discoveryUrl or a providerConfig ` +
        `to create its OAuth2 provider.`,
    );
  }
  // `scopes` is deliberately not forwarded: provider creation has no scopes
  // field, and the spec's scopes are consumed where the credential is used.
  return {
    customOauth2ProviderConfig: {
      oauthDiscovery: { discoveryUrl: credential.discoveryUrl },
      ...(clientId !== undefined && { clientId }),
      ...secret,
    },
  };
}

function missingSecret(
  name: string,
  envKey: string,
  refField: "secretRef" | "clientSecretRef",
  rootPath: string,
): ProjectStateError {
  return new ProjectStateError(
    `Credential '${name}' has no secret to create its provider with. Set ${envKey} in ` +
      `${join(rootPath, ENV_LOCAL_RELATIVE_PATH)} or in the environment you deploy from, or ` +
      `give the credential a '${refField}' in agentcore.json pointing at a secret you keep in ` +
      `AWS Secrets Manager.`,
  );
}

function missingPaymentSecrets(
  name: string,
  missing: string[],
  rootPath: string,
): ProjectStateError {
  return new ProjectStateError(
    `Credential '${name}' is missing the values its payment provider needs: ` +
      `${missing.join(", ")}. Set them in ${join(rootPath, ENV_LOCAL_RELATIVE_PATH)} or in the ` +
      `environment you deploy from.`,
  );
}

function requireArn(arn: string | undefined, provider: string): string {
  if (!arn) {
    throw new MalformedServiceResponseError(
      `Identity returned no credentialProviderArn for credential provider '${provider}'`,
    );
  }
  return arn;
}
