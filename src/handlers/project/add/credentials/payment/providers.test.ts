import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toAddMerchantPaymentCredentialInput } from "./providers";
import {
  credentialEnvironmentVariableNames,
  CredentialSchema,
} from "../../../../../projectSchemas/credential";
import { ProjectSpecSchema } from "../../../../../projectSchemas/project";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});
const secretRef = { secretId: "merchant-secret", jsonKey: "key" };
const configurations = [
  { provider: "Stripe", publishableKey: "pk_test_example" },
  { provider: "PayPal", clientId: "merchant-client", environment: "SANDBOX" },
  {
    provider: "AmazonPay",
    merchantId: "merchant",
    storeId: "store",
    environment: "SANDBOX",
    amazonPayRegion: "EU",
  },
] as const;

describe("merchant payment credentials", () => {
  test.each([...configurations])(
    "persists %j references without suppressing identifiers",
    async (configuration) => {
      const input = await toAddMerchantPaymentCredentialInput({
        name: "merchant",
        configuration: { ...configuration, secretRef },
      });
      expect(input.resourceConfig).toEqual({
        authorizerType: "PaymentCredentialProvider",
        name: "merchant",
        provider: configuration.provider,
        secretRef,
      });
      expect(input.envEntries?.every((entry) => entry.value !== undefined)).toBe(true);
      const keys = credentialEnvironmentVariableNames(CredentialSchema.parse(input.resourceConfig));
      expect(
        keys.some(
          (key) =>
            key.endsWith("_SECRET") ||
            key.endsWith("_RESTRICTED_KEY") ||
            key.endsWith("_AUTHORIZATION_TOKEN"),
        ),
      ).toBe(false);
      if (configuration.provider === "AmazonPay")
        expect(keys).toContain("AGENTCORE_CREDENTIAL_MERCHANT_AMAZON_PAY_REGION");
      expect(JSON.stringify(CredentialSchema.parse(input.resourceConfig))).toBe(
        JSON.stringify(input.resourceConfig),
      );
    },
  );

  test.each([...configurations])(
    "keeps %j values outside project config",
    async (configuration) => {
      const directory = await mkdtemp(join(tmpdir(), "merchant-payment-"));
      directories.push(directory);
      const path = join(directory, "key");
      const secret = configuration.provider === "Stripe" ? "rk_test_example" : "example-value";
      await writeFile(path, `${secret}\n`);
      const input = await toAddMerchantPaymentCredentialInput({
        name: "merchant",
        configuration: { ...configuration, secret: `file://${path}` },
      });
      expect(JSON.stringify(input.resourceConfig)).not.toContain(secret);
      expect(input.envEntries?.some((entry) => entry.value === secret)).toBe(true);
    },
  );

  test.each(["NA", "EU"])(
    "accepts Amazon Pay %s independently of environment",
    async (amazonPayRegion) => {
      const input = await toAddMerchantPaymentCredentialInput({
        name: "merchant",
        configuration: { ...configurations[2], amazonPayRegion, environment: "LIVE", secretRef },
      });
      expect(input.envEntries).toContainEqual(
        expect.objectContaining({
          key: "AGENTCORE_CREDENTIAL_MERCHANT_AMAZON_PAY_REGION",
          value: amazonPayRegion,
        }),
      );
    },
  );

  test.each([
    { ...configurations[0], secret: "file:///does-not-exist", secretRef },
    { ...configurations[1], secret: "file:///does-not-exist", environment: "TEST" },
    { ...configurations[2], secret: "file:///does-not-exist", amazonPayRegion: "us-east-1" },
    { ...configurations[2], secret: "file:///does-not-exist", amazonPayRegion: "JP" },
    { ...configurations[0], secret: "raw-secret" },
    { ...configurations[0], secretRef: { secretId: "missing-key" } },
    { ...configurations[2], publicKeyId: "stale-model-field" },
    { ...configurations[0], clientId: "foreign-field" },
  ])("rejects invalid configuration before reading secrets: %j", async (configuration) => {
    await expect(
      toAddMerchantPaymentCredentialInput({ name: "merchant", configuration }),
    ).rejects.toThrow("Invalid payment configuration");
  });

  test("allows a missing secret to produce one scaffold placeholder", async () => {
    const input = await toAddMerchantPaymentCredentialInput({
      name: "merchant",
      configuration: configurations[1],
    });
    expect(
      input.envEntries?.filter((entry) => entry.value === undefined).map((entry) => entry.key),
    ).toEqual(["AGENTCORE_CREDENTIAL_MERCHANT_CLIENT_SECRET"]);
  });

  test("billing needs no credential and rejects credential and role inputs", () => {
    const project = {
      version: 2,
      name: "shop",
      payments: [{ name: "payments", connectors: [{ name: "billing", provider: "AwsBilling" }] }],
    };
    expect(ProjectSpecSchema.parse(project).payments?.[0]?.connectors[0]).toEqual({
      name: "billing",
      provider: "AwsBilling",
    });
    for (const invalid of [{ credentialName: "credential" }, { iamRoleArn: "role" }]) {
      expect(
        ProjectSpecSchema.safeParse({
          ...project,
          payments: [
            {
              name: "payments",
              connectors: [{ ...project.payments[0]!.connectors[0], ...invalid }],
            },
          ],
        }).success,
      ).toBe(false);
    }
  });
});
