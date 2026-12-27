import { describe, expect, test } from "bun:test";
import { InputValidationError } from "../../errors";
import { parseTimeString, resolveTimeWindow } from "./time";

describe("parseTimeString", () => {
  const now = () => 1_700_000_000_000;

  test("parses relative, epoch, ISO, and now values", () => {
    expect(parseTimeString("30s", now)).toBe(1_699_999_970_000);
    expect(parseTimeString("5m", now)).toBe(1_699_999_700_000);
    expect(parseTimeString("1h", now)).toBe(1_699_996_400_000);
    expect(parseTimeString("2d", now)).toBe(1_699_827_200_000);
    expect(parseTimeString("1709391000000", now)).toBe(1_709_391_000_000);
    expect(parseTimeString("2026-03-02T14:30:00Z", now)).toBe(Date.parse("2026-03-02T14:30:00Z"));
    expect(parseTimeString("now", now)).toBe(1_700_000_000_000);
  });

  test("accepts both Date range boundaries", () => {
    expect(parseTimeString("100000000d", () => 0)).toBe(-8_640_000_000_000_000);
    expect(parseTimeString("8640000000000000", now)).toBe(8_640_000_000_000_000);
  });

  test.each(["999999999999d", "8640000000000001", "9".repeat(310), `${"9".repeat(310)}d`])(
    "rejects out-of-range or non-finite timestamps: %s",
    (input) => {
      expect(() => parseTimeString(input, now)).toThrow(InputValidationError);
    },
  );

  test("rejects empty and invalid values with typed guidance", () => {
    expect(() => parseTimeString(" ", now)).toThrow(InputValidationError);
    expect(() => parseTimeString("5x", now)).toThrow('Invalid time string: "5x"');
  });

  test.each([
    "5",
    "60",
    "45",
    "30",
    "0",
    "2026",
    "1709391000",
    "999999999999",
    " 5 ",
    "+5",
    "-5",
    "1.5",
    "-.5",
    "5.",
  ])("rejects bare numbers without a duration unit: %s", (input) => {
    expect(() => parseTimeString(input, now)).toThrow(
      new InputValidationError(
        `Invalid time string: "${input}". Use relative durations (5m, 1h, 2d), ` +
          'ISO 8601, epoch ms, or "now".',
      ),
    );
  });
});

describe("resolveTimeWindow", () => {
  test.each(["since", "until"] as const)(
    "rejects a bare number in --%s with invalid-time guidance",
    (flag) => {
      expect(() =>
        resolveTimeWindow({ [flag]: "45", defaultWindowMs: 3_600_000 }, () => 1_800_000_000_000),
      ).toThrow('Invalid time string: "45"');
    },
  );

  test("derives the default start from a historical end", () => {
    expect(
      resolveTimeWindow(
        {
          until: "1709391000000",
          defaultWindowMs: 3_600_000,
        },
        () => 1_800_000_000_000,
      ),
    ).toEqual({
      startTimeMs: 1_709_387_400_000,
      endTimeMs: 1_709_391_000_000,
    });
  });

  test("rejects an inverted window", () => {
    expect(() =>
      resolveTimeWindow({
        since: "1709391000000",
        until: "1709381000000",
        defaultWindowMs: 3_600_000,
      }),
    ).toThrow("--since must resolve to a time before --until");
  });
});
