"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert");
const { EventEmitter } = require("node:events");
const {
  normalizeCodexRateLimitsResponse,
  extractRateLimitEntries,
  getRemainingPercent,
} = require("../src/codex-quota-client");

const NOW = 1_800_000_000_000;

describe("Codex App Server quota normalization", () => {
  it("accepts the official array response and ignores Spark", () => {
    const group = normalizeCodexRateLimitsResponse({
      rateLimits: [
        {
          limitId: "codex_bengalfox",
          primary: { usedPercent: 0, windowDurationMins: 300, resetsAt: (NOW + 1e8) / 1000 },
        },
        {
          limitId: "codex",
          primary: { usedPercent: 23, windowDurationMins: 10080, resetsAt: (NOW + 1e8) / 1000 },
        },
      ],
    }, NOW);

    assert.deepStrictEqual(Object.keys(group), ["codexWeekly"]);
    assert.strictEqual(group.codexWeekly.usedPercent, 23);
    assert.strictEqual(getRemainingPercent(group), 77);
  });

  it("uses the most constrained window for one remaining percentage", () => {
    const group = normalizeCodexRateLimitsResponse({
      rateLimitsByLimitId: {
        codex: {
          primary: { usedPercent: 18, windowDurationMins: 300, resetsAt: (NOW + 1e8) / 1000 },
          secondary: { usedPercent: 42, windowDurationMins: 10080, resetsAt: (NOW + 1e8) / 1000 },
        },
      },
    }, NOW);

    assert.deepStrictEqual(Object.keys(group).sort(), ["codexFiveHour", "codexWeekly"]);
    assert.strictEqual(getRemainingPercent(group), 58);
  });

  it("fails closed when the response contains only Spark or unknown limits", () => {
    assert.strictEqual(normalizeCodexRateLimitsResponse({
      rateLimits: [{ limitId: "codex_bengalfox", primary: { usedPercent: 1 } }],
    }, NOW), null);
    assert.strictEqual(normalizeCodexRateLimitsResponse({
      rateLimits: [{ limitId: "codex_other", primary: { usedPercent: 1 } }],
    }, NOW), null);
  });

  it("clamps percentages and supports snake_case compatibility fields", () => {
    const group = normalizeCodexRateLimitsResponse({
      rate_limits: [{
        limit_id: "codex",
        primary: {
          used_percent: 120,
          window_duration_mins: 300,
          resets_at: (NOW + 1e8) / 1000,
        },
      }],
    }, NOW);
    assert.strictEqual(group.codexFiveHour.usedPercent, 100);
    assert.strictEqual(group.codexFiveHour.windowMinutes, 300);
  });

  it("extracts keyed and JSON-RPC-wrapped forms", () => {
    const entries = extractRateLimitEntries({
      result: {
        rateLimitsByLimitId: {
          codex: { primary: { usedPercent: 9 } },
        },
      },
    });
    assert.strictEqual(entries.length, 1);
    assert.strictEqual(entries[0].limitId, "codex");
  });
});

describe("Codex App Server quota client protocol", () => {
  it("initializes once, reads rate limits, and publishes the general group", async () => {
    class FakeChild extends EventEmitter {
      constructor() {
        super();
        this.stdout = new EventEmitter();
        this.stderr = new EventEmitter();
        this.stdin = {
          destroyed: false,
          write: (line) => {
            const message = JSON.parse(line);
            setImmediate(() => {
              if (message.method === "initialize") {
                this.stdout.emit("data", `${JSON.stringify({ jsonrpc: "2.0", id: message.id, result: {} })}\n`);
              } else if (message.method === "account/rateLimits/read") {
                this.stdout.emit("data", `${JSON.stringify({
                  jsonrpc: "2.0",
                  id: message.id,
                  result: [{
                    limitId: "codex",
                    primary: { usedPercent: 23, windowDurationMins: 10080, resetsAt: (NOW + 1e8) / 1000 },
                  }],
                })}\n`);
              }
            });
          },
        };
      }

      kill() {
        this.stdin.destroyed = true;
        setImmediate(() => this.emit("close", 0, null));
      }
    }

    let published = null;
    const client = require("../src/codex-quota-client").createCodexQuotaClient({
      spawn: () => new FakeChild(),
      refreshIntervalMs: 60_000,
      requestTimeoutMs: 500,
      onQuota: (group) => { published = group; },
    });
    client.start();
    await new Promise((resolve, reject) => {
      const deadline = Date.now() + 1000;
      const check = () => {
        if (published) return resolve();
        if (Date.now() >= deadline) return reject(new Error("fake App Server response timed out"));
        setTimeout(check, 10);
      };
      check();
    });
    client.stop();
    assert.strictEqual(published.codexWeekly.usedPercent, 23);
    assert.strictEqual(getRemainingPercent(published), 77);
  });
});
