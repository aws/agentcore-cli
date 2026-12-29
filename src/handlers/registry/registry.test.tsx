import { expect, mock, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { CoreClient } from "../../core";
import {
  createSilentLogger,
  fixtureFactories,
  TestGlobalConfigAccessor,
  testIO,
} from "../../testing";
import { createRootHandler } from "../index";

function setup(response: unknown = {}, stdin?: string) {
  const logger = createSilentLogger();
  const control = mock(async (_command: { input: unknown }) => response);
  const data = mock(async (_command: { input: unknown }) => response);
  const createRegistryControlClient = mock(async () => ({ send: control }) as never);
  const createRegistryDataClient = mock(async () => ({ send: data }) as never);
  const core = new CoreClient({
    ...fixtureFactories(import.meta.dir),
    createRegistryControlClient,
    createRegistryDataClient,
    logger,
  });
  const output = testIO();
  if (stdin !== undefined) (output.io.stdin as unknown as PassThrough).end(stdin);
  const root = createRootHandler(core, {
    io: output.io,
    logger,
    globalConfigAccessor: new TestGlobalConfigAccessor(),
  });
  return {
    core,
    createRegistryControlClient,
    control,
    data,
    createRegistryDataClient,
    output,
    run: (...args: string[]) => root.route(["node", "agentcore", "registry", ...args]),
  };
}

const registry = ["--registry-id", "weather-registry"];
const record = [...registry, "--record-id", "forecast"];
const add = ["add", ...registry, "--name", "forecast", "--record-type", "CUSTOM", "--descriptors"];
const descriptors = { custom: { data: '{"city":"London"}' } };

test("concurrent requests share one client per region and leave discovery unloaded", async () => {
  const { core, createRegistryControlClient, createRegistryDataClient } = setup();
  const list = (region: string) =>
    core.registry.list({ registryId: "weather-registry" }, { region });
  await Promise.all([list("us-west-2"), list("us-west-2"), list("us-east-1")]);
  expect(createRegistryControlClient).toHaveBeenCalledTimes(2);
  expect(createRegistryDataClient).not.toHaveBeenCalled();
});

test("bare registry invocation shows help without contacting AWS", async () => {
  const { run, output, createRegistryControlClient, createRegistryDataClient } = setup();
  await run();
  for (const name of ["create", "add", "submit", "approve", "list", "search"]) {
    expect(output.stdout()).toMatch(new RegExp("\\n\\s+" + name + "\\s"));
  }
  expect(createRegistryControlClient).not.toHaveBeenCalled();
  expect(createRegistryDataClient).not.toHaveBeenCalled();
});

for (const [args, command, input, response] of [
  [
    ["create", "--name", "weather"],
    "CreateRegistryCommand",
    { name: "weather" },
    { registryArn: "registry-arn" },
  ],
  [
    [...add, "-"],
    "CreateRegistryRecordCommand",
    { registryId: "weather-registry", name: "forecast", recordType: "CUSTOM", descriptors },
    { recordArn: "record-arn", status: "DRAFT" },
  ],
  [
    ["submit", ...record],
    "SubmitRegistryRecordForApprovalCommand",
    { registryId: "weather-registry", recordId: "forecast" },
    { status: "PENDING_APPROVAL" },
  ],
  [
    ["approve", ...record, "--reason", "Reviewed"],
    "UpdateRegistryRecordStatusCommand",
    {
      registryId: "weather-registry",
      recordId: "forecast",
      status: "APPROVED",
      statusReason: "Reviewed",
    },
    { status: "APPROVED" },
  ],
  [
    ["list", ...registry, "--next-token", "abc", "--max-results", "2"],
    "ListRegistryRecordsCommand",
    { registryId: "weather-registry", nextToken: "abc", maxResults: 2 },
    { registryRecords: [], nextToken: "def" },
  ],
] as const) {
  test(`registry ${args[0]} sends one control request and renders the response`, async () => {
    const { run, control, data, output } = setup(response, JSON.stringify(descriptors));
    await run(...args, "--json", "--region", "us-west-2");
    expect(control).toHaveBeenCalledTimes(1);
    const sent = control.mock.calls[0]![0];
    expect(sent.constructor.name).toBe(command);
    expect(sent.input).toEqual(input);
    expect(data).not.toHaveBeenCalled();
    expect(JSON.parse(output.stdout())).toEqual(response);
  });
}

test("search uses the discovery client in the selected region", async () => {
  const response = { registryRecords: [{ name: "forecast" }], nextToken: "more" };
  const { run, control, data, createRegistryDataClient, output } = setup(response);
  await run(
    "search",
    ...registry,
    "--query",
    "weather",
    "--max-results",
    "5",
    "--next-token",
    "abc",
    "--region",
    "us-west-2",
  );
  expect(createRegistryDataClient).toHaveBeenCalledWith({ region: "us-west-2" });
  expect(control).not.toHaveBeenCalled();
  const sent = data.mock.calls[0]![0];
  expect(sent.constructor.name).toBe("SearchDiscoverableRegistryRecordsCommand");
  expect(sent.input).toEqual({
    registryIds: ["weather-registry"],
    searchQuery: "weather",
    maxResults: 5,
    nextToken: "abc",
  });
  expect(JSON.parse(output.stdout())).toEqual(response);
});

for (const args of [
  [...add, "{"],
  [...add, "[]"],
  [...add, "{}"],
  [...add, '{"unknown":{}}'],
  [...add, '{"custom":{"data":42}}'],
  ["approve", ...record],
  ["list", ...registry, "--max-results", "0"],
  ["search", ...registry],
]) {
  test(`rejects invalid arguments before calling AWS: ${args.join(" ")}`, async () => {
    const { run, control, data } = setup();
    await expect(run(...args)).rejects.toThrow(/--(descriptors|reason|max-results|query)/);
    expect(control).not.toHaveBeenCalled();
    expect(data).not.toHaveBeenCalled();
  });
}

test("add reads an MCP descriptor from a file and preserves nested fields", async () => {
  const dir = await mkdtemp(join(tmpdir(), "agentcore-registry-"));
  try {
    const path = join(dir, "mcp.json");
    const descriptors = {
      mcpServer: {
        data: '{"name":"example/forecast"}',
        dataSchemaVersion: "2025-12-11",
        additionalData: { tools: { data: "[]" } },
      },
    };
    await writeFile(path, JSON.stringify(descriptors));
    const { run, control } = setup();
    await run(
      "add",
      ...registry,
      "--name",
      "forecast",
      "--record-type",
      "MCP",
      "--descriptors",
      `file://${path}`,
    );
    expect(control.mock.calls[0]![0].input).toMatchObject({ recordType: "MCP", descriptors });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
