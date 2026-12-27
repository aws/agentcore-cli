import { describe, expect, test } from "bun:test";
import { ProjectStateError } from "../../../errors";
import { fakeCloudFormation, fakeTemplateStore } from "./migrate-test-support";
import {
  bootstrapBucket,
  MAX_TEMPLATE_BODY_BYTES,
  templateLocation,
  templateUrl,
} from "./templateStore";

describe("templateLocation", () => {
  test("passes a template inline up to the limit, and uploads a bigger one", async () => {
    const store = fakeTemplateStore();
    const small = await templateLocation({ Resources: {} }, "S", async () => store);
    expect(small.location).toEqual({ TemplateBody: '{"Resources":{}}' });

    // Exactly at the limit still fits.
    const padding = MAX_TEMPLATE_BODY_BYTES - JSON.stringify({ p: "" }).length;
    const atLimit = await templateLocation({ p: "x".repeat(padding) }, "S", async () => {
      throw new Error("An inline template must not open the bootstrap bucket");
    });
    expect("TemplateBody" in atLimit.location).toBe(true);

    const big = await templateLocation({ p: "x".repeat(padding + 1) }, "S", async () => store);
    expect(big.location).toEqual({ TemplateURL: `https://bootstrap.example/${store.puts[0]}` });
    await big.release();
    expect(store.removed).toEqual(store.puts);
  });
});

describe("bootstrapBucket", () => {
  const marker = "/cdk-bootstrap/custom/version";
  const application = {
    parameters: [{ ParameterKey: "BootstrapVersion", ParameterValue: marker, ResolvedValue: "30" }],
  };
  const defaultToolkit = { outputs: [{ OutputKey: "BucketName", OutputValue: "default-assets" }] };

  test("uses the deployed parameter's owner even when CDKToolkit is present", async () => {
    const owner = "StackSet-bootstrap-example";
    const cfn = fakeCloudFormation(
      {
        Application: application,
        CDKToolkit: defaultToolkit,
        [owner]: { outputs: [{ OutputKey: "BucketName", OutputValue: "org-managed-assets" }] },
      },
      { resourceOwners: { [marker]: owner } },
    );
    expect(await bootstrapBucket(cfn.create({ region: "us-east-1" } as never), "Application")).toBe(
      "org-managed-assets",
    );
  });

  test("keeps the default toolkit for legacy stacks without a version parameter", async () => {
    const cfn = fakeCloudFormation({ Application: {}, CDKToolkit: defaultToolkit });
    expect(await bootstrapBucket(cfn.create({ region: "us-east-1" } as never), "Application")).toBe(
      "default-assets",
    );
  });

  test("reports an unresolved bootstrap parameter without using another toolkit", async () => {
    const cfn = fakeCloudFormation({ Application: application, CDKToolkit: defaultToolkit });
    await expect(
      bootstrapBucket(cfn.create({ region: "us-east-1" } as never), "Application"),
    ).rejects.toThrow(marker);
  });

  test("identifies the bootstrap stack when its BucketName output is missing", async () => {
    const cfn = fakeCloudFormation(
      { Application: application, CustomToolkit: {} },
      { resourceOwners: { [marker]: "CustomToolkit" } },
    );
    const read = bootstrapBucket(cfn.create({ region: "us-east-1" } as never), "Application");
    await expect(read).rejects.toBeInstanceOf(ProjectStateError);
    await expect(read).rejects.toThrow(/CustomToolkit.*BucketName/);
  });
});

describe("templateUrl", () => {
  test("is path-style, in the region's partition", () => {
    expect(
      templateUrl("cdk-hnb659fds-assets-1-us-east-1", "us-east-1", "agentcore-migrate/S-1.json"),
    ).toBe(
      "https://s3.us-east-1.amazonaws.com/cdk-hnb659fds-assets-1-us-east-1/agentcore-migrate/S-1.json",
    );
    expect(templateUrl("b.with.dots", "cn-north-1", "k.json")).toBe(
      "https://s3.cn-north-1.amazonaws.com.cn/b.with.dots/k.json",
    );
  });
});
