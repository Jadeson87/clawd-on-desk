"use strict";

// Read the general Codex/GPT subscription quota from the official Codex App
// Server.  Rollout JSONL is intentionally not used here: it can contain a
// Spark limit or an old turn's cached value, neither of which is the account's
// current general Codex quota.

const fs = require("node:fs");
const path = require("node:path");
const { spawn: defaultSpawn } = require("node:child_process");

const CODEX_LIMIT_ID = "codex";
const SPARK_LIMIT_IDS = new Set(["codex_bengalfox", "gpt-5.3-codex-spark"]);
const LONG_WINDOW_THRESHOLD_MINUTES = 24 * 60;
const DEFAULT_REFRESH_INTERVAL_MS = 2 * 60 * 1000;
const DEFAULT_REQUEST_TIMEOUT_MS = 20 * 1000;
const DEFAULT_RESTART_DELAY_MS = 5 * 1000;

function clampPercent(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return null;
  return Math.max(0, Math.min(100, Math.round(number)));
}

function normalizeLimitId(value) {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

function asArray(value) {
  if (Array.isArray(value)) return value;
  if (!value || typeof value !== "object") return [];
  return Object.entries(value).map(([key, entry]) => {
    if (!entry || typeof entry !== "object") return null;
    return {
      ...entry,
      limitId: entry.limitId || entry.limit_id || key,
    };
  }).filter(Boolean);
}

// App Server versions have returned both an array (`rateLimits`) and an
// object keyed by limit id (`rateLimitsByLimitId`). Accept both forms, plus
// the JSON-RPC result wrapper, so a client update cannot silently regress when
// the server adds a compatibility envelope.
function extractRateLimitEntries(value) {
  if (!value || typeof value !== "object") return [];
  if (Array.isArray(value)) return value;

  const result = value.result && typeof value.result === "object" ? value.result : null;
  const source = result || value;
  const entries = [];
  if (source.rateLimitsByLimitId && typeof source.rateLimitsByLimitId === "object") {
    entries.push(...asArray(source.rateLimitsByLimitId));
  }
  if (source.rate_limits_by_limit_id && typeof source.rate_limits_by_limit_id === "object") {
    entries.push(...asArray(source.rate_limits_by_limit_id));
  }
  if (source.rateLimits !== undefined) entries.push(...asArray(source.rateLimits));
  if (source.rate_limits !== undefined) entries.push(...asArray(source.rate_limits));
  // Some test/dev builds return the single limit object directly.
  if (!entries.length && (source.primary || source.secondary)) entries.push(source);
  return entries;
}

function toEpochMs(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return null;
  // App Server uses Unix seconds; tolerate milliseconds for forward
  // compatibility with adapters that already converted the value.
  return Math.round(number < 1e12 ? number * 1000 : number);
}

function readBucket(value, nowMs, capturedAt) {
  if (!value || typeof value !== "object") return null;
  const usedPercent = clampPercent(value.usedPercent ?? value.used_percent);
  if (usedPercent === null) return null;
  const windowRaw = value.windowDurationMins ?? value.window_duration_mins
    ?? value.windowMinutes ?? value.window_minutes;
  const windowMinutes = Number(windowRaw);
  const out = { usedPercent };
  if (Number.isFinite(windowMinutes) && windowMinutes > 0) {
    out.windowMinutes = Math.round(windowMinutes);
  }
  const resetRaw = value.resetsAt ?? value.resets_at ?? value.resetAt ?? value.reset_at;
  const resetAt = toEpochMs(resetRaw);
  if (resetAt !== null) out.resetAt = resetAt;
  if (Number.isFinite(capturedAt)) out.capturedAt = Math.round(capturedAt);
  // Keep the argument visible to callers/tests while avoiding a fake reset
  // timestamp. The account store is the authority for expiry validation.
  void nowMs;
  return out;
}

function chooseField(key, bucket) {
  const minutes = Number(bucket && bucket.windowMinutes);
  if (Number.isFinite(minutes) && minutes > 0) {
    return minutes >= LONG_WINDOW_THRESHOLD_MINUTES ? "codexWeekly" : "codexFiveHour";
  }
  return key === "primary" ? "codexFiveHour" : "codexWeekly";
}

function normalizeCodexRateLimitsResponse(response, nowMs = Date.now()) {
  const entries = extractRateLimitEntries(response);
  const codex = entries.filter((entry) => {
    const id = normalizeLimitId(entry && (entry.limitId || entry.limit_id));
    // Never let Spark or an unknown named limit become the general quota.
    return id === CODEX_LIMIT_ID && !SPARK_LIMIT_IDS.has(id);
  });
  if (!codex.length) return null;

  // A response normally contains one exact codex entry. If a compatibility
  // envelope duplicates it, use the first complete representation.
  const entry = codex.find((candidate) => candidate && (candidate.primary || candidate.secondary)) || codex[0];
  const capturedAt = Number.isFinite(Number(entry && entry.capturedAt))
    ? Number(entry.capturedAt)
    : nowMs;
  const group = {};
  for (const key of ["primary", "secondary"]) {
    const bucket = readBucket(entry && entry[key], nowMs, capturedAt);
    if (!bucket) continue;
    let field = chooseField(key, bucket);
    if (group[field]) field = field === "codexFiveHour" ? "codexWeekly" : "codexFiveHour";
    group[field] = bucket;
  }
  return Object.keys(group).length ? group : null;
}

function getRemainingPercent(group) {
  const used = Object.values(group || {})
    .map((bucket) => Number(bucket && bucket.usedPercent))
    .filter(Number.isFinite)
    .map((value) => Math.max(0, Math.min(100, value)));
  if (!used.length) return null;
  return Math.max(0, Math.min(100, Math.round(100 - Math.max(...used))));
}

function resolveCodexCommand(options = {}) {
  if (typeof options.command === "string" && options.command.trim()) return options.command.trim();
  if (typeof process.env.CLAWD_CODEX_PATH === "string" && process.env.CLAWD_CODEX_PATH.trim()) {
    return process.env.CLAWD_CODEX_PATH.trim();
  }
  if (process.platform === "win32") {
    const candidates = [
      process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "Programs", "OpenAI", "Codex", "bin", "codex.exe"),
      process.env.ProgramFiles && path.join(process.env.ProgramFiles, "OpenAI", "Codex", "bin", "codex.exe"),
      process.env.USERPROFILE && path.join(process.env.USERPROFILE, "AppData", "Local", "Programs", "OpenAI", "Codex", "bin", "codex.exe"),
    ].filter(Boolean);
    const found = candidates.find((candidate) => {
      try { return fs.existsSync(candidate); } catch { return false; }
    });
    if (found) return found;
  }
  return process.platform === "win32" ? "codex.exe" : "codex";
}

function createCodexQuotaClient(options = {}) {
  const spawn = typeof options.spawn === "function" ? options.spawn : defaultSpawn;
  const now = typeof options.now === "function" ? options.now : Date.now;
  const setTimeoutFn = typeof options.setTimeout === "function" ? options.setTimeout : setTimeout;
  const clearTimeoutFn = typeof options.clearTimeout === "function" ? options.clearTimeout : clearTimeout;
  const setIntervalFn = typeof options.setInterval === "function" ? options.setInterval : setInterval;
  const clearIntervalFn = typeof options.clearInterval === "function" ? options.clearInterval : clearInterval;
  const command = resolveCodexCommand(options);
  const refreshIntervalMs = Number.isFinite(options.refreshIntervalMs)
    ? Math.max(10_000, options.refreshIntervalMs)
    : DEFAULT_REFRESH_INTERVAL_MS;
  const requestTimeoutMs = Number.isFinite(options.requestTimeoutMs)
    ? Math.max(1_000, options.requestTimeoutMs)
    : DEFAULT_REQUEST_TIMEOUT_MS;
  const restartDelayMs = Number.isFinite(options.restartDelayMs)
    ? Math.max(250, options.restartDelayMs)
    : DEFAULT_RESTART_DELAY_MS;
  const onQuota = typeof options.onQuota === "function" ? options.onQuota : () => {};
  const onError = typeof options.onError === "function" ? options.onError : () => {};
  const onStatus = typeof options.onStatus === "function" ? options.onStatus : () => {};
  const clientInfo = {
    name: "clawd-on-desk",
    title: "Clawd on Desk",
    version: String(options.version || "0.0.0"),
  };

  let child = null;
  let stdoutBuffer = "";
  let initialized = false;
  let stopped = true;
  let nextId = 1;
  let refreshTimer = null;
  let restartTimer = null;
  let refreshInFlight = null;
  const pending = new Map();

  function clearRefreshTimer() {
    if (refreshTimer) clearIntervalFn(refreshTimer);
    refreshTimer = null;
  }

  function clearRestartTimer() {
    if (restartTimer) clearTimeoutFn(restartTimer);
    restartTimer = null;
  }

  function rejectPending(error) {
    for (const [id, request] of pending) {
      clearTimeoutFn(request.timer);
      request.reject(error);
      pending.delete(id);
    }
  }

  function send(message) {
    if (!child || !child.stdin || child.stdin.destroyed) throw new Error("Codex App Server is not writable");
    child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  function request(method, params = {}) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeoutFn(() => {
        pending.delete(id);
        reject(new Error(`Codex App Server request timed out: ${method}`));
        restartAfterFailure();
      }, requestTimeoutMs);
      pending.set(id, { resolve, reject, timer, method });
      try {
        send({ jsonrpc: "2.0", id, method, params });
      } catch (error) {
        clearTimeoutFn(timer);
        pending.delete(id);
        reject(error);
      }
    });
  }

  function handleRateLimits(message) {
    const group = normalizeCodexRateLimitsResponse(message, now());
    if (!group) return false;
    try { onQuota(group); } catch (error) { onError(error); }
    const observedAt = now();
    onStatus({
      state: "ready",
      remainingPercent: getRemainingPercent(group),
      lastSuccessAt: observedAt,
      lastSeenAt: observedAt,
    });
    return true;
  }

  function handleMessage(message) {
    if (!message || typeof message !== "object") return;
    if (message.method === "account/rateLimits/updated") {
      handleRateLimits(message.params || message);
      return;
    }
    if (message.id === undefined || message.id === null) return;
    const requestState = pending.get(message.id);
    if (!requestState) return;
    pending.delete(message.id);
    clearTimeoutFn(requestState.timer);
    if (message.error) {
      const error = new Error(message.error.message || `Codex App Server error: ${requestState.method}`);
      error.code = message.error.code;
      requestState.reject(error);
      if (requestState.method !== "initialize") onError(error);
      return;
    }
    requestState.resolve(message.result);
  }

  function handleStdout(chunk) {
    stdoutBuffer += String(chunk || "");
    let newline;
    while ((newline = stdoutBuffer.indexOf("\n")) >= 0) {
      const line = stdoutBuffer.slice(0, newline).trim();
      stdoutBuffer = stdoutBuffer.slice(newline + 1);
      if (!line) continue;
      try { handleMessage(JSON.parse(line)); }
      catch (error) { onError(error); }
    }
  }

  function restartAfterFailure() {
    if (stopped || restartTimer) return;
    clearRefreshTimer();
    if (child && typeof child.kill === "function") {
      try { child.kill(); } catch {}
    }
    restartTimer = setTimeoutFn(() => {
      restartTimer = null;
      if (!stopped) start();
    }, restartDelayMs);
    if (typeof restartTimer.unref === "function") restartTimer.unref();
  }

  function handleClose(code, signal) {
    const closed = child;
    child = null;
    initialized = false;
    stdoutBuffer = "";
    rejectPending(new Error(`Codex App Server exited (${code ?? "?"}${signal ? `, ${signal}` : ""})`));
    clearRefreshTimer();
    if (!stopped) {
      onStatus({ state: "offline", lastSeenAt: now() });
      if (!restartTimer) {
        restartTimer = setTimeoutFn(() => {
          restartTimer = null;
          if (!stopped) start();
        }, restartDelayMs);
        if (typeof restartTimer.unref === "function") restartTimer.unref();
      }
    }
    return closed;
  }

  function start() {
    if (!stopped && child) return child;
    stopped = false;
    clearRestartTimer();
    onStatus({ state: "starting", lastSeenAt: now() });
    let nextChild;
    try {
      nextChild = spawn(command, ["app-server", "--stdio"], {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (error) {
      onError(error);
      restartAfterFailure();
      return null;
    }
    child = nextChild;
    if (child.stdout && typeof child.stdout.on === "function") child.stdout.on("data", handleStdout);
    if (child.stderr && typeof child.stderr.on === "function") child.stderr.on("data", () => {});
    if (typeof child.once === "function") {
      child.once("error", (error) => {
        onError(error);
        if (child === nextChild) handleClose(null, "error");
      });
      child.once("close", (code, signal) => {
        if (child === nextChild) handleClose(code, signal);
      });
    }
    request("initialize", { clientInfo })
      .then(() => {
        if (stopped || child !== nextChild) return;
        initialized = true;
        try { send({ jsonrpc: "2.0", method: "initialized", params: {} }); } catch {}
        refresh();
        clearRefreshTimer();
        refreshTimer = setIntervalFn(refresh, refreshIntervalMs);
        if (typeof refreshTimer.unref === "function") refreshTimer.unref();
      })
      .catch((error) => {
        onError(error);
        restartAfterFailure();
      });
    return child;
  }

  function refresh() {
    if (stopped) return Promise.resolve(null);
    if (!child) start();
    if (!initialized || refreshInFlight) return refreshInFlight || Promise.resolve(null);
    refreshInFlight = request("account/rateLimits/read", {})
      .then((result) => {
        handleRateLimits(result);
        return result;
      })
      .catch((error) => {
        onError(error);
        restartAfterFailure();
        return null;
      })
      .finally(() => { refreshInFlight = null; });
    return refreshInFlight;
  }

  function stop() {
    stopped = true;
    clearRefreshTimer();
    clearRestartTimer();
    rejectPending(new Error("Codex quota client stopped"));
    refreshInFlight = null;
    initialized = false;
    stdoutBuffer = "";
    if (child && typeof child.kill === "function") {
      try { child.kill(); } catch {}
    }
    child = null;
  }

  return {
    start,
    refresh,
    stop,
    getCommand: () => command,
    isRunning: () => !!child && !stopped,
  };
}

module.exports = {
  createCodexQuotaClient,
  normalizeCodexRateLimitsResponse,
  extractRateLimitEntries,
  getRemainingPercent,
  resolveCodexCommand,
  CODEX_LIMIT_ID,
  DEFAULT_REFRESH_INTERVAL_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
};
