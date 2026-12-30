import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import {
  ResourceNotFoundException,
  ValidationException,
  type GetApiKeyCredentialProviderResponse,
  type GetOauth2CredentialProviderResponse,
  type GetPaymentCredentialProviderResponse,
} from "@aws-sdk/client-bedrock-agentcore-control";
import type { Project, ProjectEvent } from "../../../../handlers/project/types";
import { ProjectSpecSchema } from "../../../../projectSchemas/project";
import type { CoreOptions } from "../../../types";
import { EnvLocalFile } from "../../envLocal";
import { v0Fixture } from "../../legacy/fixtures-test-support";
import {
  assertPaymentConnectorCredentials,
  createCredentialProvisioner,
  createCredentialRemover,
  orphanedCredentials,
  type CredentialProviderCalls,
  type CredentialProviderRef,
  type CredentialProvisionInput,
  type CredentialProvisioner,
  type DeployedCredential,
  type DeployedCredentials,
} from "./credentials";
import type { CdkCredentialProvider } from "./toolkit";

const REGION = "us-east-1";
const CREDENTIALS: CdkCredentialProvider = async () => ({
  accessKeyId: "access-key",
  secretAccessKey: "secret-key",
});
const OPTIONS: CoreOptions = { region: REGION, credentials: CREDENTIALS };
const INPUT: CredentialProvisionInput = {
  region: REGION,
  credentials: CREDENTIALS,
  targetName: "dev",
};

const API_KEY = { authorizerType: "ApiKeyCredentialProvider", name: "openai-key" } as const;
const DISCOVERY = "https://example.com/.well-known/openid-configuration";
const OAUTH = {
  authorizerType: "OAuthCredentialProvider",
  name: "my-oauth",
  clientId: "client-1",
  discoveryUrl: DISCOVERY,
  scopes: ["read"],
} as const;
const COINBASE = {
  authorizerType: "PaymentCredentialProvider",
  name: "wallet",
  provider: "CoinbaseCDP",
} as const;

/**
 * The names Identity sees: project, target, then the spec credential name. Spec names
 * and the `.env.local` variables derived from them are untouched by the scoping.
 */
const OPENAI_PROVIDER = "example_dev_openai-key";
const OAUTH_PROVIDER = "example_dev_my-oauth";
const WALLET_PROVIDER = "example-dev-wallet-02961cdcdac06c7f";
const OLD_WALLET_PROVIDER = "example_dev_wallet";
const PAY_PROVIDER = "example-dev-pay-a5e6e3eef03187be";
const paymentArn = (name: string) =>
  `arn:aws:bedrock-agentcore:us-east-1:123456789012:token-vault/default/paymentcredentialprovider/${name}`;

const tempDirectories: string[] = [];
afterEach(async () => {
  await Promise.all(
    tempDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function project(credentials: unknown[], envLocal?: string): Promise<Project> {
  const rootPath = await mkdtemp(join(tmpdir(), "agentcore-credentials-"));
  tempDirectories.push(rootPath);
  const file = new EnvLocalFile(rootPath);
  await mkdir(dirname(file.path), { recursive: true });
  if (envLocal !== undefined) await writeFile(file.path, envLocal);
  return {
    name: "example",
    rootPath,
    spec: ProjectSpecSchema.parse({ name: "example", version: 2, credentials }),
  };
}

/** The same project after `agentcore migrate` converted it from v0. */
async function migratedProject(credentials: unknown[], envLocal?: string): Promise<Project> {
  const base = await project(credentials, envLocal);
  return { ...base, spec: { ...base.spec, migratedFrom: "v1" } };
}

/** The same project loaded from a v0 `agentcore.json`. */
async function legacyProject(credentials: unknown[], envLocal?: string): Promise<Project> {
  const v0Spec = v0Fixture("baseline.json");
  return {
    ...(await project(credentials, envLocal)),
    legacy: { format: "v0", v0Spec },
  };
}

type ProviderKind = "apikey" | "oauth" | "payment";

/**
 * A provider as it exists in the fake account. Tests assert against these rather than
 * against a call log, so a change in how provisioning gets to this state does not
 * break them.
 */
type StoredProvider = {
  credentialProviderArn?: string;
  clientSecretArn?: string;
  /** The vendor Identity reports for OAuth and payment providers. */
  credentialProviderVendor?: string;
  /** The request body this provider was last written with; absent if never written. */
  config?: unknown;
  providerConfigurationOutput?: GetPaymentCredentialProviderResponse["providerConfigurationOutput"];
  /** How this run last touched it; absent when it was left exactly as found. */
  operation?: "created" | "updated";
};

/** Overrides for the paths that only a failing or incomplete Identity produces. */
type Behavior = {
  /** Thrown by every lookup, in place of reporting what the account holds. */
  getFails?: Error;
  /** The ARNs every write returns, in place of fully populated ones. */
  writeReturns?: DeployedCredential;
  /** Thrown by every deletion. */
  deleteFails?: Error;
  /** Thrown when the named provider would be created. */
  createFailsFor?: string;
  /** Service rejects source/config fields when the external-secrets feature is disabled. */
  externalSecretsDisabled?: boolean;
};

/** A provider already in the fake account, optionally one of a specific vendor. */
type ExistingProvider = DeployedCredential & {
  credentialProviderVendor?: string;
  providerConfigurationOutput?: GetPaymentCredentialProviderResponse["providerConfigurationOutput"];
};

/**
 * An in-memory Identity account: providers can be looked up, created, updated and
 * deleted, and the resulting contents are what tests assert on.
 *
 * `deleted` is tracked separately because a provider that was created and then rolled
 * back is indistinguishable from one that was never created by looking at the
 * contents alone, and that distinction is the whole point of the rollback path. It
 * records which kind's delete was called, since Identity has one per kind.
 */
function account(
  existing: Record<string, ExistingProvider> = {},
  behavior: Behavior = {},
  processEnv: Record<string, string | undefined> = {},
) {
  const providers = new Map<string, StoredProvider>(
    Object.entries(existing).map(([name, provider]) => [name, { ...provider }]),
  );
  const deleted: { kind: ProviderKind; name: string }[] = [];
  const optionsSeen: CoreOptions[] = [];

  const lookup = (name: string, options: CoreOptions): StoredProvider => {
    optionsSeen.push(options);
    if (behavior.getFails) throw behavior.getFails;
    const found = providers.get(name);
    if (!found) throw new ResourceNotFoundException({ $metadata: {}, message: "not found" });
    return found;
  };

  const tagsByArn = new Map<string, Record<string, string>>();
  const write = (
    kind: ProviderKind,
    name: string,
    config: unknown,
    operation: "created" | "updated",
    options: CoreOptions,
  ): StoredProvider => {
    optionsSeen.push(options);
    if (operation === "created" && behavior.createFailsFor === name) {
      throw new Error(`create ${name} failed`);
    }
    if (kind === "payment" && behavior.externalSecretsDisabled) {
      const input = config as {
        providerConfigurationInput: Record<string, Record<string, unknown>>;
      };
      if (
        Object.values(input.providerConfigurationInput).some((fields) =>
          Object.keys(fields).some((key) => key.endsWith("Source") || key.endsWith("Config")),
        )
      ) {
        throw new ValidationException({
          $metadata: {},
          message: "External secrets are disabled",
          reason: "FieldValidationFailed",
        });
      }
    }
    const arns = {
      credentialProviderArn: `arn:${kind}:${name}`,
      clientSecretArn: `arn:secret:${name}`,
    } satisfies DeployedCredential;
    if (operation === "created") {
      const { tags, ...fields } = config as { tags?: Record<string, string> };
      if (tags) tagsByArn.set(arns.credentialProviderArn, tags);
      config = fields;
    }
    const stored: StoredProvider = { ...arns, config, operation };
    providers.set(name, stored);
    return behavior.writeReturns ?? stored;
  };

  const remove = (kind: ProviderKind, name: string, options: CoreOptions) => {
    optionsSeen.push(options);
    if (behavior.deleteFails) throw behavior.deleteFails;
    // Identity reports deleting a provider that is not there by throwing, which is how
    // rollback tells a provider it never created from one it created and has now
    // removed. Recording the delete regardless would hide that difference.
    if (!providers.delete(name)) {
      throw new ResourceNotFoundException({ $metadata: {}, message: "not found" });
    }
    deleted.push({ kind, name });
  };

  // The three provider families carry their secret ARN under different response
  // fields, so each maps the stored provider onto its own response shape.
  const asApiKey = (provider: StoredProvider) =>
    ({
      credentialProviderArn: provider.credentialProviderArn,
      ...(provider.clientSecretArn && {
        apiKeySecretArn: { secretArn: provider.clientSecretArn },
      }),
    }) as GetApiKeyCredentialProviderResponse;

  const asOauth2 = (provider: StoredProvider) =>
    ({
      credentialProviderArn: provider.credentialProviderArn,
      ...(provider.clientSecretArn && { clientSecretArn: { secretArn: provider.clientSecretArn } }),
      ...(provider.credentialProviderVendor && {
        credentialProviderVendor: provider.credentialProviderVendor,
      }),
    }) as GetOauth2CredentialProviderResponse;

  const asPayment = (provider: StoredProvider) => {
    const input = provider.config as
      | {
          providerConfigurationInput?: Record<string, Record<string, unknown>>;
        }
      | undefined;
    // Identity returns source metadata, not plaintext secrets. The feature gate can
    // omit it; an initial provider can explicitly supply that older response shape.
    const output =
      input?.providerConfigurationInput &&
      Object.fromEntries(
        Object.entries(input.providerConfigurationInput).map(([key, fields]) => [
          key,
          Object.fromEntries(
            Object.entries(fields).flatMap(([field, value]) => {
              if (field.endsWith("Source")) return [[field, value]];
              if (["restrictedKey", "clientSecret", "authorizationToken"].includes(field)) {
                return [[`${field}Source`, "MANAGED"]];
              }
              return [];
            }),
          ),
        ]),
      );
    return {
      credentialProviderArn: provider.credentialProviderArn,
      ...(provider.credentialProviderVendor && {
        credentialProviderVendor: provider.credentialProviderVendor,
      }),
      providerConfigurationOutput:
        provider.providerConfigurationOutput ??
        (behavior.externalSecretsDisabled ? undefined : output),
    } as GetPaymentCredentialProviderResponse;
  };

  const client: CredentialProviderCalls = {
    async listTagsForResource(arn, options) {
      optionsSeen.push(options);
      return tagsByArn.get(arn);
    },
    async getApiKeyCredentialProvider(name, options) {
      return asApiKey(lookup(name, options));
    },
    async createApiKeyCredentialProvider(input, options) {
      return asApiKey(write("apikey", input.name ?? "", input, "created", options));
    },
    async updateApiKeyCredentialProvider(input, options) {
      return asApiKey(write("apikey", input.name ?? "", input, "updated", options));
    },
    async deleteApiKeyCredentialProvider(name, options) {
      remove("apikey", name, options);
      return {};
    },
    async getOauth2CredentialProvider(name, options) {
      return asOauth2(lookup(name, options));
    },
    async createOauth2CredentialProvider(input, options) {
      return asOauth2(write("oauth", input.name ?? "", input, "created", options));
    },
    async updateOauth2CredentialProvider(input, options) {
      return asOauth2(write("oauth", input.name ?? "", input, "updated", options));
    },
    async deleteOauth2CredentialProvider(name, options) {
      remove("oauth", name, options);
      return {};
    },
    async getPaymentCredentialProvider(name, options) {
      return asPayment(lookup(name, options));
    },
    async createPaymentCredentialProvider(input, options) {
      return asPayment(write("payment", input.name ?? "", input, "created", options));
    },
    async updatePaymentCredentialProvider(input, options) {
      return asPayment(write("payment", input.name ?? "", input, "updated", options));
    },
    async deletePaymentCredentialProvider(name, options) {
      remove("payment", name, options);
      return {};
    },
  };

  return {
    client,
    deleted,
    optionsSeen,
    provision: createCredentialProvisioner(client, processEnv),
    /** What the account holds once the run is over. */
    contents: () => Object.fromEntries(providers),
    /** The request body a single provider was last written with. */
    configFor: (name: string) => providers.get(name)?.config,
  };
}

/** The step messages in order, so an assertion names what it expects rather than a shape. */
function stepMessages(events: ProjectEvent[]): string[] {
  return events.flatMap((event) => (event.type === "step" ? [event.message] : []));
}

async function collect(
  generator: AsyncGenerator<ProjectEvent, void>,
): Promise<{ events: ProjectEvent[] }> {
  const events: ProjectEvent[] = [];
  while (true) {
    const next = await generator.next();
    if (next.done) return { events };
    events.push(next.value);
  }
}

async function run(
  provision: CredentialProvisioner,
  input: Project,
  target: CredentialProvisionInput = INPUT,
): Promise<{ events: ProjectEvent[]; result: DeployedCredentials }> {
  const generator = provision(input, target);
  const events: ProjectEvent[] = [];
  while (true) {
    const next = await generator.next();
    if (next.done) return { events, result: next.value };
    events.push(next.value as ProjectEvent);
  }
}

/** Drains a provisioning run that is expected to throw, keeping the events it emitted. */
async function runFailing(
  provision: CredentialProvisioner,
  input: Project,
): Promise<{ events: ProjectEvent[]; error: Error }> {
  const generator = provision(input, INPUT);
  const events: ProjectEvent[] = [];
  try {
    while (true) {
      const next = await generator.next();
      if (next.done) throw new Error("expected provisioning to fail");
      events.push(next.value);
    }
  } catch (error) {
    return { events, error: error as Error };
  }
}

const CREATED_OPENAI = {
  credentialProviderArn: `arn:apikey:${OPENAI_PROVIDER}`,
  clientSecretArn: `arn:secret:${OPENAI_PROVIDER}`,
};

/**
 * The form a provisioned provider is recorded in: the ARNs Identity reported plus the
 * kind of provider they belong to, which a teardown reads back to know what it owns.
 */
const recordedAs = (
  authorizerType: NonNullable<DeployedCredential["authorizerType"]>,
  arns: Omit<DeployedCredential, "authorizerType">,
): DeployedCredential => ({ ...arns, authorizerType });

describe("createCredentialProvisioner", () => {
  test("touches Identity not at all for a project without credentials", async () => {
    const subject = account();

    const { events, result } = await run(subject.provision, await project([]));

    expect(result).toEqual({});
    expect(events).toEqual([]);
    expect(subject.optionsSeen).toEqual([]);
  });

  test("runs every call against the target's own region and credentials", async () => {
    const subject = account();
    const input = await project([API_KEY], "AGENTCORE_CREDENTIAL_OPENAI_KEY='sk-live'\n");

    await run(subject.provision, input);

    expect(subject.optionsSeen.length).toBeGreaterThan(0);
    expect(subject.optionsSeen).toEqual(subject.optionsSeen.map(() => OPTIONS));
  });

  test("creates an API key provider under the target-scoped name, recorded under the spec name", async () => {
    const subject = account();
    const input = await project([API_KEY]);
    const file = new EnvLocalFile(input.rootPath);
    await file.insertIfNew([
      { key: "AGENTCORE_CREDENTIAL_OPENAI_KEY", value: "sk-live", comment: "API key" },
    ]);
    expect(await Bun.file(file.path).text()).not.toContain("sk-live");
    await writeFile(
      file.path,
      (await Bun.file(file.path).text()) + "SOME_API_KEY=enc:v1:unrelated\n",
    );

    const { events, result } = await run(subject.provision, input);

    expect(events).toEqual([
      { type: "step", message: `preparing credential provider '${OPENAI_PROVIDER}'` },
    ]);
    expect(subject.contents()).toEqual({
      [OPENAI_PROVIDER]: {
        ...CREATED_OPENAI,
        operation: "created",
        config: { name: OPENAI_PROVIDER, apiKey: "sk-live" },
      },
    });
    expect(result).toEqual({
      "openai-key": recordedAs("ApiKeyCredentialProvider", CREATED_OPENAI),
    });
  });

  test("refuses an unreadable encrypted secret before calling Identity", async () => {
    const subject = account();
    const input = await project([API_KEY], "AGENTCORE_CREDENTIAL_OPENAI_KEY='enc:v1:broken'\n");
    await expect(run(subject.provision, input)).rejects.toThrow(/Could not decrypt/);
    expect(subject.optionsSeen).toEqual([]);
  });

  test("creates an API key provider from a Secrets Manager reference", async () => {
    const secretRef = { secretId: "prod/openai", jsonKey: "apiKey" };
    const subject = account();
    const input = await project([{ ...API_KEY, secretRef }]);

    await run(subject.provision, input);

    expect(subject.configFor(OPENAI_PROVIDER)).toEqual({
      name: OPENAI_PROVIDER,
      apiKeySecretConfig: secretRef,
      apiKeySecretSource: "EXTERNAL",
    });
  });

  test("takes a secret from the environment when .env.local has none", async () => {
    const subject = account({}, {}, { AGENTCORE_CREDENTIAL_OPENAI_KEY: "sk-from-env" });
    const input = await project([API_KEY]);

    await run(subject.provision, input);

    expect(subject.configFor(OPENAI_PROVIDER)).toEqual({
      name: OPENAI_PROVIDER,
      apiKey: "sk-from-env",
    });
  });

  test("prefers the environment over .env.local, ignoring unrelated variables", async () => {
    const subject = account(
      {},
      {},
      { AGENTCORE_CREDENTIAL_OPENAI_KEY: "sk-from-env", HOME: "/should/not/matter" },
    );
    const input = await project(
      [API_KEY],
      "AGENTCORE_CREDENTIAL_OPENAI_KEY=enc:v1:broken\nSOME_API_KEY=enc:v1:unrelated\n",
    );

    await run(subject.provision, input);

    expect(subject.configFor(OPENAI_PROVIDER)).toEqual({
      name: OPENAI_PROVIDER,
      apiKey: "sk-from-env",
    });
  });

  test("names the variable and file to fix when an API key secret is missing", async () => {
    const subject = account();
    const input = await project([API_KEY]);

    await expect(run(subject.provision, input)).rejects.toThrow(
      new RegExp(
        `AGENTCORE_CREDENTIAL_OPENAI_KEY[\\s\\S]*${join(input.rootPath, "agentcore", ".env.local").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[\\s\\S]*secretRef`,
      ),
    );
  });

  test("fails before touching Identity when the scoped provider name exceeds the cap", async () => {
    const name = "k".repeat(128);
    const subject = account();
    const input = await project(
      [API_KEY, { ...API_KEY, name }],
      "AGENTCORE_CREDENTIAL_OPENAI_KEY='sk-live'\n",
    );

    await expect(run(subject.provision, input)).rejects.toThrow(
      `Credential '${name}' would create a credential provider named 'example_dev_${name}' ` +
        `for target 'dev', which is 140 characters. Provider names are at most 128 characters.`,
    );
    expect(subject.optionsSeen).toEqual([]);
  });

  test("updates a provider that already exists with the current secret", async () => {
    const subject = account({
      [OPENAI_PROVIDER]: {
        credentialProviderArn: "arn:existing",
        clientSecretArn: "arn:existing/s",
      },
    });
    const input = await project([API_KEY], "AGENTCORE_CREDENTIAL_OPENAI_KEY='sk-rotated'\n");

    const { result } = await run(subject.provision, input);

    expect(subject.contents()).toEqual({
      [OPENAI_PROVIDER]: {
        ...CREATED_OPENAI,
        operation: "updated",
        config: { name: OPENAI_PROVIDER, apiKey: "sk-rotated" },
      },
    });
    expect(result).toEqual({
      "openai-key": recordedAs("ApiKeyCredentialProvider", CREATED_OPENAI),
    });
  });

  test("updates an existing OAuth provider with the current client secret", async () => {
    const subject = account({ [OAUTH_PROVIDER]: { credentialProviderArn: "arn:existing" } });
    const input = await project([OAUTH], "AGENTCORE_CREDENTIAL_MY_OAUTH_CLIENT_SECRET='rotated'\n");

    await run(subject.provision, input);

    expect(subject.contents()[OAUTH_PROVIDER]?.operation).toBe("updated");
    expect(subject.configFor(OAUTH_PROVIDER)).toEqual({
      name: OAUTH_PROVIDER,
      credentialProviderVendor: "CustomOauth2",
      oauth2ProviderConfigInput: {
        customOauth2ProviderConfig: {
          oauthDiscovery: { discoveryUrl: DISCOVERY },
          clientId: "client-1",
          clientSecret: "rotated",
        },
      },
    });
  });

  test("leaves an existing provider alone when no secret is available locally", async () => {
    const existing = { credentialProviderArn: "arn:existing", clientSecretArn: "arn:existing/s" };
    const subject = account({ [OPENAI_PROVIDER]: existing });
    // No .env.local entry and no secretRef: there is nothing to push, so the
    // provider keeps whatever secret it holds rather than failing the deploy.
    const input = await project([API_KEY]);

    const { result } = await run(subject.provision, input);

    // Untouched: no operation recorded against it, and its ARNs are the ones it had.
    expect(subject.contents()).toEqual({ [OPENAI_PROVIDER]: existing });
    expect(result).toEqual({ "openai-key": recordedAs("ApiKeyCredentialProvider", existing) });
  });

  test("updates a provider backed by an external secret reference", async () => {
    const secretRef = { secretId: "prod/openai", jsonKey: "apiKey" };
    const subject = account({ [OPENAI_PROVIDER]: { credentialProviderArn: "arn:existing" } });
    const input = await project([{ ...API_KEY, secretRef }]);

    await run(subject.provision, input);

    expect(subject.contents()[OPENAI_PROVIDER]?.operation).toBe("updated");
    expect(subject.configFor(OPENAI_PROVIDER)).toEqual({
      name: OPENAI_PROVIDER,
      apiKeySecretConfig: secretRef,
      apiKeySecretSource: "EXTERNAL",
    });
  });

  test("records a provider that has no secret ARN without one", async () => {
    const subject = account({ [OPENAI_PROVIDER]: { credentialProviderArn: "arn:existing" } });
    const input = await project([API_KEY]);

    const { result } = await run(subject.provision, input);

    expect(result).toEqual({
      "openai-key": recordedAs("ApiKeyCredentialProvider", {
        credentialProviderArn: "arn:existing",
      }),
    });
  });

  test("fails when Identity returns a provider without an ARN", async () => {
    const subject = account({}, { writeReturns: {} as DeployedCredential });
    const input = await project([API_KEY], "AGENTCORE_CREDENTIAL_OPENAI_KEY='sk-live'\n");

    await expect(run(subject.provision, input)).rejects.toThrow(
      `no credentialProviderArn for credential provider '${OPENAI_PROVIDER}'`,
    );
  });

  test("propagates a lookup failure that is not a missing provider", async () => {
    const denied = Object.assign(new Error("denied"), { name: "AccessDeniedException" });
    const subject = account({}, { getFails: denied });
    const input = await project([API_KEY], "AGENTCORE_CREDENTIAL_OPENAI_KEY='sk-live'\n");

    await expect(run(subject.provision, input)).rejects.toBe(denied);
  });

  test("creates a guided OAuth2 provider without forwarding scopes", async () => {
    const subject = account();
    const input = await project([OAUTH], "AGENTCORE_CREDENTIAL_MY_OAUTH_CLIENT_SECRET='shh'\n");

    const { result } = await run(subject.provision, input);

    expect(subject.contents()[OAUTH_PROVIDER]?.operation).toBe("created");
    expect(subject.configFor(OAUTH_PROVIDER)).toEqual({
      name: OAUTH_PROVIDER,
      credentialProviderVendor: "CustomOauth2",
      oauth2ProviderConfigInput: {
        customOauth2ProviderConfig: {
          oauthDiscovery: { discoveryUrl: DISCOVERY },
          clientId: "client-1",
          clientSecret: "shh",
        },
      },
    });
    expect(result["my-oauth"]).toEqual(
      recordedAs("OAuthCredentialProvider", {
        credentialProviderArn: `arn:oauth:${OAUTH_PROVIDER}`,
        clientSecretArn: `arn:secret:${OAUTH_PROVIDER}`,
      }),
    );
  });

  test("falls back to the legacy _CLIENT_ID variable when the spec has no clientId", async () => {
    const subject = account();
    // An older CLI kept the client id in .env.local, not agentcore.json.
    const { clientId: _dropped, ...withoutClientId } = OAUTH;
    const input = await project(
      [withoutClientId],
      "AGENTCORE_CREDENTIAL_MY_OAUTH_CLIENT_SECRET='shh'\n" +
        "AGENTCORE_CREDENTIAL_MY_OAUTH_CLIENT_ID='legacy-client'\n",
    );

    await run(subject.provision, input);

    expect(subject.configFor(OAUTH_PROVIDER)).toEqual({
      name: OAUTH_PROVIDER,
      credentialProviderVendor: "CustomOauth2",
      oauth2ProviderConfigInput: {
        customOauth2ProviderConfig: {
          oauthDiscovery: { discoveryUrl: DISCOVERY },
          clientId: "legacy-client",
          clientSecret: "shh",
        },
      },
    });
  });

  test("injects the secret into a spec-supplied provider config", async () => {
    const subject = account();
    const input = await project(
      [
        {
          authorizerType: "OAuthCredentialProvider",
          name: "vendored",
          vendor: "GoogleOauth2",
          providerConfig: {
            googleOauth2ProviderConfig: { clientId: "google-client" },
          },
        },
      ],
      "AGENTCORE_CREDENTIAL_VENDORED_CLIENT_SECRET='g-secret'\n",
    );

    await run(subject.provision, input);

    expect(subject.configFor("example_dev_vendored")).toEqual({
      name: "example_dev_vendored",
      credentialProviderVendor: "GoogleOauth2",
      oauth2ProviderConfigInput: {
        googleOauth2ProviderConfig: { clientId: "google-client", clientSecret: "g-secret" },
      },
    });
  });

  test("passes an OAuth secret reference through as an external secret", async () => {
    const clientSecretRef = { secretId: "prod/oauth", jsonKey: "clientSecret" };
    const subject = account();
    const input = await project([{ ...OAUTH, clientSecretRef }]);

    await run(subject.provision, input);

    expect(subject.configFor(OAUTH_PROVIDER)).toEqual({
      name: OAUTH_PROVIDER,
      credentialProviderVendor: "CustomOauth2",
      oauth2ProviderConfigInput: {
        customOauth2ProviderConfig: {
          oauthDiscovery: { discoveryUrl: DISCOVERY },
          clientId: "client-1",
          clientSecretConfig: clientSecretRef,
          clientSecretSource: "EXTERNAL",
        },
      },
    });
  });

  test("rejects a provider config that is not a single vendor object", async () => {
    const subject = account();
    const input = await project(
      [
        {
          authorizerType: "OAuthCredentialProvider",
          name: "two-vendors",
          vendor: "GoogleOauth2",
          providerConfig: {
            googleOauth2ProviderConfig: { clientId: "a" },
            githubOauth2ProviderConfig: { clientId: "b" },
          },
        },
      ],
      "AGENTCORE_CREDENTIAL_TWO_VENDORS_CLIENT_SECRET='s'\n",
    );

    await expect(run(subject.provision, input)).rejects.toThrow(/exactly one vendor config object/);
  });

  test("creates a Coinbase payment provider from the vendor's variables", async () => {
    const subject = account();
    const input = await project(
      [COINBASE],
      "AGENTCORE_CREDENTIAL_WALLET_API_KEY_ID='key-1'\n" +
        "AGENTCORE_CREDENTIAL_WALLET_API_KEY_SECRET='key-secret'\n" +
        "AGENTCORE_CREDENTIAL_WALLET_WALLET_SECRET='wallet-secret'\n",
    );

    const { result } = await run(subject.provision, input);

    expect(subject.contents()[WALLET_PROVIDER]?.operation).toBe("created");
    expect(subject.configFor(WALLET_PROVIDER)).toEqual({
      name: WALLET_PROVIDER,
      credentialProviderVendor: "CoinbaseCDP",
      providerConfigurationInput: {
        coinbaseCdpConfiguration: {
          apiKeyId: "key-1",
          apiKeySecret: "key-secret",
          walletSecret: "wallet-secret",
        },
      },
    });
    // A payment provider holds several secrets, each under its own vendor field, so
    // only the provider ARN is recorded.
    expect(result).toEqual({
      wallet: recordedAs("PaymentCredentialProvider", {
        credentialProviderArn: `arn:payment:${WALLET_PROVIDER}`,
      }),
    });
  });

  test("uses a connector-compatible name for a new credential containing underscores", async () => {
    const subject = account();
    const input = await project(
      [{ ...COINBASE, name: "wallet_us" }],
      "AGENTCORE_CREDENTIAL_WALLET_US_API_KEY_ID='key-1'\n" +
        "AGENTCORE_CREDENTIAL_WALLET_US_API_KEY_SECRET='key-secret'\n" +
        "AGENTCORE_CREDENTIAL_WALLET_US_WALLET_SECRET='wallet-secret'\n",
    );

    await run(subject.provision, input, { ...INPUT, targetName: "dev-stage" });

    const [name] = Object.keys(subject.contents());
    expect(name).toMatch(/^example-dev-stage-wallet-us-[a-f0-9]{16}$/);
    expect(name).toMatch(/^[a-zA-Z0-9.-]+$/);
  });

  test("reuses the recorded physical name of an existing payment provider", async () => {
    const arn = paymentArn(OLD_WALLET_PROVIDER);
    const subject = account({ [OLD_WALLET_PROVIDER]: { credentialProviderArn: arn } });
    const input = await project([COINBASE]);

    const { result } = await run(subject.provision, input, {
      ...INPUT,
      recorded: { wallet: { credentialProviderArn: arn } },
    });

    expect(Object.keys(subject.contents())).toEqual([OLD_WALLET_PROVIDER]);
    expect(result.wallet?.credentialProviderArn).toBe(arn);
    expect(subject.contents()[OLD_WALLET_PROVIDER]?.operation).toBeUndefined();
  });

  test("fails before writing when an old payment provider is not recorded for the target", async () => {
    const oldProvider = { credentialProviderArn: paymentArn(OLD_WALLET_PROVIDER) };
    const subject = account({ [OLD_WALLET_PROVIDER]: oldProvider });
    const input = await project(
      [API_KEY, COINBASE],
      "AGENTCORE_CREDENTIAL_OPENAI_KEY='sk-live'\n" +
        "AGENTCORE_CREDENTIAL_WALLET_API_KEY_ID='key-1'\n" +
        "AGENTCORE_CREDENTIAL_WALLET_API_KEY_SECRET='key-secret'\n" +
        "AGENTCORE_CREDENTIAL_WALLET_WALLET_SECRET='wallet-secret'\n",
    );

    await expect(run(subject.provision, input)).rejects.toThrow(
      `Payment credential 'wallet' has no provider recorded for target 'dev' in ` +
        `agentcore/.cli/deployed-state.json, but provider '${OLD_WALLET_PROVIDER}' exists in AWS. ` +
        `Restore the target's deployed-state.json entry, or delete that provider if unused, ` +
        `then re-deploy.`,
    );
    expect(subject.contents()).toEqual({ [OLD_WALLET_PROVIDER]: oldProvider });
  });

  test("keeps normalized payment names distinct after the display prefix is truncated", async () => {
    const names = ["w".repeat(127) + "x", "w".repeat(127) + "y"];
    const processEnv = Object.fromEntries(
      names.flatMap((name) => [
        [`AGENTCORE_CREDENTIAL_${name.toUpperCase()}_API_KEY_ID`, "key-1"],
        [`AGENTCORE_CREDENTIAL_${name.toUpperCase()}_API_KEY_SECRET`, "key-secret"],
        [`AGENTCORE_CREDENTIAL_${name.toUpperCase()}_WALLET_SECRET`, "wallet-secret"],
      ]),
    );
    const subject = account({}, {}, processEnv);
    const input = await project(names.map((name) => ({ ...COINBASE, name })));

    await run(subject.provision, input);

    const physicalNames = Object.keys(subject.contents());
    expect(physicalNames).toHaveLength(2);
    expect(new Set(physicalNames).size).toBe(2);
    expect(physicalNames.every((name) => name.length <= 128)).toBe(true);
    expect(physicalNames.every((name) => /^[a-zA-Z0-9.-]+$/.test(name))).toBe(true);
  });

  test("updates an existing StripePrivy payment provider", async () => {
    const subject = account({ [PAY_PROVIDER]: { credentialProviderArn: "arn:existing" } });
    const input = await project(
      [{ authorizerType: "PaymentCredentialProvider", name: "pay", provider: "StripePrivy" }],
      "AGENTCORE_CREDENTIAL_PAY_APP_ID='app-1'\n" +
        "AGENTCORE_CREDENTIAL_PAY_APP_SECRET='app-secret'\n" +
        "AGENTCORE_CREDENTIAL_PAY_AUTHORIZATION_PRIVATE_KEY='priv-key'\n" +
        "AGENTCORE_CREDENTIAL_PAY_AUTHORIZATION_ID='auth-1'\n",
    );

    await run(subject.provision, input);

    expect(subject.contents()[PAY_PROVIDER]?.operation).toBe("updated");
    expect(subject.configFor(PAY_PROVIDER)).toEqual({
      name: PAY_PROVIDER,
      credentialProviderVendor: "StripePrivy",
      providerConfigurationInput: {
        stripePrivyConfiguration: {
          appId: "app-1",
          appSecret: "app-secret",
          authorizationPrivateKey: "priv-key",
          authorizationId: "auth-1",
        },
      },
    });
  });

  test("names every payment variable that is unset", async () => {
    const subject = account();
    const input = await project([COINBASE], "AGENTCORE_CREDENTIAL_WALLET_API_KEY_ID='key-1'\n");

    await expect(run(subject.provision, input)).rejects.toThrow(
      /AGENTCORE_CREDENTIAL_WALLET_API_KEY_SECRET, AGENTCORE_CREDENTIAL_WALLET_WALLET_SECRET/,
    );
  });

  test("leaves an existing payment provider alone when its variables are unset", async () => {
    const existing = { credentialProviderArn: "arn:existing" };
    const subject = account({ [WALLET_PROVIDER]: existing });
    const input = await project([COINBASE]);

    const { result } = await run(subject.provision, input);

    expect(subject.contents()).toEqual({ [WALLET_PROVIDER]: existing });
    expect(result).toEqual({ wallet: recordedAs("PaymentCredentialProvider", existing) });
  });

  test("refuses an existing OAuth provider that belongs to another vendor", async () => {
    // The scoped name is taken in this account by a Google provider, and the
    // credential declares a custom one. Reusing it would record an unrelated
    // provider as this credential.
    const subject = account({
      [OAUTH_PROVIDER]: {
        credentialProviderArn: `arn:oauth:${OAUTH_PROVIDER}`,
        credentialProviderVendor: "GoogleOauth2",
      },
    });
    const input = await project([OAUTH]);

    await expect(run(subject.provision, input)).rejects.toThrow(
      new RegExp(
        `Credential 'my-oauth' declares vendor 'CustomOauth2'.*provider named '${OAUTH_PROVIDER}' ` +
          `already exists in this account with vendor 'GoogleOauth2'`,
        "s",
      ),
    );
    // Refused during resolution, so the existing provider is untouched.
    expect(subject.contents()[OAUTH_PROVIDER]?.operation).toBeUndefined();
  });

  test("refuses an existing payment provider that belongs to another vendor", async () => {
    const subject = account({
      [WALLET_PROVIDER]: {
        credentialProviderArn: `arn:payment:${WALLET_PROVIDER}`,
        credentialProviderVendor: "StripePrivy",
      },
    });
    // No local values either, which is the case that previously reused the ARN
    // silently rather than failing.
    const input = await project([COINBASE]);

    await expect(run(subject.provision, input)).rejects.toThrow(
      /declares vendor 'CoinbaseCDP'.*already exists in this account with vendor 'StripePrivy'/s,
    );
    expect(subject.contents()[WALLET_PROVIDER]?.operation).toBeUndefined();
  });

  test("refuses a vendor mismatch even when it would only update the provider", async () => {
    const subject = account({
      [WALLET_PROVIDER]: {
        credentialProviderArn: `arn:payment:${WALLET_PROVIDER}`,
        credentialProviderVendor: "StripePrivy",
      },
    });
    const input = await project(
      [COINBASE],
      "AGENTCORE_CREDENTIAL_WALLET_API_KEY_ID='key-1'\n" +
        "AGENTCORE_CREDENTIAL_WALLET_API_KEY_SECRET='key-secret'\n" +
        "AGENTCORE_CREDENTIAL_WALLET_WALLET_SECRET='wallet-secret'\n",
    );

    await expect(run(subject.provision, input)).rejects.toThrow(/already exists in this account/);
    // Pushing Coinbase configuration at a Stripe provider is refused too.
    expect(subject.contents()[WALLET_PROVIDER]?.operation).toBeUndefined();
  });

  test("records the kind of provider each ARN belongs to", async () => {
    const subject = account();
    const input = await project(
      [API_KEY, OAUTH],
      "AGENTCORE_CREDENTIAL_OPENAI_KEY='sk-live'\n" +
        "AGENTCORE_CREDENTIAL_MY_OAUTH_CLIENT_SECRET='shh'\n",
    );

    const { result } = await run(subject.provision, input);

    // A teardown reads these back to know which providers it owns.
    expect(result["openai-key"]?.authorizerType).toBe("ApiKeyCredentialProvider");
    expect(result["my-oauth"]?.authorizerType).toBe("OAuthCredentialProvider");
  });

  test("creates nothing when a later credential's secret is missing", async () => {
    const subject = account();
    // First credential's secret is present; the second's is not.
    const input = await project(
      [API_KEY, { authorizerType: "ApiKeyCredentialProvider", name: "other-key" }],
      "AGENTCORE_CREDENTIAL_OPENAI_KEY='sk-live'\n",
    );

    await expect(run(subject.provision, input)).rejects.toThrow(/AGENTCORE_CREDENTIAL_OTHER_KEY/);
    // The missing secret is caught before the first create, so the account is
    // untouched rather than half-provisioned.
    expect(subject.contents()).toEqual({});
  });
});

describe("createCredentialProvisioner rollback", () => {
  const TWO_KEYS = [API_KEY, { authorizerType: "ApiKeyCredentialProvider", name: "other-key" }];
  const OTHER_PROVIDER = "example_dev_other-key";
  const BOTH_SECRETS =
    "AGENTCORE_CREDENTIAL_OPENAI_KEY='sk-live'\n" + "AGENTCORE_CREDENTIAL_OTHER_KEY='sk-other'\n";

  test("keeps a same-name provider created by another deploy after the lookup", async () => {
    const subject = account({});
    const create = subject.client.createApiKeyCredentialProvider;
    subject.client.createApiKeyCredentialProvider = async (input, options) => {
      await create({ ...input, tags: { "agentcore:deploy-id": "another-deploy" } }, options);
      throw new Error("create response lost");
    };
    const input = await project([API_KEY], BOTH_SECRETS);
    const { error } = await runFailing(subject.provision, input);
    expect(error.message).toBe("create response lost");
    expect(subject.deleted).toEqual([]);
    expect(subject.contents()[OPENAI_PROVIDER]).toBeDefined();
  });

  test("removes its own provider when the create response is lost", async () => {
    const subject = account({});
    const create = subject.client.createApiKeyCredentialProvider;
    subject.client.createApiKeyCredentialProvider = async (input, options) => {
      await create(input, options);
      throw new Error("create response lost");
    };
    const input = await project([API_KEY], BOTH_SECRETS);
    const { error } = await runFailing(subject.provision, input);
    expect(error.message).toBe("create response lost");
    expect(subject.deleted).toEqual([{ kind: "apikey", name: OPENAI_PROVIDER }]);
  });

  for (const reason of ["missing tag", "access denied"]) {
    test(`skips deletion and preserves the original failure on ${reason}`, async () => {
      const subject = account({}, { createFailsFor: OTHER_PROVIDER });
      subject.client.listTagsForResource = async () => {
        if (reason === "access denied") throw new Error(reason);
        return {};
      };
      const input = await project(TWO_KEYS, BOTH_SECRETS);
      const { error, events } = await runFailing(subject.provision, input);
      expect(error.message).toBe(`create ${OTHER_PROVIDER} failed`);
      expect(subject.deleted).toEqual([]);
      expect(subject.contents()[OPENAI_PROVIDER]).toBeDefined();
      expect(stepMessages(events).at(-1)).toContain(OPENAI_PROVIDER);
    });
  }

  test("uses a different ownership tag for each provisioning run", async () => {
    const ids = new Set<string>();
    for (const name of ["first", "second"]) {
      const subject = account();
      const create = subject.client.createApiKeyCredentialProvider;
      subject.client.createApiKeyCredentialProvider = async (input, options) => {
        const id = input.tags?.["agentcore:deploy-id"];
        if (id) ids.add(id);
        return create(input, options);
      };
      await run(
        subject.provision,
        await project([API_KEY], `AGENTCORE_CREDENTIAL_OPENAI_KEY=${name}`),
      );
    }
    expect(ids.size).toBe(2);
  });

  test("deletes what it created when a later provider fails", async () => {
    const subject = account({}, { createFailsFor: OTHER_PROVIDER });
    const input = await project(TWO_KEYS, BOTH_SECRETS);

    // The failure the user needs to see is the one that stopped the deploy.
    const { error } = await runFailing(subject.provision, input);

    expect(error.message).toBe(`create ${OTHER_PROVIDER} failed`);
    expect(subject.deleted).toEqual([{ kind: "apikey", name: OPENAI_PROVIDER }]);
    expect(subject.contents()).toEqual({});
  });

  for (const scenario of [
    {
      label: "API key",
      credential: API_KEY,
      provider: OPENAI_PROVIDER,
      env: "AGENTCORE_CREDENTIAL_OPENAI_KEY=example",
    },
    {
      label: "OAuth",
      credential: OAUTH,
      provider: "example_dev_my-oauth",
      env: "AGENTCORE_CREDENTIAL_MY_OAUTH_CLIENT_SECRET=example",
    },
    {
      label: "payment",
      credential: { authorizerType: "PaymentCredentialProvider", name: "pay", provider: "Stripe" },
      provider: PAY_PROVIDER,
      env: "AGENTCORE_CREDENTIAL_PAY_RESTRICTED_KEY=rk_test_example",
    },
  ]) {
    test(`${scenario.label} rolls back a fulfilled create even when its response lacks an ARN`, async () => {
      const subject = account({}, { writeReturns: {} as DeployedCredential });
      const input = await project([scenario.credential], scenario.env);
      const { error } = await runFailing(subject.provision, input);
      expect(error.message).toMatch(/no credentialProviderArn/);
      expect(subject.deleted.map(({ name }) => name)).toEqual([scenario.provider]);
      expect(subject.contents()).toEqual({});
    });
  }

  test("does not delete a provider it only updated", async () => {
    const subject = account(
      { [OPENAI_PROVIDER]: { credentialProviderArn: "arn:existing" } },
      { createFailsFor: OTHER_PROVIDER },
    );
    const input = await project(TWO_KEYS, BOTH_SECRETS);

    const { error } = await runFailing(subject.provision, input);

    expect(error.message).toBe(`create ${OTHER_PROVIDER} failed`);
    // Undoing an update would need the secret the provider held before, which the
    // CLI never had, so the pre-existing provider is left as this deploy set it.
    expect(subject.deleted).toEqual([]);
    expect(subject.contents()[OPENAI_PROVIDER]?.operation).toBe("updated");
  });

  test("reports a provider it created but could not delete", async () => {
    const subject = account(
      {},
      { createFailsFor: OTHER_PROVIDER, deleteFails: new Error("access denied") },
    );
    const input = await project(TWO_KEYS, BOTH_SECRETS);

    const { events, error } = await runFailing(subject.provision, input);

    expect(error.message).toBe(`create ${OTHER_PROVIDER} failed`);
    const messages = stepMessages(events);
    expect(messages[messages.length - 1]).toMatch(
      new RegExp(
        `Could not remove credential provider '${OPENAI_PROVIDER}'.*access denied.*next deploy`,
        "s",
      ),
    );
    // The provider it could not delete is still there, which is what the message says.
    expect(subject.contents()[OPENAI_PROVIDER]?.operation).toBe("created");
  });
});

describe("orphanedCredentials", () => {
  test("keeps recorded providers the spec dropped, skipping declared and untyped ones", async () => {
    // `svc` predates the CLI recording the provider kind, so it was named by the bare
    // credential name and nothing exists under the scoped name to delete.
    const recorded: DeployedCredentials = {
      "openai-key": recordedAs("ApiKeyCredentialProvider", { credentialProviderArn: "arn:apikey" }),
      wallet: recordedAs("PaymentCredentialProvider", { credentialProviderArn: "arn:payment" }),
      svc: { credentialProviderArn: "arn:legacy" },
    };
    const input = await project([COINBASE]);

    expect(orphanedCredentials(recorded, input.spec.credentials)).toEqual([
      { name: "openai-key", authorizerType: "ApiKeyCredentialProvider" },
    ]);
  });

  test("retains an old payment provider while declared and identifies it when removed", async () => {
    const recorded = {
      wallet: recordedAs("PaymentCredentialProvider", {
        credentialProviderArn: paymentArn(OLD_WALLET_PROVIDER),
      }),
    };
    const input = await project([COINBASE]);

    expect(orphanedCredentials(recorded, input.spec.credentials)).toEqual([]);
    expect(orphanedCredentials(recorded, [])).toEqual([
      {
        name: "wallet",
        authorizerType: "PaymentCredentialProvider",
        physicalName: OLD_WALLET_PROVIDER,
      },
    ]);
  });
});

test("a manual connector can reuse a compatible recorded payment ARN", async () => {
  const input = await project([COINBASE]);
  input.spec = ProjectSpecSchema.parse({
    ...input.spec,
    payments: [
      {
        name: "MyPayments",
        connectors: [{ name: "Coinbase", provider: "CoinbaseCDP", credentialName: "wallet" }],
      },
    ],
  });

  expect(() =>
    assertPaymentConnectorCredentials(input, "dev", {
      wallet: recordedAs("PaymentCredentialProvider", {
        credentialProviderArn: paymentArn("manually-created-wallet"),
      }),
    }),
  ).not.toThrow();
});

describe("createCredentialRemover", () => {
  async function remove(
    subject: ReturnType<typeof account>,
    providers: CredentialProviderRef[],
  ): Promise<{ events: ProjectEvent[] }> {
    const input = await project([]);
    return collect(createCredentialRemover(subject.client)(input, { ...INPUT, providers }));
  }

  test("deletes every kind of provider under its scoped name", async () => {
    const subject = account({
      [OPENAI_PROVIDER]: { credentialProviderArn: `arn:apikey:${OPENAI_PROVIDER}` },
      [OAUTH_PROVIDER]: { credentialProviderArn: `arn:oauth:${OAUTH_PROVIDER}` },
      [WALLET_PROVIDER]: { credentialProviderArn: `arn:payment:${WALLET_PROVIDER}` },
    });

    const { events } = await remove(subject, [API_KEY, OAUTH, COINBASE]);

    // Each kind goes through its own delete call, since Identity has one per kind.
    expect(subject.deleted).toEqual([
      { kind: "apikey", name: OPENAI_PROVIDER },
      { kind: "oauth", name: OAUTH_PROVIDER },
      { kind: "payment", name: WALLET_PROVIDER },
    ]);
    expect(subject.contents()).toEqual({});
    expect(stepMessages(events)).toEqual([
      `removing credential provider '${OPENAI_PROVIDER}'`,
      `removing credential provider '${OAUTH_PROVIDER}'`,
      `removing credential provider '${WALLET_PROVIDER}'`,
    ]);
    expect(subject.optionsSeen).toEqual([OPTIONS, OPTIONS, OPTIONS]);
  });

  test("treats a provider that is already gone as removed", async () => {
    const notFound = new ResourceNotFoundException({ $metadata: {}, message: "not found" });
    const subject = account({}, { deleteFails: notFound });

    const { events } = await remove(subject, [COINBASE]);

    expect(events).toEqual([
      { type: "step", message: `removing credential provider '${WALLET_PROVIDER}'` },
    ]);
  });

  test("deletes the recorded old physical name after the credential is removed", async () => {
    const subject = account({
      [OLD_WALLET_PROVIDER]: { credentialProviderArn: paymentArn(OLD_WALLET_PROVIDER) },
      [WALLET_PROVIDER]: { credentialProviderArn: paymentArn(WALLET_PROVIDER) },
    });
    const removed = orphanedCredentials(
      {
        wallet: recordedAs("PaymentCredentialProvider", {
          credentialProviderArn: paymentArn(OLD_WALLET_PROVIDER),
        }),
      },
      [],
    );

    await remove(subject, removed);

    expect(subject.deleted).toEqual([{ kind: "payment", name: OLD_WALLET_PROVIDER }]);
    expect(Object.keys(subject.contents())).toEqual([WALLET_PROVIDER]);
  });

  test("reports a provider it could not delete, naming the command that deletes its kind", async () => {
    const existing = { credentialProviderArn: "arn:apikey" };
    const subject = account(
      { [OPENAI_PROVIDER]: existing },
      { deleteFails: new Error("still in use") },
    );

    const { events } = await remove(subject, [API_KEY]);

    expect(stepMessages(events)[1]).toMatch(
      new RegExp(
        `Could not remove credential provider '${OPENAI_PROVIDER}'.*in use.*` +
          `delete-api-key-credential-provider`,
      ),
    );
    expect(subject.contents()).toEqual({ [OPENAI_PROVIDER]: existing });
  });
});

describe("projects migrated from v0", () => {
  test("keep the bare credential name v0 created the provider under", async () => {
    const existing = { credentialProviderArn: "arn:apikey:openai-key" };
    const subject = account({ "openai-key": existing });

    const { result } = await run(
      subject.provision,
      await migratedProject([API_KEY], "AGENTCORE_CREDENTIAL_OPENAI_KEY='sk-live'\n"),
    );

    expect(Object.keys(subject.contents())).toEqual(["openai-key"]);
    expect(subject.contents()["openai-key"]?.operation).toBe("updated");
    expect(result["openai-key"]?.credentialProviderArn).toBe("arn:apikey:openai-key");
  });

  test("a new target deploys when another target uses the bare payment provider", async () => {
    const oldProvider = { credentialProviderArn: paymentArn("wallet") };
    const subject = account({ wallet: oldProvider });
    const input = await migratedProject(
      [COINBASE],
      "AGENTCORE_CREDENTIAL_WALLET_API_KEY_ID='key-1'\n" +
        "AGENTCORE_CREDENTIAL_WALLET_API_KEY_SECRET='key-secret'\n" +
        "AGENTCORE_CREDENTIAL_WALLET_WALLET_SECRET='wallet-secret'\n",
    );

    const { result } = await run(subject.provision, input, {
      ...INPUT,
      targetName: "prod",
    });

    expect(subject.contents().wallet).toEqual(oldProvider);
    expect(result.wallet?.credentialProviderArn).toMatch(
      /^arn:payment:example-prod-wallet-[a-f0-9]{16}$/,
    );
  });

  test("never delete API key or OAuth providers, which v0 projects may share", async () => {
    const subject = account({ "openai-key": { credentialProviderArn: "arn:apikey:openai-key" } });

    await collect(
      createCredentialRemover(subject.client)(await migratedProject([]), {
        ...INPUT,
        providers: [API_KEY],
      }),
    );

    expect(subject.deleted).toEqual([]);
    expect(Object.keys(subject.contents())).toEqual(["openai-key"]);
  });
});

describe("v0 projects", () => {
  // The v0 CLI named every provider by the bare credential name, and the agent code it
  // deployed looks providers up by that name, so a v0 project keeps it.
  const COINBASE_ENV =
    "AGENTCORE_CREDENTIAL_WALLET_API_KEY_ID='key-1'\n" +
    "AGENTCORE_CREDENTIAL_WALLET_API_KEY_SECRET='secret-1'\n" +
    "AGENTCORE_CREDENTIAL_WALLET_WALLET_SECRET='wallet-1'\n";

  test("creates providers under the bare credential name, recorded under the spec name", async () => {
    const subject = account();
    const input = await legacyProject(
      [API_KEY, COINBASE],
      "AGENTCORE_CREDENTIAL_OPENAI_KEY='sk-live'\n" + COINBASE_ENV,
    );

    const { events, result } = await run(subject.provision, input);

    expect(stepMessages(events)).toEqual([
      "preparing credential provider 'openai-key'",
      "preparing credential provider 'wallet'",
    ]);
    expect(Object.keys(subject.contents())).toEqual(["openai-key", "wallet"]);
    expect(subject.configFor("openai-key")).toEqual({ name: "openai-key", apiKey: "sk-live" });
    expect(result).toEqual({
      "openai-key": recordedAs("ApiKeyCredentialProvider", {
        credentialProviderArn: "arn:apikey:openai-key",
        clientSecretArn: "arn:secret:openai-key",
      }),
      wallet: recordedAs("PaymentCredentialProvider", {
        credentialProviderArn: "arn:payment:wallet",
      }),
    });
  });

  test("updates the provider v0 created rather than creating a scoped one", async () => {
    const subject = account({ "my-oauth": { credentialProviderArn: "arn:oauth:my-oauth" } });
    const input = await legacyProject(
      [OAUTH],
      "AGENTCORE_CREDENTIAL_MY_OAUTH_CLIENT_SECRET='rotated'\n",
    );

    const { result } = await run(subject.provision, input);

    expect(Object.keys(subject.contents())).toEqual(["my-oauth"]);
    expect(subject.contents()["my-oauth"]?.operation).toBe("updated");
    expect(result["my-oauth"]?.credentialProviderArn).toBe("arn:oauth:my-oauth");
  });

  test("reuses the provider v0 created when no secret is available locally", async () => {
    const existing = { credentialProviderArn: "arn:apikey:openai-key" };
    const subject = account({ "openai-key": existing });

    const { result } = await run(subject.provision, await legacyProject([API_KEY]));

    expect(subject.contents()).toEqual({ "openai-key": existing });
    expect(result).toEqual({ "openai-key": recordedAs("ApiKeyCredentialProvider", existing) });
  });

  test("rolls back a provider it created under the bare name", async () => {
    const subject = account({}, { createFailsFor: "wallet" });
    const input = await legacyProject(
      [API_KEY, COINBASE],
      "AGENTCORE_CREDENTIAL_OPENAI_KEY='sk-live'\n" + COINBASE_ENV,
    );

    await runFailing(subject.provision, input);

    expect(subject.deleted).toEqual([{ kind: "apikey", name: "openai-key" }]);
  });

  test("never deletes API key or OAuth providers, which v0 projects may share", async () => {
    const subject = account({
      "openai-key": { credentialProviderArn: "arn:apikey:openai-key" },
      "my-oauth": { credentialProviderArn: "arn:oauth:my-oauth" },
      wallet: { credentialProviderArn: "arn:payment:wallet" },
    });
    const input = await legacyProject([]);

    const { events } = await collect(
      createCredentialRemover(subject.client)(input, {
        ...INPUT,
        providers: [API_KEY, OAUTH, COINBASE],
      }),
    );

    // Payment providers are removed as v0's teardown removed them, by the bare name.
    expect(subject.deleted).toEqual([{ kind: "payment", name: "wallet" }]);
    expect(Object.keys(subject.contents())).toEqual(["openai-key", "my-oauth"]);
    expect(stepMessages(events)).toEqual([
      "Leaving credential provider 'openai-key' in place: v0 projects can share it",
      "Leaving credential provider 'my-oauth' in place: v0 projects can share it",
      "removing credential provider 'wallet'",
    ]);
  });
});

describe("merchant payment reconciliation", () => {
  const external = { secretId: "merchant-secret", jsonKey: "key" };
  const configurations = [
    {
      provider: "Stripe",
      fields: { RESTRICTED_KEY: "rk_test_example", PUBLISHABLE_KEY: "pk_test_example" },
      configKey: "stripeConfiguration",
      secretKey: "restrictedKey",
    },
    {
      provider: "PayPal",
      fields: {
        CLIENT_ID: "merchant-client",
        CLIENT_SECRET: "example-secret",
        ENVIRONMENT: "SANDBOX",
      },
      configKey: "payPalConfiguration",
      secretKey: "clientSecret",
    },
    {
      provider: "AmazonPay",
      fields: {
        MERCHANT_ID: "merchant",
        STORE_ID: "store",
        AUTHORIZATION_TOKEN: "example-token",
        ENVIRONMENT: "LIVE",
        AMAZON_PAY_REGION: "EU",
      },
      configKey: "amazonPayConfiguration",
      secretKey: "authorizationToken",
    },
  ] as const;
  for (const configuration of configurations) {
    for (const reference of [false, true]) {
      test(`${configuration.provider} ${reference ? "external" : "managed"} creates then updates without touching external secrets`, async () => {
        const env = Object.entries(configuration.fields)
          .map(([key, value]) => `AGENTCORE_CREDENTIAL_PAY_${key}=${value}`)
          .join("\n");
        const proj = await project(
          [
            {
              authorizerType: "PaymentCredentialProvider",
              name: "pay",
              provider: configuration.provider,
              ...(reference && { secretRef: external }),
            },
          ],
          env,
        );
        const subject = account();
        await run(subject.provision, proj);
        const created = subject.contents()[PAY_PROVIDER]!;
        const input = created.config as {
          providerConfigurationInput: Record<string, Record<string, unknown>>;
        };
        const config = input.providerConfigurationInput[configuration.configKey]!;
        expect(
          config[reference ? `${configuration.secretKey}Config` : configuration.secretKey],
        ).toEqual(
          reference
            ? external
            : Object.values(configuration.fields).find(
                (value) => value.startsWith("rk_") || value.startsWith("example-"),
              ),
        );
        expect(config[`${configuration.secretKey}Source`]).toBe(reference ? "EXTERNAL" : undefined);
        if (configuration.provider === "AmazonPay") expect(config.amazonPayRegion).toBe("EU");
        expect(created.operation).toBe("created");
        await run(subject.provision, proj);
        expect(subject.contents()[PAY_PROVIDER]?.operation).toBe("updated");
        expect(subject.deleted).toEqual([]);
      });
    }
  }

  for (const configuration of configurations) {
    for (const existingExternal of [false, true]) {
      test(`${configuration.provider} rejects ${existingExternal ? "EXTERNAL to MANAGED" : "MANAGED to EXTERNAL"} before any provider writes`, async () => {
        const env = Object.entries(configuration.fields)
          .map(([key, value]) => `AGENTCORE_CREDENTIAL_PAY_${key}=${value}`)
          .join("\n");
        const credential = {
          authorizerType: "PaymentCredentialProvider" as const,
          name: "pay",
          provider: configuration.provider,
        };
        const subject = account();
        await run(
          subject.provision,
          await project([{ ...credential, ...(existingExternal && { secretRef: external }) }], env),
        );
        const before = subject.contents();
        const changed = await project(
          [API_KEY, { ...credential, ...(!existingExternal && { secretRef: external }) }],
          `${env}\nAGENTCORE_CREDENTIAL_OPENAI_KEY=example`,
        );

        await expect(run(subject.provision, changed)).rejects.toThrow(
          /cannot change.*MANAGED.*EXTERNAL|cannot change.*EXTERNAL.*MANAGED/,
        );
        expect(subject.contents()).toEqual(before);
        expect(subject.deleted).toEqual([]);
      });
    }

    for (const source of ["MANAGED", "EXTERNAL"] as const) {
      test(`${configuration.provider} rotates ${source} material without changing ownership`, async () => {
        const credential = {
          authorizerType: "PaymentCredentialProvider" as const,
          name: "pay",
          provider: configuration.provider,
          ...(source === "EXTERNAL" && { secretRef: external }),
        };
        const env = Object.entries(configuration.fields)
          .map(([key, value]) => `AGENTCORE_CREDENTIAL_PAY_${key}=${value}`)
          .join("\n");
        const subject = account();
        await run(subject.provision, await project([credential], env));
        const arn = subject.contents()[PAY_PROVIDER]!.credentialProviderArn;
        const rotatedEnv = env
          .replace("rk_test_example", "rk_test_rotated")
          .replace("example-secret", "rotated-secret")
          .replace("example-token", "rotated-token");
        const rotatedRef = { secretId: "replacement", jsonKey: "new-key" };
        await run(
          subject.provision,
          await project(
            [{ ...credential, ...(source === "EXTERNAL" && { secretRef: rotatedRef }) }],
            rotatedEnv,
          ),
        );
        expect(subject.contents()[PAY_PROVIDER]?.credentialProviderArn).toBe(arn);
        expect(subject.contents()[PAY_PROVIDER]?.operation).toBe("updated");
        const body = subject.configFor(PAY_PROVIDER) as {
          providerConfigurationInput: Record<string, Record<string, unknown>>;
        };
        const fields = body.providerConfigurationInput[configuration.configKey]!;
        expect(
          fields[
            source === "EXTERNAL" ? `${configuration.secretKey}Config` : configuration.secretKey
          ],
        ).toEqual(
          source === "EXTERNAL"
            ? rotatedRef
            : configuration.provider === "Stripe"
              ? "rk_test_rotated"
              : configuration.provider === "PayPal"
                ? "rotated-secret"
                : "rotated-token",
        );
        expect(subject.deleted).toEqual([]);
      });
    }

    for (const reference of [false, true]) {
      test(`${configuration.provider} does not infer an omitted source for ${reference ? "external" : "managed"} updates`, async () => {
        const credential = {
          authorizerType: "PaymentCredentialProvider" as const,
          name: "pay",
          provider: configuration.provider,
          ...(reference && { secretRef: external }),
        };
        const env = Object.entries(configuration.fields)
          .map(([key, value]) => `AGENTCORE_CREDENTIAL_PAY_${key}=${value}`)
          .join("\n");
        const subject = account({
          [PAY_PROVIDER]: {
            credentialProviderArn: paymentArn(PAY_PROVIDER),
            credentialProviderVendor: configuration.provider,
            // JSON key presence must not be interpreted as a source discriminator.
            providerConfigurationOutput: {
              [configuration.configKey]: {
                [`${configuration.secretKey}JsonKey`]: "key",
              },
            } as unknown as GetPaymentCredentialProviderResponse["providerConfigurationOutput"],
          },
        });
        await run(subject.provision, await project([credential], env));
        expect(subject.contents()[PAY_PROVIDER]?.operation).toBe("updated");
        expect(subject.deleted).toEqual([]);
      });
    }

    test(`${configuration.provider} managed create and update work without external-secrets support`, async () => {
      const credential = {
        authorizerType: "PaymentCredentialProvider" as const,
        name: "pay",
        provider: configuration.provider,
      };
      const env = Object.entries(configuration.fields)
        .map(([key, value]) => `AGENTCORE_CREDENTIAL_PAY_${key}=${value}`)
        .join("\n");
      const subject = account({}, { externalSecretsDisabled: true });
      const input = await project([credential], env);
      await run(subject.provision, input);
      await run(subject.provision, input);
      expect(subject.contents()[PAY_PROVIDER]?.operation).toBe("updated");
      expect(subject.deleted).toEqual([]);
    });
  }

  test("external PayPal secret still requires client ID and environment", async () => {
    const proj = await project([
      {
        authorizerType: "PaymentCredentialProvider",
        name: "pay",
        provider: "PayPal",
        secretRef: external,
      },
    ]);
    const subject = account();
    await expect(run(subject.provision, proj)).rejects.toThrow(
      "AGENTCORE_CREDENTIAL_PAY_CLIENT_ID, AGENTCORE_CREDENTIAL_PAY_ENVIRONMENT",
    );
    expect(Object.keys(subject.contents()).length).toBe(0);
  });

  test.each(["us-east-1", "JP"])(
    "invalid merchant region %s fails before any provider writes",
    async (region) => {
      const proj = await project(
        [
          API_KEY,
          {
            authorizerType: "PaymentCredentialProvider",
            name: "pay",
            provider: "AmazonPay",
            secretRef: external,
          },
        ],
        [
          "AGENTCORE_CREDENTIAL_OPENAI_KEY=example",
          "AGENTCORE_CREDENTIAL_PAY_MERCHANT_ID=merchant",
          "AGENTCORE_CREDENTIAL_PAY_STORE_ID=store",
          "AGENTCORE_CREDENTIAL_PAY_ENVIRONMENT=SANDBOX",
          `AGENTCORE_CREDENTIAL_PAY_AMAZON_PAY_REGION=${region}`,
        ].join("\n"),
      );
      const subject = account();
      await expect(run(subject.provision, proj)).rejects.toThrow("merchant region");
      expect(Object.keys(subject.contents()).length).toBe(0);
    },
  );
});

test("merchant empty placeholders report missing values", async () => {
  const proj = await project(
    [{ authorizerType: "PaymentCredentialProvider", name: "pay", provider: "AmazonPay" }],
    "AGENTCORE_CREDENTIAL_PAY_ENVIRONMENT=''\nAGENTCORE_CREDENTIAL_PAY_AMAZON_PAY_REGION=''\nAGENTCORE_CREDENTIAL_PAY_AUTHORIZATION_TOKEN=''",
  );
  await expect(run(account().provision, proj)).rejects.toThrow("missing the values");
});

test("external Stripe source ignores stale local restricted key", async () => {
  const proj = await project(
    [
      {
        authorizerType: "PaymentCredentialProvider",
        name: "pay",
        provider: "Stripe",
        secretRef: { secretId: "merchant", jsonKey: "key" },
      },
    ],
    "AGENTCORE_CREDENTIAL_PAY_RESTRICTED_KEY=stale\nAGENTCORE_CREDENTIAL_PAY_PUBLISHABLE_KEY=pk_test_example",
  );
  const subject = account();
  await run(subject.provision, proj);
  expect(subject.contents()[PAY_PROVIDER]?.config).toEqual({
    name: PAY_PROVIDER,
    credentialProviderVendor: "Stripe",
    providerConfigurationInput: {
      stripeConfiguration: {
        restrictedKeyConfig: { secretId: "merchant", jsonKey: "key" },
        restrictedKeySource: "EXTERNAL",
        publishableKey: "pk_test_example",
      },
    },
  });
});

test("a changed external source cannot be silently skipped for an existing merchant provider", async () => {
  const proj = await project([
    {
      authorizerType: "PaymentCredentialProvider",
      name: "pay",
      provider: "PayPal",
      secretRef: { secretId: "replacement", jsonKey: "key" },
    },
  ]);
  const subject = account({
    [PAY_PROVIDER]: {
      credentialProviderArn: paymentArn(PAY_PROVIDER),
      credentialProviderVendor: "PayPal",
    },
  });
  await expect(run(subject.provision, proj)).rejects.toThrow("missing the values");
  expect(subject.contents()[PAY_PROVIDER]?.operation).toBeUndefined();
  expect(subject.deleted).toEqual([]);
});

test.each(["PayPal", "AmazonPay"] as const)(
  "incomplete %s scaffold fails deployment before provider writes",
  async (provider) => {
    const proj = await project([
      { authorizerType: "PaymentCredentialProvider", name: "pay", provider },
    ]);
    const subject = account();
    await expect(run(subject.provision, proj)).rejects.toThrow("missing the values");
    expect(Object.keys(subject.contents())).toEqual([]);
  },
);
