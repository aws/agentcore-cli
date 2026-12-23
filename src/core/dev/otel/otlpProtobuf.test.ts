import { describe, expect, test } from "bun:test";
import {
  decodeExportLogsServiceRequest,
  decodeExportTraceServiceRequest,
  encodeExportLogsServiceRequest,
  encodeExportTraceServiceRequest,
} from "./otlpProtobuf";

const TRACE_ID = Buffer.from("0123456789abcdef0123456789abcdef", "hex");
const SPAN_ID = Buffer.from("0123456789abcdef", "hex");

describe("OTLP protobuf codec", () => {
  test("round-trips a trace export with attributes, status, and ids", () => {
    const encoded = encodeExportTraceServiceRequest({
      resourceSpans: [
        {
          resource: { attributes: [{ key: "service.name", value: { stringValue: "agent" } }] },
          scopeSpans: [
            {
              scope: { name: "test", version: "1.0.0" },
              spans: [
                {
                  traceId: TRACE_ID,
                  spanId: SPAN_ID,
                  name: "invoke_agent",
                  kind: 1,
                  startTimeUnixNano: "1700000000000000000",
                  endTimeUnixNano: "1700000001000000000",
                  attributes: [
                    { key: "s", value: { stringValue: "x" } },
                    { key: "i", value: { intValue: 42 } },
                    { key: "b", value: { boolValue: true } },
                    { key: "d", value: { doubleValue: 1.5 } },
                  ],
                  status: { code: 2, message: "boom" },
                },
              ],
            },
          ],
        },
      ],
    });

    expect(decodeExportTraceServiceRequest(encoded)).toEqual({
      resourceSpans: [
        {
          resource: { attributes: [{ key: "service.name", value: { stringValue: "agent" } }] },
          scopeSpans: [
            {
              scope: { name: "test", version: "1.0.0" },
              spans: [
                {
                  traceId: TRACE_ID.toString("base64"),
                  spanId: SPAN_ID.toString("base64"),
                  name: "invoke_agent",
                  kind: "SPAN_KIND_INTERNAL",
                  startTimeUnixNano: "1700000000000000000",
                  endTimeUnixNano: "1700000001000000000",
                  attributes: [
                    { key: "s", value: { stringValue: "x" } },
                    { key: "i", value: { intValue: "42" } },
                    { key: "b", value: { boolValue: true } },
                    { key: "d", value: { doubleValue: 1.5 } },
                  ],
                  status: { message: "boom", code: "STATUS_CODE_ERROR" },
                },
              ],
            },
          ],
        },
      ],
    });
  });

  test("round-trips a log export with a string body", () => {
    const encoded = encodeExportLogsServiceRequest({
      resourceLogs: [
        {
          resource: { attributes: [{ key: "service.name", value: { stringValue: "agent" } }] },
          scopeLogs: [
            {
              scope: { name: "test" },
              logRecords: [
                {
                  traceId: TRACE_ID,
                  timeUnixNano: "1700000000000000000",
                  body: { stringValue: "a log line" },
                },
              ],
            },
          ],
        },
      ],
    });

    expect(decodeExportLogsServiceRequest(encoded)).toEqual({
      resourceLogs: [
        {
          resource: { attributes: [{ key: "service.name", value: { stringValue: "agent" } }] },
          scopeLogs: [
            {
              scope: { name: "test" },
              logRecords: [
                {
                  traceId: TRACE_ID.toString("base64"),
                  timeUnixNano: "1700000000000000000",
                  body: { stringValue: "a log line" },
                },
              ],
            },
          ],
        },
      ],
    });
  });

  test("skips unknown fields so newer OTLP producers still decode", () => {
    const encoded = encodeExportTraceServiceRequest({
      resourceSpans: [{ scopeSpans: [{ spans: [{ traceId: TRACE_ID, name: "span" }] }] }],
    });
    // Field 99, length-delimited payload "xx" — not part of ExportTraceServiceRequest.
    const withUnknown = Uint8Array.from([...encoded, (99 << 3) | 2, 2, 0x78, 0x78]);
    expect(decodeExportTraceServiceRequest(withUnknown).resourceSpans).toHaveLength(1);
  });

  test("rejects truncated protobuf payloads", () => {
    expect(() => decodeExportTraceServiceRequest(Uint8Array.from([0xff, 0xff, 0xff]))).toThrow();
    expect(() => decodeExportLogsServiceRequest(Uint8Array.from([0x0a, 0x05, 0x01]))).toThrow();
  });
});
