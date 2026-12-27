import { describe, expect, it } from "bun:test";
import { PaymentConnectorSchema, PaymentManagerSchema } from "./payment";

describe("payment connector schema", () => {
  it("accepts manual connectors with implicit or explicit provisioning mode", () => {
    const connector = {
      name: "coinbase",
      provider: "CoinbaseCDP",
      credentialName: "coinbase-credential",
    };

    expect(PaymentConnectorSchema.safeParse(connector).success).toBe(true);
    expect(
      PaymentConnectorSchema.safeParse({ ...connector, provisionMode: "MANUAL" }).success,
    ).toBe(true);
  });

  it("accepts Coinbase Quick Create without a credential", () => {
    expect(
      PaymentConnectorSchema.safeParse({
        name: "coinbase",
        provider: "CoinbaseCDP",
        provisionMode: "QUICK_CREATE",
      }).success,
    ).toBe(true);
  });

  it("rejects StripePrivy Quick Create and Quick Create credential references", () => {
    expect(
      PaymentConnectorSchema.safeParse({
        name: "stripe",
        provider: "StripePrivy",
        provisionMode: "QUICK_CREATE",
      }).success,
    ).toBe(false);
    expect(
      PaymentConnectorSchema.safeParse({
        name: "coinbase",
        provider: "CoinbaseCDP",
        provisionMode: "QUICK_CREATE",
        credentialName: "unexpected",
      }).success,
    ).toBe(false);
  });
});

describe("payment manager custom validation", () => {
  it("requires JWT authorizer configuration only for CUSTOM_JWT", () => {
    expect(
      PaymentManagerSchema.safeParse({
        name: "payments",
        authorizerType: "CUSTOM_JWT",
      }).success,
    ).toBe(false);
    expect(
      PaymentManagerSchema.safeParse({
        name: "payments",
        authorizerType: "CUSTOM_JWT",
        authorizerConfiguration: {
          customJWTAuthorizer: {
            discoveryUrl: "https://example.com/.well-known/openid-configuration",
          },
        },
      }).success,
    ).toBe(true);
  });

  it("rejects duplicate connector names within one manager", () => {
    const connector = {
      name: "duplicate",
      provider: "CoinbaseCDP",
      credentialName: "credential",
    };

    expect(
      PaymentManagerSchema.safeParse({
        name: "payments",
        connectors: [connector, connector],
      }).success,
    ).toBe(false);
  });

  it.each([
    [
      "a discovery URL without the OIDC well-known suffix",
      {
        authorizerType: "CUSTOM_JWT",
        authorizerConfiguration: {
          customJWTAuthorizer: { discoveryUrl: "https://example.com/discovery" },
        },
      },
    ],
    [
      "an invalid scope",
      {
        authorizerType: "CUSTOM_JWT",
        authorizerConfiguration: {
          customJWTAuthorizer: {
            discoveryUrl: "https://example.com/.well-known/openid-configuration",
            allowedScopes: ["scope with spaces"],
          },
        },
      },
    ],
    ["a description containing punctuation", { description: "Payments!" }],
    ["a description longer than 4096 characters", { description: "a".repeat(4097) }],
    ["a whitespace-only default spend limit", { defaultSpendLimit: "  " }],
  ])("rejects %s", (_label, overrides) => {
    expect(
      PaymentManagerSchema.safeParse({
        name: "payments",
        connectors: [],
        ...overrides,
      }).success,
    ).toBe(false);
  });

  it("accepts an empty persisted spend limit from released projects", () => {
    expect(
      PaymentManagerSchema.safeParse({
        name: "payments",
        connectors: [],
        defaultSpendLimit: "",
      }).success,
    ).toBe(true);
  });
});

describe("AWS Billing connector schema", () => {
  it("accepts billing without a credential in implicit or explicit manual mode", () => {
    const connector = { name: "billing", provider: "AwsBilling" } as const;
    expect(PaymentConnectorSchema.parse(connector)).toEqual(connector);
    expect(PaymentConnectorSchema.parse({ ...connector, provisionMode: "MANUAL" })).toEqual({
      ...connector,
      provisionMode: "MANUAL",
    });
  });

  it.each([
    { credentialName: "merchant-secret" },
    { provisionMode: "QUICK_CREATE" },
    { awsBillingIamRoleArn: "arn:aws:iam::123456789012:role/unexpected" },
    { roleArn: "arn:aws:iam::123456789012:role/unexpected" },
  ])("rejects billing credential, quick-create or role input %j", (extra) => {
    expect(
      PaymentConnectorSchema.safeParse({ name: "billing", provider: "AwsBilling", ...extra })
        .success,
    ).toBe(false);
  });
});
