import { expect, test } from "bun:test";
import { PaymentInvokeContext } from "./paymentContext";
const bytes = (value: string) => new TextEncoder().encode(value);
const text = (value: Uint8Array) => new TextDecoder().decode(value);
const merchant = () =>
  PaymentInvokeContext.fromFlags({ "payment-user-id": "buyer-a", "payment-intent-id": "intent-a" });
test("no payment flags return the exact original bytes, including non-JSON", () => {
  const payload = new Uint8Array([255, 0, 1]);
  expect(PaymentInvokeContext.fromFlags({}).apply(payload, "application/octet-stream")).toBe(
    payload,
  );
});
test("context appends fields without changing large/exponent numbers or unrelated JSON lexemes", () => {
  const original =
    '{ "prompt":"hello", "integer":9007199254740993, "large":1e400, "decimal":1.2300 }\n';
  const output = text(merchant().apply(bytes(original)));
  expect(output).toContain('"integer":9007199254740993');
  expect(output).toContain('"large":1e400');
  expect(output).toContain('"decimal":1.2300');
  expect(JSON.parse(output)).toMatchObject({
    prompt: "hello",
    user_id: "buyer-a",
    payment_intent_id: "intent-a",
  });
});
test("matching context is accepted unchanged; buyer-only and legacy mappings are separate", () => {
  const payload = bytes('{"user_id":"buyer-a","payment_intent_id":"intent-a"}');
  expect(merchant().apply(payload)).toBe(payload);
  const legacy = PaymentInvokeContext.fromFlags({
    "payment-user-id": "buyer-a",
    "payment-instrument-id": "instrument-a",
    "payment-session-id": "session-a",
  });
  expect(JSON.parse(text(legacy.apply(bytes("{}"))))).toEqual({
    user_id: "buyer-a",
    payment_instrument_id: "instrument-a",
    payment_session_id: "session-a",
  });
  expect(
    JSON.parse(
      text(PaymentInvokeContext.fromFlags({ "payment-user-id": "buyer-a" }).apply(bytes("{}"))),
    ),
  ).toEqual({ user_id: "buyer-a" });
});
test.each([
  '{"user_id":"other-buyer"}',
  '{"payment_intent_id":"other-intent"}',
  '{"payment_session_id":"session-a"}',
  '{"payment_instrument_id":null}',
  '{"user_id":[]}',
  '{"payment_session_id":" "}',
  "[]",
  "null",
  '{"sensitive-callback":',
])("rejects incompatible payload safely: %s", (value) => {
  const error = (() => {
    try {
      merchant().apply(bytes(value));
    } catch (error) {
      return error as Error;
    }
  })();
  expect(error).toBeInstanceOf(Error);
  expect(error?.cause).toBeUndefined();
  expect(String(error)).not.toContain("sensitive-callback");
});
test("flags require their own buyer and reject intent/legacy combination", () => {
  expect(() => PaymentInvokeContext.fromFlags({ "payment-intent-id": "intent-a" })).toThrow(
    "--payment-user-id",
  );
  expect(() => PaymentInvokeContext.fromFlags({ "payment-user-id": " " })).toThrow();
  expect(() =>
    PaymentInvokeContext.fromFlags({
      "payment-user-id": "buyer",
      "payment-intent-id": "intent",
      "payment-session-id": "session",
    }),
  ).toThrow("legacy");
  const legacy = PaymentInvokeContext.fromFlags({
    "payment-user-id": "buyer",
    "payment-session-id": "session",
  });
  expect(() => legacy.apply(bytes('{"payment_intent_id":"intent"}'))).toThrow("legacy");
});
test("rejects invalid UTF-8, non-JSON media type and non-HTTP protocol", () => {
  expect(() => merchant().apply(new Uint8Array([255]))).toThrow("UTF-8");
  expect(() => merchant().apply(bytes("{}"), "text/plain")).toThrow("application/json");
  expect(() => merchant().assertProtocol("MCP")).toThrow("HTTP");
  expect(() => merchant().assertProtocol("A2A")).toThrow("HTTP");
  expect(
    JSON.parse(text(merchant().apply(bytes("{}"), "application/json; charset=utf-8"))),
  ).toHaveProperty("user_id", "buyer-a");
});

test.each([" buyer", "buyer ", "\tbuyer\n"])(
  "rejects surrounding buyer whitespace before invocation without disclosing identity: %j",
  (buyer) => {
    expect(() => PaymentInvokeContext.fromFlags({ "payment-user-id": buyer })).toThrow(
      "must not have surrounding whitespace",
    );
    expect(() => merchant().apply(bytes(JSON.stringify({ user_id: buyer })))).toThrow(
      "must not have surrounding whitespace",
    );
  },
);
