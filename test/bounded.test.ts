import { describe, expect, test } from "vitest";
import { boundResult, hashId, parseTimeBound, snippet } from "../src/bounded";

describe("bounded output", () => {
  test("keeps a small payload intact", () => {
    const value = { ok: true, results: [{ id: "a" }] };
    const result = boundResult(value);
    expect(result.trimmed).toBe(false);
    expect(result.continuation).toBeUndefined();
    expect(JSON.parse(result.content)).toEqual(value);
  });

  test("trims a large root array and returns an item continuation", () => {
    const value = Array.from({ length: 2_000 }, (_, index) => ({
      id: `turn:${index}`,
      text: "x".repeat(80),
    }));
    const result = boundResult(value, { queryHash: "q" });
    expect(result.trimmed).toBe(true);
    expect(result.continuation).toBeDefined();

    const parsed = JSON.parse(result.content) as unknown[];
    expect(parsed.length).toBeLessThan(value.length);
    expect(parsed.length).toBeGreaterThan(0);
    expect(JSON.parse(Buffer.from(result.continuation!, "base64url").toString())).toMatchObject({
      unit: "items",
      offset: parsed.length,
      queryHash: "q",
    });
  });

  test("trims the largest object array and preserves the other fields", () => {
    const value = {
      ok: true,
      coverage: { searched: 2_000 },
      results: Array.from({ length: 2_000 }, (_, index) => ({
        id: `turn:${index}`,
        text: "x".repeat(80),
      })),
    };
    const result = boundResult(value, { queryHash: "q" });
    expect(result.trimmed).toBe(true);

    const parsed = JSON.parse(result.content) as typeof value;
    expect(parsed.ok).toBe(true);
    expect(parsed.coverage.searched).toBe(2_000);
    expect(parsed.results.length).toBeLessThan(value.results.length);
  });

  test("falls back to a byte prefix when no array can be trimmed", () => {
    const result = boundResult({ body: "x".repeat(50_000) }, { queryHash: "q" });
    expect(result.trimmed).toBe(true);
    expect(result.continuation).toBeDefined();
    expect(Buffer.byteLength(result.content, "utf8")).toBeLessThanOrEqual(40 * 1024);
    expect(JSON.parse(Buffer.from(result.continuation!, "base64url").toString())).toMatchObject({
      unit: "bytes",
      queryHash: "q",
    });
  });

  test("does not emit a continuation without a query hash", () => {
    const result = boundResult({ body: "x".repeat(50_000) });
    expect(result.trimmed).toBe(true);
    expect(result.continuation).toBeUndefined();
  });

  test("handles one oversized array element without an empty page", () => {
    const result = boundResult([{ body: "x".repeat(50_000) }], { queryHash: "q" });
    expect(result.trimmed).toBe(true);
    expect(result.content).not.toBe("[]");
    expect(Buffer.byteLength(result.content, "utf8")).toBeLessThanOrEqual(40 * 1024);
    expect(JSON.parse(Buffer.from(result.continuation!, "base64url").toString())).toMatchObject({
      unit: "bytes",
      queryHash: "q",
    });
  });

  test("does not split multibyte characters at the byte boundary", () => {
    const result = boundResult({ body: "é".repeat(30_000) }, { queryHash: "q" });
    expect(result.trimmed).toBe(true);
    expect(result.content).not.toContain("\uFFFD");
    expect(Buffer.byteLength(result.content, "utf8")).toBeLessThanOrEqual(40 * 1024);
  });

  test("trims a payload that exceeds the logical line budget", () => {
    const value = { results: Array.from({ length: 2_005 }, (_, index) => `line ${index}`) };
    const result = boundResult(value, { queryHash: "q" });
    expect(result.trimmed).toBe(true);

    const parsed = JSON.parse(result.content) as typeof value;
    expect(parsed.results.length).toBeLessThan(value.results.length);
  });

  test("trims a single large text field to the logical line budget", () => {
    const value = { body: Array.from({ length: 2_005 }, (_, index) => `line ${index}`).join("\n") };
    const result = boundResult(value, { queryHash: "q" });
    expect(result.trimmed).toBe(true);

    const parsed = JSON.parse(result.content) as { body: string };
    expect(parsed.body.split("\n").length).toBeLessThanOrEqual(1_900);
  });
});

describe("time bounds", () => {
  const now = Date.UTC(2026, 11, 8, 12, 0, 0);

  test("parses relative bounds", () => {
    expect(parseTimeBound("2h", now)).toBe(now - 2 * 3_600_000);
    expect(parseTimeBound("7d", now)).toBe(now - 7 * 86_400_000);
    expect(parseTimeBound("3w", now)).toBe(now - 3 * 604_800_000);
    expect(parseTimeBound("now", now)).toBe(now);
  });

  test("parses ISO dates", () => {
    expect(parseTimeBound("2026-01-02T03:04:05.000Z", now)).toBe(
      Date.parse("2026-01-02T03:04:05.000Z"),
    );
  });

  test("rejects an invalid bound", () => {
    expect(() => parseTimeBound("last tuesday", now)).toThrow("invalid time bound");
  });
});

describe("ids and snippets", () => {
  test("hashId is stable and distinguishes parts", () => {
    expect(hashId(["a", "b"])).toBe(hashId(["a", "b"]));
    expect(hashId(["a", "b"])).not.toBe(hashId(["a", "c"]));
  });

  test("snippet centers the match and collapses whitespace", () => {
    const text = "prefix\n\n" + "x".repeat(100) + " ECONNREFUSED retry " + "y".repeat(100);
    const value = snippet(text, "ECONNREFUSED", 80);
    expect(value).toContain("ECONNREFUSED");
    expect(value).not.toContain("\n");
    expect(value.startsWith("...")).toBe(true);
  });

  test("snippet returns a prefix when the query is absent", () => {
    expect(snippet("hello world", "missing", 5)).toBe("hello...");
  });
});
