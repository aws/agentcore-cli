import { afterEach, describe, expect, test } from "bun:test";
import { ServerFarm, fakeSupervisor, get, post } from "./testkit";
import type { InspectorDeps } from "./types";

const farm = new ServerFarm();
afterEach(() => farm.close());

function deps(overrides: Partial<InspectorDeps> = {}): InspectorDeps {
  return { supervisor: fakeSupervisor(), ...overrides };
}

const memory = {
  name: "harness-memory",
  id: "memory-123",
  arn: "arn:aws:bedrock-agentcore:us-west-2:111122223333:memory/memory-123",
  deploymentStatus: "deployed" as const,
  strategies: [{ type: "SEMANTIC", namespaceTemplates: ["/users/{actorId}"] }],
};

describe("Inspector Memory routes", () => {
  test("probes the Memory API without requiring a real memory name", async () => {
    const { url } = await farm.inspector(
      deps({ memories: [memory], memoryRecords: { list: async () => [], search: async () => [] } }),
    );

    const response = await get(url, "/api/memory?memoryName=__probe__&namespace=__probe__");

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true, records: [] });
  });

  test("lists records for a known memory", async () => {
    const calls: unknown[] = [];
    const records = [
      {
        memoryRecordId: "record-1",
        content: "Remember this",
        memoryStrategyId: "semantic",
        namespaces: ["/users/ada"],
        createdAt: "2026-12-12T00:00:00.000Z",
      },
    ];
    const { url } = await farm.inspector(
      deps({
        memories: [memory],
        memoryRecords: {
          list: async (input) => {
            calls.push(input);
            return records;
          },
          search: async () => [],
        },
      }),
    );

    const response = await get(
      url,
      "/api/memory?memoryName=harness-memory&namespace=%2Fusers%2Fada",
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true, records });
    expect(calls).toEqual([{ memoryId: "memory-123", namespace: "/users/ada" }]);
  });

  test("searches records for a known memory", async () => {
    const calls: unknown[] = [];
    const records = [
      {
        memoryRecordId: "record-2",
        content: "A matching memory",
        memoryStrategyId: "semantic",
        namespaces: ["/users/ada"],
        createdAt: "2026-12-12T00:00:00.000Z",
        score: 0.9,
      },
    ];
    const { url } = await farm.inspector(
      deps({
        memories: [memory],
        memoryRecords: {
          list: async () => [],
          search: async (input) => {
            calls.push(input);
            return records;
          },
        },
      }),
    );

    const response = await post(url, "/api/memory/search", {
      memoryName: "harness-memory",
      namespace: "/users/ada",
      searchQuery: "favorite color",
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true, records });
    expect(calls).toEqual([
      { memoryId: "memory-123", namespace: "/users/ada", searchQuery: "favorite color" },
    ]);
  });

  test("rejects unknown memories and incomplete searches", async () => {
    const { url } = await farm.inspector(
      deps({ memories: [memory], memoryRecords: { list: async () => [], search: async () => [] } }),
    );

    const missing = await get(url, "/api/memory?memoryName=missing&namespace=%2Fusers%2Fada");
    expect(missing.status).toBe(404);

    const invalid = await post(url, "/api/memory/search", {
      memoryName: "harness-memory",
      namespace: "/users/ada",
      searchQuery: " ",
    });
    expect(invalid.status).toBe(400);
  });
});
