/**
 * OTLP/HTTP protobuf codec for ExportTraceServiceRequest and ExportLogsServiceRequest.
 *
 * The collector used to decode these with generated types from
 * `@opentelemetry/otlp-transformer@0.214.0`. That pin pulled the deprecated
 * `@opentelemetry/sdk-trace-base` package, and later transformer releases dropped
 * the generated request decoders. This module speaks the OTLP protobuf wire
 * format directly and emits the same camelCase JSON shape protobufjs produced
 * (bytes as base64, 64-bit integers as decimal strings, enums as names).
 */

const WIRE_VARINT = 0;
const WIRE_I64 = 1;
const WIRE_LEN = 2;
const WIRE_I32 = 5;

const SPAN_KIND: Record<number, string> = {
  0: "SPAN_KIND_UNSPECIFIED",
  1: "SPAN_KIND_INTERNAL",
  2: "SPAN_KIND_SERVER",
  3: "SPAN_KIND_CLIENT",
  4: "SPAN_KIND_PRODUCER",
  5: "SPAN_KIND_CONSUMER",
};

const STATUS_CODE: Record<number, string> = {
  0: "STATUS_CODE_UNSET",
  1: "STATUS_CODE_OK",
  2: "STATUS_CODE_ERROR",
};

const SEVERITY_NUMBER: Record<number, string> = {
  0: "SEVERITY_NUMBER_UNSPECIFIED",
  1: "SEVERITY_NUMBER_TRACE",
  2: "SEVERITY_NUMBER_TRACE2",
  3: "SEVERITY_NUMBER_TRACE3",
  4: "SEVERITY_NUMBER_TRACE4",
  5: "SEVERITY_NUMBER_DEBUG",
  6: "SEVERITY_NUMBER_DEBUG2",
  7: "SEVERITY_NUMBER_DEBUG3",
  8: "SEVERITY_NUMBER_DEBUG4",
  9: "SEVERITY_NUMBER_INFO",
  10: "SEVERITY_NUMBER_INFO2",
  11: "SEVERITY_NUMBER_INFO3",
  12: "SEVERITY_NUMBER_INFO4",
  13: "SEVERITY_NUMBER_WARN",
  14: "SEVERITY_NUMBER_WARN2",
  15: "SEVERITY_NUMBER_WARN3",
  16: "SEVERITY_NUMBER_WARN4",
  17: "SEVERITY_NUMBER_ERROR",
  18: "SEVERITY_NUMBER_ERROR2",
  19: "SEVERITY_NUMBER_ERROR3",
  20: "SEVERITY_NUMBER_ERROR4",
  21: "SEVERITY_NUMBER_FATAL",
  22: "SEVERITY_NUMBER_FATAL2",
  23: "SEVERITY_NUMBER_FATAL3",
  24: "SEVERITY_NUMBER_FATAL4",
};

type JsonObject = Record<string, unknown>;

class ProtoReader {
  private offset = 0;

  constructor(private readonly buf: Uint8Array) {}

  get done(): boolean {
    return this.offset >= this.buf.length;
  }

  tag(): { field: number; wire: number } {
    const key = this.varint();
    const field = Number(key >> 3n);
    const wire = Number(key & 7n);
    if (field === 0) throw new Error("invalid protobuf field");
    return { field, wire };
  }

  varint(): bigint {
    let result = 0n;
    let shift = 0n;
    for (;;) {
      if (this.offset >= this.buf.length) throw new Error("truncated varint");
      const byte = this.buf[this.offset++]!;
      result |= BigInt(byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) return result;
      shift += 7n;
      if (shift > 70n) throw new Error("varint too long");
    }
  }

  bytes(): Uint8Array {
    const length = Number(this.varint());
    if (length < 0 || this.offset + length > this.buf.length) {
      throw new Error("truncated length-delimited field");
    }
    const slice = this.buf.subarray(this.offset, this.offset + length);
    this.offset += length;
    return slice;
  }

  string(): string {
    return new TextDecoder().decode(this.bytes());
  }

  fixed32(): number {
    this.require(4);
    const value = new DataView(this.buf.buffer, this.buf.byteOffset + this.offset, 4).getUint32(
      0,
      true,
    );
    this.offset += 4;
    return value;
  }

  fixed64(): bigint {
    this.require(8);
    const value = new DataView(this.buf.buffer, this.buf.byteOffset + this.offset, 8).getBigUint64(
      0,
      true,
    );
    this.offset += 8;
    return value;
  }

  skip(wire: number): void {
    switch (wire) {
      case WIRE_VARINT:
        this.varint();
        return;
      case WIRE_I64:
        this.require(8);
        this.offset += 8;
        return;
      case WIRE_LEN:
        this.bytes();
        return;
      case WIRE_I32:
        this.require(4);
        this.offset += 4;
        return;
      default:
        throw new Error(`unsupported protobuf wire type ${wire}`);
    }
  }

  private require(n: number): void {
    if (this.offset + n > this.buf.length) throw new Error("truncated protobuf field");
  }
}

class ProtoWriter {
  private readonly chunks: number[] = [];

  finish(): Uint8Array {
    return Uint8Array.from(this.chunks);
  }

  tag(field: number, wire: number): void {
    this.varint(BigInt((field << 3) | wire));
  }

  varint(value: bigint): void {
    let n = BigInt.asUintN(64, value);
    while (n >= 0x80n) {
      this.chunks.push(Number(n & 0x7fn) | 0x80);
      n >>= 7n;
    }
    this.chunks.push(Number(n));
  }

  bytes(value: Uint8Array): void {
    this.varint(BigInt(value.length));
    for (const byte of value) this.chunks.push(byte);
  }

  string(value: string): void {
    this.bytes(new TextEncoder().encode(value));
  }

  fixed32(value: number): void {
    const buf = new ArrayBuffer(4);
    new DataView(buf).setUint32(0, value >>> 0, true);
    for (const byte of new Uint8Array(buf)) this.chunks.push(byte);
  }

  fixed64(value: bigint): void {
    const buf = new ArrayBuffer(8);
    new DataView(buf).setBigUint64(0, BigInt.asUintN(64, value), true);
    for (const byte of new Uint8Array(buf)) this.chunks.push(byte);
  }

  message(field: number, encode: (writer: ProtoWriter) => void): void {
    const nested = new ProtoWriter();
    encode(nested);
    this.tag(field, WIRE_LEN);
    this.bytes(nested.finish());
  }
}

function decodeMessage(
  buf: Uint8Array,
  visit: (field: number, wire: number, reader: ProtoReader) => boolean,
): void {
  const reader = new ProtoReader(buf);
  while (!reader.done) {
    const { field, wire } = reader.tag();
    if (!visit(field, wire, reader)) reader.skip(wire);
  }
}

function expectWire(wire: number, expected: number): void {
  if (wire !== expected) throw new Error(`unexpected protobuf wire type ${wire}`);
}

function asInt64(value: bigint): bigint {
  return BigInt.asIntN(64, value);
}

function bytesToBase64(value: Uint8Array): string {
  return Buffer.from(value).toString("base64");
}

function enumName(table: Record<number, string>, value: number): string | number {
  return table[value] ?? value;
}

function push<T>(target: T[] | undefined, value: T): T[] {
  if (target) {
    target.push(value);
    return target;
  }
  return [value];
}

function decodeAnyValue(buf: Uint8Array): JsonObject {
  const value: JsonObject = {};
  decodeMessage(buf, (field, wire, reader) => {
    switch (field) {
      case 1:
        expectWire(wire, WIRE_LEN);
        value.stringValue = reader.string();
        return true;
      case 2:
        expectWire(wire, WIRE_VARINT);
        value.boolValue = reader.varint() !== 0n;
        return true;
      case 3:
        expectWire(wire, WIRE_VARINT);
        value.intValue = asInt64(reader.varint()).toString();
        return true;
      case 4: {
        expectWire(wire, WIRE_I64);
        const bits = new ArrayBuffer(8);
        new DataView(bits).setBigUint64(0, reader.fixed64(), true);
        value.doubleValue = new DataView(bits).getFloat64(0, true);
        return true;
      }
      case 5:
        expectWire(wire, WIRE_LEN);
        value.arrayValue = decodeArrayValue(reader.bytes());
        return true;
      case 6:
        expectWire(wire, WIRE_LEN);
        value.kvlistValue = decodeKeyValueList(reader.bytes());
        return true;
      case 7:
        expectWire(wire, WIRE_LEN);
        value.bytesValue = bytesToBase64(reader.bytes());
        return true;
      default:
        return false;
    }
  });
  return value;
}

function decodeArrayValue(buf: Uint8Array): JsonObject {
  const values: JsonObject[] = [];
  decodeMessage(buf, (field, wire, reader) => {
    if (field !== 1) return false;
    expectWire(wire, WIRE_LEN);
    values.push(decodeAnyValue(reader.bytes()));
    return true;
  });
  return values.length > 0 ? { values } : {};
}

function decodeKeyValueList(buf: Uint8Array): JsonObject {
  const values: JsonObject[] = [];
  decodeMessage(buf, (field, wire, reader) => {
    if (field !== 1) return false;
    expectWire(wire, WIRE_LEN);
    values.push(decodeKeyValue(reader.bytes()));
    return true;
  });
  return values.length > 0 ? { values } : {};
}

function decodeKeyValue(buf: Uint8Array): JsonObject {
  const kv: JsonObject = {};
  decodeMessage(buf, (field, wire, reader) => {
    switch (field) {
      case 1:
        expectWire(wire, WIRE_LEN);
        kv.key = reader.string();
        return true;
      case 2:
        expectWire(wire, WIRE_LEN);
        kv.value = decodeAnyValue(reader.bytes());
        return true;
      default:
        return false;
    }
  });
  return kv;
}

function decodeResource(buf: Uint8Array): JsonObject {
  const resource: JsonObject = {};
  decodeMessage(buf, (field, wire, reader) => {
    switch (field) {
      case 1:
        expectWire(wire, WIRE_LEN);
        resource.attributes = push(
          resource.attributes as JsonObject[] | undefined,
          decodeKeyValue(reader.bytes()),
        );
        return true;
      case 2:
        expectWire(wire, WIRE_VARINT);
        resource.droppedAttributesCount = Number(reader.varint());
        return true;
      default:
        return false;
    }
  });
  return resource;
}

function decodeScope(buf: Uint8Array): JsonObject {
  const scope: JsonObject = {};
  decodeMessage(buf, (field, wire, reader) => {
    switch (field) {
      case 1:
        expectWire(wire, WIRE_LEN);
        scope.name = reader.string();
        return true;
      case 2:
        expectWire(wire, WIRE_LEN);
        scope.version = reader.string();
        return true;
      case 3:
        expectWire(wire, WIRE_LEN);
        scope.attributes = push(
          scope.attributes as JsonObject[] | undefined,
          decodeKeyValue(reader.bytes()),
        );
        return true;
      case 4:
        expectWire(wire, WIRE_VARINT);
        scope.droppedAttributesCount = Number(reader.varint());
        return true;
      default:
        return false;
    }
  });
  return scope;
}

function decodeStatus(buf: Uint8Array): JsonObject {
  const status: JsonObject = {};
  decodeMessage(buf, (field, wire, reader) => {
    switch (field) {
      case 2:
        expectWire(wire, WIRE_LEN);
        status.message = reader.string();
        return true;
      case 3:
        expectWire(wire, WIRE_VARINT);
        status.code = enumName(STATUS_CODE, Number(reader.varint()));
        return true;
      default:
        return false;
    }
  });
  return status;
}

function decodeSpanEvent(buf: Uint8Array): JsonObject {
  const event: JsonObject = {};
  decodeMessage(buf, (field, wire, reader) => {
    switch (field) {
      case 1:
        expectWire(wire, WIRE_I64);
        event.timeUnixNano = reader.fixed64().toString();
        return true;
      case 2:
        expectWire(wire, WIRE_LEN);
        event.name = reader.string();
        return true;
      case 3:
        expectWire(wire, WIRE_LEN);
        event.attributes = push(
          event.attributes as JsonObject[] | undefined,
          decodeKeyValue(reader.bytes()),
        );
        return true;
      case 4:
        expectWire(wire, WIRE_VARINT);
        event.droppedAttributesCount = Number(reader.varint());
        return true;
      default:
        return false;
    }
  });
  return event;
}

function decodeSpanLink(buf: Uint8Array): JsonObject {
  const link: JsonObject = {};
  decodeMessage(buf, (field, wire, reader) => {
    switch (field) {
      case 1:
        expectWire(wire, WIRE_LEN);
        link.traceId = bytesToBase64(reader.bytes());
        return true;
      case 2:
        expectWire(wire, WIRE_LEN);
        link.spanId = bytesToBase64(reader.bytes());
        return true;
      case 3:
        expectWire(wire, WIRE_LEN);
        link.traceState = reader.string();
        return true;
      case 4:
        expectWire(wire, WIRE_LEN);
        link.attributes = push(
          link.attributes as JsonObject[] | undefined,
          decodeKeyValue(reader.bytes()),
        );
        return true;
      case 5:
        expectWire(wire, WIRE_VARINT);
        link.droppedAttributesCount = Number(reader.varint());
        return true;
      case 6:
        expectWire(wire, WIRE_I32);
        link.flags = reader.fixed32();
        return true;
      default:
        return false;
    }
  });
  return link;
}

function decodeSpan(buf: Uint8Array): JsonObject {
  const span: JsonObject = {};
  decodeMessage(buf, (field, wire, reader) => {
    switch (field) {
      case 1:
        expectWire(wire, WIRE_LEN);
        span.traceId = bytesToBase64(reader.bytes());
        return true;
      case 2:
        expectWire(wire, WIRE_LEN);
        span.spanId = bytesToBase64(reader.bytes());
        return true;
      case 3:
        expectWire(wire, WIRE_LEN);
        span.traceState = reader.string();
        return true;
      case 4:
        expectWire(wire, WIRE_LEN);
        span.parentSpanId = bytesToBase64(reader.bytes());
        return true;
      case 5:
        expectWire(wire, WIRE_LEN);
        span.name = reader.string();
        return true;
      case 6:
        expectWire(wire, WIRE_VARINT);
        span.kind = enumName(SPAN_KIND, Number(reader.varint()));
        return true;
      case 7:
        expectWire(wire, WIRE_I64);
        span.startTimeUnixNano = reader.fixed64().toString();
        return true;
      case 8:
        expectWire(wire, WIRE_I64);
        span.endTimeUnixNano = reader.fixed64().toString();
        return true;
      case 9:
        expectWire(wire, WIRE_LEN);
        span.attributes = push(
          span.attributes as JsonObject[] | undefined,
          decodeKeyValue(reader.bytes()),
        );
        return true;
      case 10:
        expectWire(wire, WIRE_VARINT);
        span.droppedAttributesCount = Number(reader.varint());
        return true;
      case 11:
        expectWire(wire, WIRE_LEN);
        span.events = push(
          span.events as JsonObject[] | undefined,
          decodeSpanEvent(reader.bytes()),
        );
        return true;
      case 12:
        expectWire(wire, WIRE_VARINT);
        span.droppedEventsCount = Number(reader.varint());
        return true;
      case 13:
        expectWire(wire, WIRE_LEN);
        span.links = push(span.links as JsonObject[] | undefined, decodeSpanLink(reader.bytes()));
        return true;
      case 14:
        expectWire(wire, WIRE_VARINT);
        span.droppedLinksCount = Number(reader.varint());
        return true;
      case 15:
        expectWire(wire, WIRE_LEN);
        span.status = decodeStatus(reader.bytes());
        return true;
      case 16:
        expectWire(wire, WIRE_I32);
        span.flags = reader.fixed32();
        return true;
      default:
        return false;
    }
  });
  return span;
}

function decodeScopeSpans(buf: Uint8Array): JsonObject {
  const scopeSpans: JsonObject = {};
  decodeMessage(buf, (field, wire, reader) => {
    switch (field) {
      case 1:
        expectWire(wire, WIRE_LEN);
        scopeSpans.scope = decodeScope(reader.bytes());
        return true;
      case 2:
        expectWire(wire, WIRE_LEN);
        scopeSpans.spans = push(
          scopeSpans.spans as JsonObject[] | undefined,
          decodeSpan(reader.bytes()),
        );
        return true;
      case 3:
        expectWire(wire, WIRE_LEN);
        scopeSpans.schemaUrl = reader.string();
        return true;
      default:
        return false;
    }
  });
  return scopeSpans;
}

function decodeResourceSpans(buf: Uint8Array): JsonObject {
  const resourceSpans: JsonObject = {};
  decodeMessage(buf, (field, wire, reader) => {
    switch (field) {
      case 1:
        expectWire(wire, WIRE_LEN);
        resourceSpans.resource = decodeResource(reader.bytes());
        return true;
      case 2:
        expectWire(wire, WIRE_LEN);
        resourceSpans.scopeSpans = push(
          resourceSpans.scopeSpans as JsonObject[] | undefined,
          decodeScopeSpans(reader.bytes()),
        );
        return true;
      case 3:
        expectWire(wire, WIRE_LEN);
        resourceSpans.schemaUrl = reader.string();
        return true;
      default:
        return false;
    }
  });
  return resourceSpans;
}

function decodeLogRecord(buf: Uint8Array): JsonObject {
  const record: JsonObject = {};
  decodeMessage(buf, (field, wire, reader) => {
    switch (field) {
      case 1:
        expectWire(wire, WIRE_I64);
        record.timeUnixNano = reader.fixed64().toString();
        return true;
      case 2:
        expectWire(wire, WIRE_VARINT);
        record.severityNumber = enumName(SEVERITY_NUMBER, Number(reader.varint()));
        return true;
      case 3:
        expectWire(wire, WIRE_LEN);
        record.severityText = reader.string();
        return true;
      case 5:
        expectWire(wire, WIRE_LEN);
        record.body = decodeAnyValue(reader.bytes());
        return true;
      case 6:
        expectWire(wire, WIRE_LEN);
        record.attributes = push(
          record.attributes as JsonObject[] | undefined,
          decodeKeyValue(reader.bytes()),
        );
        return true;
      case 7:
        expectWire(wire, WIRE_VARINT);
        record.droppedAttributesCount = Number(reader.varint());
        return true;
      case 8:
        expectWire(wire, WIRE_I32);
        record.flags = reader.fixed32();
        return true;
      case 9:
        expectWire(wire, WIRE_LEN);
        record.traceId = bytesToBase64(reader.bytes());
        return true;
      case 10:
        expectWire(wire, WIRE_LEN);
        record.spanId = bytesToBase64(reader.bytes());
        return true;
      case 11:
        expectWire(wire, WIRE_I64);
        record.observedTimeUnixNano = reader.fixed64().toString();
        return true;
      case 12:
        expectWire(wire, WIRE_LEN);
        record.eventName = reader.string();
        return true;
      default:
        return false;
    }
  });
  return record;
}

function decodeScopeLogs(buf: Uint8Array): JsonObject {
  const scopeLogs: JsonObject = {};
  decodeMessage(buf, (field, wire, reader) => {
    switch (field) {
      case 1:
        expectWire(wire, WIRE_LEN);
        scopeLogs.scope = decodeScope(reader.bytes());
        return true;
      case 2:
        expectWire(wire, WIRE_LEN);
        scopeLogs.logRecords = push(
          scopeLogs.logRecords as JsonObject[] | undefined,
          decodeLogRecord(reader.bytes()),
        );
        return true;
      case 3:
        expectWire(wire, WIRE_LEN);
        scopeLogs.schemaUrl = reader.string();
        return true;
      default:
        return false;
    }
  });
  return scopeLogs;
}

function decodeResourceLogs(buf: Uint8Array): JsonObject {
  const resourceLogs: JsonObject = {};
  decodeMessage(buf, (field, wire, reader) => {
    switch (field) {
      case 1:
        expectWire(wire, WIRE_LEN);
        resourceLogs.resource = decodeResource(reader.bytes());
        return true;
      case 2:
        expectWire(wire, WIRE_LEN);
        resourceLogs.scopeLogs = push(
          resourceLogs.scopeLogs as JsonObject[] | undefined,
          decodeScopeLogs(reader.bytes()),
        );
        return true;
      case 3:
        expectWire(wire, WIRE_LEN);
        resourceLogs.schemaUrl = reader.string();
        return true;
      default:
        return false;
    }
  });
  return resourceLogs;
}

/** Decode an OTLP ExportTraceServiceRequest protobuf payload into camelCase JSON. */
export function decodeExportTraceServiceRequest(buf: Uint8Array): JsonObject {
  const request: JsonObject = {};
  decodeMessage(buf, (field, wire, reader) => {
    if (field !== 1) return false;
    expectWire(wire, WIRE_LEN);
    request.resourceSpans = push(
      request.resourceSpans as JsonObject[] | undefined,
      decodeResourceSpans(reader.bytes()),
    );
    return true;
  });
  return request;
}

/** Decode an OTLP ExportLogsServiceRequest protobuf payload into camelCase JSON. */
export function decodeExportLogsServiceRequest(buf: Uint8Array): JsonObject {
  const request: JsonObject = {};
  decodeMessage(buf, (field, wire, reader) => {
    if (field !== 1) return false;
    expectWire(wire, WIRE_LEN);
    request.resourceLogs = push(
      request.resourceLogs as JsonObject[] | undefined,
      decodeResourceLogs(reader.bytes()),
    );
    return true;
  });
  return request;
}

function asBytes(value: unknown): Uint8Array | undefined {
  if (value instanceof Uint8Array) return value;
  if (typeof value === "string") {
    if (/^[0-9a-f]+$/i.test(value) && (value.length === 32 || value.length === 16)) {
      return Uint8Array.from(Buffer.from(value, "hex"));
    }
    return Uint8Array.from(Buffer.from(value, "base64"));
  }
  return undefined;
}

function asBigInt(value: unknown): bigint | undefined {
  if (typeof value === "bigint") return value;
  if (typeof value === "number" && Number.isFinite(value)) return BigInt(Math.trunc(value));
  if (typeof value === "string" && value !== "") return BigInt(value);
  return undefined;
}

function asNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value !== "") {
    const named = enumValue(value);
    if (named !== undefined) return named;
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function enumValue(name: string): number | undefined {
  for (const table of [SPAN_KIND, STATUS_CODE, SEVERITY_NUMBER]) {
    for (const [key, label] of Object.entries(table)) {
      if (label === name) return Number(key);
    }
  }
  return undefined;
}

function encodeAnyValue(writer: ProtoWriter, value: JsonObject): void {
  if (typeof value.stringValue === "string") {
    writer.tag(1, WIRE_LEN);
    writer.string(value.stringValue);
  } else if (typeof value.boolValue === "boolean") {
    writer.tag(2, WIRE_VARINT);
    writer.varint(value.boolValue ? 1n : 0n);
  } else if (value.intValue !== undefined) {
    const n = asBigInt(value.intValue);
    if (n !== undefined) {
      writer.tag(3, WIRE_VARINT);
      writer.varint(n);
    }
  } else if (typeof value.doubleValue === "number") {
    writer.tag(4, WIRE_I64);
    const buf = new ArrayBuffer(8);
    new DataView(buf).setFloat64(0, value.doubleValue, true);
    writer.fixed64(new DataView(buf).getBigUint64(0, true));
  } else if (value.arrayValue && typeof value.arrayValue === "object") {
    writer.message(5, (nested) => encodeArrayValue(nested, value.arrayValue as JsonObject));
  } else if (value.kvlistValue && typeof value.kvlistValue === "object") {
    writer.message(6, (nested) => encodeKeyValueList(nested, value.kvlistValue as JsonObject));
  } else if (value.bytesValue !== undefined) {
    const bytes = asBytes(value.bytesValue);
    if (bytes) {
      writer.tag(7, WIRE_LEN);
      writer.bytes(bytes);
    }
  }
}

function encodeArrayValue(writer: ProtoWriter, value: JsonObject): void {
  for (const item of (value.values as JsonObject[] | undefined) ?? []) {
    writer.message(1, (nested) => encodeAnyValue(nested, item));
  }
}

function encodeKeyValueList(writer: ProtoWriter, value: JsonObject): void {
  for (const item of (value.values as JsonObject[] | undefined) ?? []) {
    writer.message(1, (nested) => encodeKeyValue(nested, item));
  }
}

function encodeKeyValue(writer: ProtoWriter, kv: JsonObject): void {
  if (typeof kv.key === "string") {
    writer.tag(1, WIRE_LEN);
    writer.string(kv.key);
  }
  if (kv.value && typeof kv.value === "object") {
    writer.message(2, (nested) => encodeAnyValue(nested, kv.value as JsonObject));
  }
}

function encodeResource(writer: ProtoWriter, resource: JsonObject): void {
  for (const attribute of (resource.attributes as JsonObject[] | undefined) ?? []) {
    writer.message(1, (nested) => encodeKeyValue(nested, attribute));
  }
  const dropped = asNumber(resource.droppedAttributesCount);
  if (dropped) {
    writer.tag(2, WIRE_VARINT);
    writer.varint(BigInt(dropped));
  }
}

function encodeScope(writer: ProtoWriter, scope: JsonObject): void {
  if (typeof scope.name === "string") {
    writer.tag(1, WIRE_LEN);
    writer.string(scope.name);
  }
  if (typeof scope.version === "string") {
    writer.tag(2, WIRE_LEN);
    writer.string(scope.version);
  }
  for (const attribute of (scope.attributes as JsonObject[] | undefined) ?? []) {
    writer.message(3, (nested) => encodeKeyValue(nested, attribute));
  }
  const dropped = asNumber(scope.droppedAttributesCount);
  if (dropped) {
    writer.tag(4, WIRE_VARINT);
    writer.varint(BigInt(dropped));
  }
}

function encodeStatus(writer: ProtoWriter, status: JsonObject): void {
  if (typeof status.message === "string") {
    writer.tag(2, WIRE_LEN);
    writer.string(status.message);
  }
  const code = asNumber(status.code);
  if (code) {
    writer.tag(3, WIRE_VARINT);
    writer.varint(BigInt(code));
  }
}

function encodeSpanEvent(writer: ProtoWriter, event: JsonObject): void {
  const time = asBigInt(event.timeUnixNano);
  if (time !== undefined) {
    writer.tag(1, WIRE_I64);
    writer.fixed64(time);
  }
  if (typeof event.name === "string") {
    writer.tag(2, WIRE_LEN);
    writer.string(event.name);
  }
  for (const attribute of (event.attributes as JsonObject[] | undefined) ?? []) {
    writer.message(3, (nested) => encodeKeyValue(nested, attribute));
  }
  const dropped = asNumber(event.droppedAttributesCount);
  if (dropped) {
    writer.tag(4, WIRE_VARINT);
    writer.varint(BigInt(dropped));
  }
}

function encodeSpanLink(writer: ProtoWriter, link: JsonObject): void {
  const traceId = asBytes(link.traceId);
  if (traceId) {
    writer.tag(1, WIRE_LEN);
    writer.bytes(traceId);
  }
  const spanId = asBytes(link.spanId);
  if (spanId) {
    writer.tag(2, WIRE_LEN);
    writer.bytes(spanId);
  }
  if (typeof link.traceState === "string") {
    writer.tag(3, WIRE_LEN);
    writer.string(link.traceState);
  }
  for (const attribute of (link.attributes as JsonObject[] | undefined) ?? []) {
    writer.message(4, (nested) => encodeKeyValue(nested, attribute));
  }
  const dropped = asNumber(link.droppedAttributesCount);
  if (dropped) {
    writer.tag(5, WIRE_VARINT);
    writer.varint(BigInt(dropped));
  }
  const flags = asNumber(link.flags);
  if (flags) {
    writer.tag(6, WIRE_I32);
    writer.fixed32(flags);
  }
}

function encodeSpan(writer: ProtoWriter, span: JsonObject): void {
  const traceId = asBytes(span.traceId);
  if (traceId) {
    writer.tag(1, WIRE_LEN);
    writer.bytes(traceId);
  }
  const spanId = asBytes(span.spanId);
  if (spanId) {
    writer.tag(2, WIRE_LEN);
    writer.bytes(spanId);
  }
  if (typeof span.traceState === "string") {
    writer.tag(3, WIRE_LEN);
    writer.string(span.traceState);
  }
  const parentSpanId = asBytes(span.parentSpanId);
  if (parentSpanId) {
    writer.tag(4, WIRE_LEN);
    writer.bytes(parentSpanId);
  }
  if (typeof span.name === "string") {
    writer.tag(5, WIRE_LEN);
    writer.string(span.name);
  }
  const kind = asNumber(span.kind);
  if (kind) {
    writer.tag(6, WIRE_VARINT);
    writer.varint(BigInt(kind));
  }
  const start = asBigInt(span.startTimeUnixNano);
  if (start !== undefined) {
    writer.tag(7, WIRE_I64);
    writer.fixed64(start);
  }
  const end = asBigInt(span.endTimeUnixNano);
  if (end !== undefined) {
    writer.tag(8, WIRE_I64);
    writer.fixed64(end);
  }
  for (const attribute of (span.attributes as JsonObject[] | undefined) ?? []) {
    writer.message(9, (nested) => encodeKeyValue(nested, attribute));
  }
  const droppedAttrs = asNumber(span.droppedAttributesCount);
  if (droppedAttrs) {
    writer.tag(10, WIRE_VARINT);
    writer.varint(BigInt(droppedAttrs));
  }
  for (const event of (span.events as JsonObject[] | undefined) ?? []) {
    writer.message(11, (nested) => encodeSpanEvent(nested, event));
  }
  const droppedEvents = asNumber(span.droppedEventsCount);
  if (droppedEvents) {
    writer.tag(12, WIRE_VARINT);
    writer.varint(BigInt(droppedEvents));
  }
  for (const link of (span.links as JsonObject[] | undefined) ?? []) {
    writer.message(13, (nested) => encodeSpanLink(nested, link));
  }
  const droppedLinks = asNumber(span.droppedLinksCount);
  if (droppedLinks) {
    writer.tag(14, WIRE_VARINT);
    writer.varint(BigInt(droppedLinks));
  }
  if (span.status && typeof span.status === "object") {
    writer.message(15, (nested) => encodeStatus(nested, span.status as JsonObject));
  }
  const flags = asNumber(span.flags);
  if (flags) {
    writer.tag(16, WIRE_I32);
    writer.fixed32(flags);
  }
}

function encodeScopeSpans(writer: ProtoWriter, scopeSpans: JsonObject): void {
  if (scopeSpans.scope && typeof scopeSpans.scope === "object") {
    writer.message(1, (nested) => encodeScope(nested, scopeSpans.scope as JsonObject));
  }
  for (const span of (scopeSpans.spans as JsonObject[] | undefined) ?? []) {
    writer.message(2, (nested) => encodeSpan(nested, span));
  }
  if (typeof scopeSpans.schemaUrl === "string") {
    writer.tag(3, WIRE_LEN);
    writer.string(scopeSpans.schemaUrl);
  }
}

function encodeResourceSpans(writer: ProtoWriter, resourceSpans: JsonObject): void {
  if (resourceSpans.resource && typeof resourceSpans.resource === "object") {
    writer.message(1, (nested) => encodeResource(nested, resourceSpans.resource as JsonObject));
  }
  for (const scopeSpans of (resourceSpans.scopeSpans as JsonObject[] | undefined) ?? []) {
    writer.message(2, (nested) => encodeScopeSpans(nested, scopeSpans));
  }
  if (typeof resourceSpans.schemaUrl === "string") {
    writer.tag(3, WIRE_LEN);
    writer.string(resourceSpans.schemaUrl);
  }
}

function encodeLogRecord(writer: ProtoWriter, record: JsonObject): void {
  const time = asBigInt(record.timeUnixNano);
  if (time !== undefined) {
    writer.tag(1, WIRE_I64);
    writer.fixed64(time);
  }
  const severity = asNumber(record.severityNumber);
  if (severity) {
    writer.tag(2, WIRE_VARINT);
    writer.varint(BigInt(severity));
  }
  if (typeof record.severityText === "string") {
    writer.tag(3, WIRE_LEN);
    writer.string(record.severityText);
  }
  if (record.body && typeof record.body === "object") {
    writer.message(5, (nested) => encodeAnyValue(nested, record.body as JsonObject));
  }
  for (const attribute of (record.attributes as JsonObject[] | undefined) ?? []) {
    writer.message(6, (nested) => encodeKeyValue(nested, attribute));
  }
  const dropped = asNumber(record.droppedAttributesCount);
  if (dropped) {
    writer.tag(7, WIRE_VARINT);
    writer.varint(BigInt(dropped));
  }
  const flags = asNumber(record.flags);
  if (flags) {
    writer.tag(8, WIRE_I32);
    writer.fixed32(flags);
  }
  const traceId = asBytes(record.traceId);
  if (traceId) {
    writer.tag(9, WIRE_LEN);
    writer.bytes(traceId);
  }
  const spanId = asBytes(record.spanId);
  if (spanId) {
    writer.tag(10, WIRE_LEN);
    writer.bytes(spanId);
  }
  const observed = asBigInt(record.observedTimeUnixNano);
  if (observed !== undefined) {
    writer.tag(11, WIRE_I64);
    writer.fixed64(observed);
  }
  if (typeof record.eventName === "string") {
    writer.tag(12, WIRE_LEN);
    writer.string(record.eventName);
  }
}

function encodeScopeLogs(writer: ProtoWriter, scopeLogs: JsonObject): void {
  if (scopeLogs.scope && typeof scopeLogs.scope === "object") {
    writer.message(1, (nested) => encodeScope(nested, scopeLogs.scope as JsonObject));
  }
  for (const record of (scopeLogs.logRecords as JsonObject[] | undefined) ?? []) {
    writer.message(2, (nested) => encodeLogRecord(nested, record));
  }
  if (typeof scopeLogs.schemaUrl === "string") {
    writer.tag(3, WIRE_LEN);
    writer.string(scopeLogs.schemaUrl);
  }
}

function encodeResourceLogs(writer: ProtoWriter, resourceLogs: JsonObject): void {
  if (resourceLogs.resource && typeof resourceLogs.resource === "object") {
    writer.message(1, (nested) => encodeResource(nested, resourceLogs.resource as JsonObject));
  }
  for (const scopeLogs of (resourceLogs.scopeLogs as JsonObject[] | undefined) ?? []) {
    writer.message(2, (nested) => encodeScopeLogs(nested, scopeLogs));
  }
  if (typeof resourceLogs.schemaUrl === "string") {
    writer.tag(3, WIRE_LEN);
    writer.string(resourceLogs.schemaUrl);
  }
}

/** Encode a camelCase ExportTraceServiceRequest object as OTLP protobuf. */
export function encodeExportTraceServiceRequest(request: JsonObject): Uint8Array {
  const writer = new ProtoWriter();
  for (const resourceSpans of (request.resourceSpans as JsonObject[] | undefined) ?? []) {
    writer.message(1, (nested) => encodeResourceSpans(nested, resourceSpans));
  }
  return writer.finish();
}

/** Encode a camelCase ExportLogsServiceRequest object as OTLP protobuf. */
export function encodeExportLogsServiceRequest(request: JsonObject): Uint8Array {
  const writer = new ProtoWriter();
  for (const resourceLogs of (request.resourceLogs as JsonObject[] | undefined) ?? []) {
    writer.message(1, (nested) => encodeResourceLogs(nested, resourceLogs));
  }
  return writer.finish();
}
