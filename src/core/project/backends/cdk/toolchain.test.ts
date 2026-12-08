import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("the Toolkit's asset publisher reads the schema emitted by the vended CDK library", async () => {
  // Loading the assembly alone is insufficient: Toolkit's asset publisher has
  // its own transitive schema dependency, which previously stayed on 54.x.
  const require = createRequire(import.meta.url);
  const toolkitRequire = createRequire(require.resolve("@aws-cdk/toolkit-lib"));
  const { AssetManifest } = toolkitRequire(
    "@aws-cdk/cdk-assets-lib",
  ) as typeof import("@aws-cdk/cdk-assets-lib");
  const directory = await mkdtemp(join(tmpdir(), "agentcore-assets-schema-"));
  try {
    const path = join(directory, "Stack.assets.json");
    await writeFile(
      path,
      JSON.stringify({
        version: "55.0.0",
        files: {
          template: {
            source: { path: "template.json", packaging: "file" },
            destinations: {
              target: {
                bucketName: "test-bootstrap-bucket",
                objectKey: "template.json",
                region: "us-west-2",
              },
            },
          },
        },
      }),
    );
    const manifest = AssetManifest.fromFile(path);
    expect(manifest.files).toHaveLength(1);
    expect(manifest.files[0]!.genericSource).toEqual({ path: "template.json", packaging: "file" });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}, 60_000);
