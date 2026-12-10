import { describe, expect, test } from "bun:test";
import { TtlCache } from "../src/cache.ts";
import { assertSafeJavascript, queryFields } from "../src/policy.ts";
import { makeRateLimiter } from "../src/rate-limit.ts";

describe("queryFields", () => {
  test("finds fields in conditions, OR/NQ groups, ordering and field comparisons", () => {
    expect(
      queryFields(
        "active=true^priorityIN1,2^ORcaller_id.name=Abel^NQstateNOT IN6,7^ORDERBYDESCsys_updated_on^GROUPBYassignment_group" +
          "^assigned_toSAMEAScaller_id.manager^opened_at>javascript:gs.daysAgo(1)^EQ",
      ),
    ).toEqual({
      fields: ["active", "priority", "caller_id.name", "state", "sys_updated_on", "assignment_group", "assigned_to", "caller_id.manager", "opened_at"],
      relatedListQuery: false,
    });
  });

  test("ignores escaped carets and text search", () => {
    expect(queryFields("short_descriptionLIKEa^^caller_id.email^123TEXTQUERY321=vpn").fields).toEqual(["short_description"]);
  });

  test("flags related-list queries", () => {
    expect(queryFields("RLQUERYsys_user_grmember.user,>=1^group=x^ENDRLQUERY").relatedListQuery).toBe(true);
  });
});

describe("assertSafeJavascript", () => {
  test("allows known helpers", () => {
    for (const q of [
      "a=javascript:gs.getUserID()",
      "a=javascript:gs.getUserName()",
      "aINjavascript:getMyGroups()",
      "a>javascript:gs.beginningOfLastMonth()",
      "a>javascript:gs.hoursAgoStart(-3)",
      "a>javascript:gs.dateGenerate('2026-01-01','end')",
      "a=javascript: gs.getUserID();",
    ]) {
      expect(() => assertSafeJavascript(q)).not.toThrow();
    }
  });

  test("rejects other code", () => {
    for (const q of [
      "a=javascript:gs.getProperty('x')",
      "a=javascript:gs.getUserID();gs.log(1)",
      "a=javascript:gs.daysAgo(gs.getProperty('x'))",
      "a=javascript:(function(){return 1})()",
      "a=javascript:gs.getUserID()^^gs.log(1)",
    ]) {
      expect(() => assertSafeJavascript(q)).toThrow(/not allowed/);
    }
  });
});

describe("makeRateLimiter", () => {
  test("allows bursts up to the limit and refills over a minute", () => {
    let t = 0;
    const limiter = makeRateLimiter(60, () => t);
    for (let i = 0; i < 60; i++) expect(limiter.take("a").ok).toBe(true);
    const denied = limiter.take("a");
    expect(denied).toEqual({ ok: false, retryAfterSec: 1 });
    expect(limiter.take("b").ok).toBe(true);
    t += 1000;
    expect(limiter.take("a").ok).toBe(true);
    expect(limiter.take("a", 5).ok).toBe(false);
  });
});

describe("TtlCache", () => {
  test("shares loads, expires entries and drops failures", async () => {
    const cache = new TtlCache(2, 1000);
    let loads = 0;
    const load = async () => ++loads;
    expect(await Promise.all([cache.get("a", load), cache.get("a", load)])).toEqual([1, 1]);

    await expect(cache.get("bad", async () => Promise.reject(new Error("x")))).rejects.toThrow("x");
    await Bun.sleep(0);
    expect(await cache.get("bad", async () => "ok")).toBe("ok");

    // max 2 entries: "a" was used least recently and is evicted
    await cache.get("c", load);
    expect(cache.size).toBe(2);
    expect(await cache.get("a", load)).toBe(3);
  });
});
