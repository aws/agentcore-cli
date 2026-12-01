import { beforeAll, describe, expect, test } from "vitest";
import { CliRunner } from "../helpers/run";
import { TAGS } from "../constants";

const required = [
  "PAYMENT_TEST_MANAGER_ID",
  "PAYMENT_TEST_INTENT_ID",
  "PAYMENT_TEST_USER_ID",
  "PAYMENT_TEST_OTHER_USER_ID",
  "PAYMENT_TEST_REGION",
  "PAYMENT_TEST_CURRENCY",
] as const;

describe("read a sandbox payment intent", { tags: [TAGS.PAYMENT] }, () => {
  beforeAll(() => {
    const missing = required.filter((key) => !process.env[key]?.trim());
    if (missing.length)
      throw new Error(`Payment acceptance needs sandbox inputs: ${missing.join(", ")}`);
  });

  function args(userId: string): string[] {
    return [
      "payment",
      "intent",
      "get",
      "--manager-id",
      process.env.PAYMENT_TEST_MANAGER_ID!,
      "--intent-id",
      process.env.PAYMENT_TEST_INTENT_ID!,
      "--user-id",
      userId,
      "--region",
      process.env.PAYMENT_TEST_REGION!,
      "--json",
    ];
  }

  test("reads the buyer's intent with its original currency and decimal amount", async () => {
    const result = await new CliRunner().run(
      args(process.env.PAYMENT_TEST_USER_ID!),
      process.cwd(),
    );
    expect(result.exitCode).toBe(0);
    const { paymentIntent } = JSON.parse(result.stdout);
    expect(paymentIntent.paymentIntentId).toBe(process.env.PAYMENT_TEST_INTENT_ID);
    expect(paymentIntent.checkoutDetails.totalAmount.currency).toBe(
      process.env.PAYMENT_TEST_CURRENCY,
    );
    expect(typeof paymentIntent.checkoutDetails.totalAmount.value).toBe("string");
  });

  test("does not return the intent to another buyer", async () => {
    const result = await new CliRunner().run(
      args(process.env.PAYMENT_TEST_OTHER_USER_ID!),
      process.cwd(),
    );
    expect(result.exitCode).not.toBe(0);
    expect(result.stdout).not.toContain('"paymentIntent"');
  });
});
