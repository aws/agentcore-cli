import { test, expect, describe } from "bun:test";
import type {
  GetBatchEvaluationResponse,
  ListBatchEvaluationsResponse,
} from "@aws-sdk/client-bedrock-agentcore";
import { createRootHandler } from "../../index";
import { createSilentLogger, expectError, TestCoreClient, testIO } from "../../../testing";
import { TestGlobalConfigAccessor } from "../../../testing/";
import type { BatchEvaluationResultEntry } from "../types";
import { InputValidationError } from "../../../errors";

// Command-flow tests for `eval batch-evaluation`, driven through the real root
// handler against a TestCoreClient (no network). These cover the edges that the
// fixture-backed suite (batch-evaluation.fixture.test.tsx) can't record on demand:
// a non-terminal job, a CloudWatch read failure, and list pagination. The
// happy-path get (with real merged results) and --disable-cw-results live there.

const CW = {
  outputConfig: { cloudWatchConfig: { logGroupName: "lg", logStreamName: "ls" } },
} as const;

const COMPLETED: GetBatchEvaluationResponse = {
  batchEvaluationId: "batch-eval-abc123",
  status: "COMPLETED",
  ...CW,
} as GetBatchEvaluationResponse;

const RUNNING: GetBatchEvaluationResponse = {
  batchEvaluationId: "batch-eval-run",
  status: "IN_PROGRESS",
  ...CW,
} as GetBatchEvaluationResponse;

const RESULTS: BatchEvaluationResultEntry[] = [
  { evaluatorId: "Builtin.Helpfulness", level: "Session", sessionId: "s1", score: 5 },
];

// Trimmed from a real GetBatchEvaluation response for a job that ran
// Builtin.FailureAnalysis, so the nesting matches what the service returns.
const INSIGHT_RESULTS = [
  {
    type: "FAILURE",
    name: "IAM Permission Denial Failures",
    description: "The agent could not complete operations it lacked permission for.",
    createdAt: new Date("2026-10-15T21:21:11.000Z"),
    affectedSessionCount: 1,
    rootCauses: [
      {
        name: "IAM Permission Gaps Blocking Critical Operations",
        explanation: "The execution role is missing the actions the tool calls require.",
        suggestedFix: "Grant the execution role the actions the restart tool calls.",
        affectedSessionCount: 1,
        sampleSessions: [
          {
            sessionId: "ops-restart-denied-1",
            lastSeenAt: new Date("2026-10-12T17:10:35.000Z"),
            findings: [
              {
                targetId: "1a027c6a3f598862",
                targetType: "SPAN_ID",
                description: "restart_service failed with PermissionError.",
                category: "execution-error-authentication",
                confidence: 0.9,
              },
            ],
          },
        ],
      },
    ],
  },
];

const WITH_INSIGHTS = {
  batchEvaluationId: "batch-eval-insights",
  status: "COMPLETED",
  insightResults: INSIGHT_RESULTS,
  ...CW,
} as unknown as GetBatchEvaluationResponse;

const EMPTY_INSIGHTS = {
  batchEvaluationId: "batch-eval-no-failures",
  status: "COMPLETED",
  insightResults: [],
  ...CW,
} as unknown as GetBatchEvaluationResponse;

async function run(
  args: string[],
  configure?: (core: TestCoreClient) => void,
  ioOptions?: { stdin?: string },
) {
  const core = new TestCoreClient();
  configure?.(core);
  const io = testIO(ioOptions);
  const root = createRootHandler(core, {
    io: io.io,
    logger: createSilentLogger(),
    globalConfigAccessor: new TestGlobalConfigAccessor(),
  });
  await root.route(["node", "agentcore", ...args, "--region", "us-west-2"]);
  return { core, stdout: io.stdout(), stderr: io.stderr() };
}

describe("eval batch-evaluation command hierarchy", () => {
  test("registers batch-evaluation commands", () => {
    const io = testIO();
    const root = createRootHandler(new TestCoreClient(), {
      io: io.io,
      logger: createSilentLogger(),
      globalConfigAccessor: new TestGlobalConfigAccessor(),
    });
    const group = root
      .children()
      .find((c) => c.name() === "eval")
      ?.children()
      .find((c) => c.name() === "batch-evaluation");
    expect(group?.children().map((c) => c.name())).toEqual([
      "evaluate",
      "simulate",
      "get",
      "list",
      "stop",
    ]);
  });

  test("prints help for `eval batch-evaluation --json` without an SDK call", async () => {
    // Under --json the empty-invocation TUI middleware (inherited from the eval
    // parent) prints help instead of opening the interactive UI.
    const { core, stdout } = await run(["eval", "batch-evaluation", "--json"]);
    expect(stdout).toContain("Usage: agentcore eval batch-evaluation");
    expect(core.eval.calls).toHaveLength(0);
  });
});

describe("eval batch-evaluation get", () => {
  test("requires --id", async () => {
    await expectError(
      run(["eval", "batch-evaluation", "get", "--json"]),
      /--id/,
      InputValidationError,
    );
  });

  test("includes CloudWatch results for a terminal job by default", async () => {
    const { core, stdout } = await run(
      ["eval", "batch-evaluation", "get", "--id", "batch-eval-abc123", "--json"],
      (c) => {
        c.eval.setBatchEvalGetResponse(COMPLETED);
        c.eval.setBatchEvalResults(RESULTS);
      },
    );
    const out = JSON.parse(stdout);
    expect(out.status).toBe("COMPLETED");
    expect(out.results).toEqual(RESULTS);
    // A single Core call; the CloudWatch merge happens inside it. Results were
    // requested by default.
    const call = core.eval.calls.find((c) => c.method === "getBatchEvaluation");
    expect(call?.args[2]).toEqual({ includeResults: true });
  });

  test("returns insightResults verbatim, down to the findings", async () => {
    const { stdout } = await run(
      ["eval", "batch-evaluation", "get", "--id", "batch-eval-insights", "--json"],
      (c) => c.eval.setBatchEvalGetResponse(WITH_INSIGHTS),
    );
    const out = JSON.parse(stdout);
    expect(out.insightResults).toHaveLength(1);

    const insight = out.insightResults[0];
    expect(insight.type).toBe("FAILURE");
    expect(insight.name).toBe("IAM Permission Denial Failures");
    expect(insight.affectedSessionCount).toBe(1);

    const rootCause = insight.rootCauses[0];
    expect(rootCause.suggestedFix).toBe(
      "Grant the execution role the actions the restart tool calls.",
    );

    const finding = rootCause.sampleSessions[0].findings[0];
    expect(finding.targetType).toBe("SPAN_ID");
    expect(finding.targetId).toBe("1a027c6a3f598862");
    expect(finding.confidence).toBe(0.9);
  });

  test("keeps an empty insightResults distinct from an absent one", async () => {
    // Empty means the analysis ran and found no failures, while absent means no
    // analysis evaluator ran. The command must not collapse the two.
    const empty = await run(
      ["eval", "batch-evaluation", "get", "--id", "batch-eval-no-failures", "--json"],
      (c) => c.eval.setBatchEvalGetResponse(EMPTY_INSIGHTS),
    );
    expect(JSON.parse(empty.stdout).insightResults).toEqual([]);

    const absent = await run(
      ["eval", "batch-evaluation", "get", "--id", "batch-eval-abc123", "--json"],
      (c) => c.eval.setBatchEvalGetResponse(COMPLETED),
    );
    expect(JSON.parse(absent.stdout)).not.toHaveProperty("insightResults");
  });

  test("passes includeResults:false to Core for --disable-cw-results", async () => {
    // The happy-path output shape is asserted in the fixture-backed suite; here we
    // only pin that the flag reaches Core as includeResults:false.
    const { core } = await run(
      [
        "eval",
        "batch-evaluation",
        "get",
        "--id",
        "batch-eval-abc123",
        "--disable-cw-results",
        "--json",
      ],
      (c) => c.eval.setBatchEvalGetResponse(COMPLETED),
    );
    const call = core.eval.calls.find((c) => c.method === "getBatchEvaluation");
    expect(call?.args[2]).toEqual({ includeResults: false });
  });

  test("omits results for a non-terminal job", async () => {
    const { core, stdout } = await run(
      ["eval", "batch-evaluation", "get", "--id", "batch-eval-run", "--json"],
      (c) => c.eval.setBatchEvalGetResponse(RUNNING),
    );
    expect(JSON.parse(stdout).results).toBeUndefined();
    expect(core.eval.calls.map((c) => c.method)).toEqual(["getBatchEvaluation"]);
  });

  test("a CloudWatch failure warns on stderr but never hides job status", async () => {
    const { stdout, stderr } = await run(
      ["eval", "batch-evaluation", "get", "--id", "batch-eval-abc123", "--json"],
      (c) => {
        c.eval.setBatchEvalGetResponse(COMPLETED);
        // Core returns the metadata plus `resultsError` (a CloudWatch read
        // failure), never throwing — so status must survive.
        c.eval.setBatchEvalResultsError(new Error("AccessDenied"));
      },
    );
    const out = JSON.parse(stdout);
    expect(out.status).toBe("COMPLETED"); // status intact
    expect(out.results).toBeUndefined();
    expect(stderr).toContain("could not retrieve CloudWatch results");
    expect(stderr).toContain("AccessDenied");
  });
});

describe("eval batch-evaluation list", () => {
  const PAGE: ListBatchEvaluationsResponse = {
    batchEvaluations: [
      { batchEvaluationId: "b1", status: "COMPLETED" },
      { batchEvaluationId: "b2", status: "FAILED" },
    ],
    nextToken: "next",
  } as ListBatchEvaluationsResponse;

  test("passes pagination through and returns the page verbatim", async () => {
    const { core, stdout } = await run(
      ["eval", "batch-evaluation", "list", "--max-results", "10", "--json"],
      (c) => c.eval.setBatchEvalListResponse(PAGE),
    );
    const out = JSON.parse(stdout);
    expect(out.batchEvaluations).toHaveLength(2);
    expect(out.nextToken).toBe("next");
    expect(core.eval.calls[0]?.args).toEqual([undefined, 10, { region: "us-west-2" }]);
  });
});

describe("eval batch-evaluation simulate", () => {
  const BASE = [
    "eval",
    "batch-evaluation",
    "simulate",
    "--runtime-id",
    "r-1",
    "--payload-template",
    '{"prompt":"{input}"}',
    "--dataset",
    "/tmp/ds.jsonl",
    "--evaluators",
    "Builtin.Helpfulness",
    "--name",
    "sim-1",
  ];

  test.each<[RegExp, string[]]>([
    [
      /--runtime-id/,
      [
        "--payload-template",
        "{}",
        "--dataset",
        "/tmp/ds.jsonl",
        "--evaluators",
        "E",
        "--name",
        "n",
      ],
    ],
    [
      /--payload-template/,
      ["--runtime-id", "r-1", "--dataset", "/tmp/ds.jsonl", "--evaluators", "E", "--name", "n"],
    ],
    [
      /--dataset/,
      ["--runtime-id", "r-1", "--payload-template", "{}", "--evaluators", "E", "--name", "n"],
    ],
    [
      /--evaluators/,
      [
        "--runtime-id",
        "r-1",
        "--payload-template",
        "{}",
        "--dataset",
        "/tmp/ds.jsonl",
        "--name",
        "n",
      ],
    ],
    [
      /--name/,
      [
        "--runtime-id",
        "r-1",
        "--payload-template",
        "{}",
        "--dataset",
        "/tmp/ds.jsonl",
        "--evaluators",
        "E",
      ],
    ],
  ])("rejects when a required flag is missing (%s)", async (expected, args) => {
    await expectError(
      run(["eval", "batch-evaluation", "simulate", ...args]),
      expected,
      InputValidationError,
    );
  });

  test("refuses to grade when nothing was invoked, naming the first failure", async () => {
    await expect(
      run(BASE, (c) =>
        c.eval.setInvokeDatasetResponse({
          sessions: [],
          invoked: 0,
          failed: 3,
          failures: [
            { exampleId: "e1", error: "HTTP 500" },
            { exampleId: "e2", error: "HTTP 500" },
            { exampleId: "e3", error: "HTTP 500" },
          ],
        }),
      ),
    ).rejects.toThrow(/no examples could be invoked \(3 failed\).*first error: e1 — HTTP 500/);
  });

  test("passes --ingestion-wait-ms through to invokeDataset and renders failures", async () => {
    const { core, stdout } = await run([...BASE, "--ingestion-wait-ms", "0"], (c) =>
      c.eval.setInvokeDatasetResponse({
        sessions: [{ exampleId: "ok1", sessionId: "s1" }],
        invoked: 1,
        failed: 1,
        failures: [{ exampleId: "bad", error: "HTTP 500" }],
      }),
    );
    const invoke = core.eval.calls.find((c) => c.method === "invokeDataset");
    expect(invoke).toBeDefined();
    expect((invoke!.args[0] as { waitIngestionMs?: number }).waitIngestionMs).toBe(0);
    expect(JSON.parse(stdout).failures).toEqual([{ exampleId: "bad", error: "HTTP 500" }]);
  });
});

describe("eval batch-evaluation evaluate --output-config", () => {
  const BASE = [
    "eval",
    "batch-evaluation",
    "evaluate",
    "--agent",
    "r-1",
    "--evaluators",
    "Builtin.Helpfulness",
    "--name",
    "eval-1",
  ];
  test("rejects malformed JSON before any SDK call", async () => {
    const core = new TestCoreClient();
    const io = testIO();
    const root = createRootHandler(core, {
      io: io.io,
      logger: createSilentLogger(),
      globalConfigAccessor: new TestGlobalConfigAccessor(),
    });
    await expect(
      root.route([
        "node",
        "agentcore",
        ...BASE,
        "--output-config",
        "{not json",
        "--region",
        "us-west-2",
      ]),
    ).rejects.toThrow(/Invalid JSON for option '--output-config'/);
    expect(core.eval.calls).toEqual([]);
  });

  test("rejects a second option reading from stdin, before any SDK call", async () => {
    // --ground-truth and --output-config share one resolver, so the second `-`
    // is a conflict rather than an empty read after the first drains stdin.
    const core = new TestCoreClient();
    const io = testIO({ stdin: "{}" });
    const root = createRootHandler(core, {
      io: io.io,
      logger: createSilentLogger(),
      globalConfigAccessor: new TestGlobalConfigAccessor(),
    });
    await expect(
      root.route([
        "node",
        "agentcore",
        ...BASE,
        "--ground-truth",
        "-",
        "--output-config",
        "-",
        "--region",
        "us-west-2",
      ]),
    ).rejects.toThrow(/only one option may read from stdin.*'--output-config'.*'--ground-truth'/);
    expect(core.eval.calls).toEqual([]);
  });

  test("rejects non-array --ground-truth '{}' before any SDK call", async () => {
    const core = new TestCoreClient();
    const io = testIO();
    const root = createRootHandler(core, {
      io: io.io,
      logger: createSilentLogger(),
      globalConfigAccessor: new TestGlobalConfigAccessor(),
    });
    const error = await root
      .route(["node", "agentcore", ...BASE, "--ground-truth", "{}", "--region", "us-west-2"])
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(InputValidationError);
    expect((error as Error).message).toMatch(/--ground-truth/);
    expect(core.eval.calls).toEqual([]);
  });
});

describe("eval batch-evaluation simulate --endpoint and --output-config", () => {
  const BASE = [
    "eval",
    "batch-evaluation",
    "simulate",
    "--runtime-id",
    "r-1",
    "--payload-template",
    '{"prompt":"{input}"}',
    "--dataset",
    "/tmp/ds.jsonl",
    "--evaluators",
    "Builtin.Helpfulness",
    "--name",
    "sim-1",
  ];
  const invoked = (c: TestCoreClient) =>
    c.eval.setInvokeDatasetResponse({
      sessions: [{ exampleId: "e1", sessionId: "s1" }],
      invoked: 1,
      failed: 0,
      failures: [],
    });

  test("malformed --output-config aborts before any Runtime is invoked", async () => {
    const core = new TestCoreClient();
    invoked(core);
    const io = testIO();
    const root = createRootHandler(core, {
      io: io.io,
      logger: createSilentLogger(),
      globalConfigAccessor: new TestGlobalConfigAccessor(),
    });
    await expect(
      root.route([
        "node",
        "agentcore",
        ...BASE,
        "--output-config",
        "{not json",
        "--region",
        "us-west-2",
      ]),
    ).rejects.toThrow(/Invalid JSON for option '--output-config'/);
    expect(core.eval.calls.map((c) => c.method)).not.toContain("invokeDataset");
  });
});
