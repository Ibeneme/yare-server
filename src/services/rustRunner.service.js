/**
 * Runs Rust for the Developer Sandbox by forwarding to a Rust Playground-compatible API
 * (default: the public https://play.rust-lang.org/execute). We never compile code on our own
 * servers. Limits: code size, request timeout, output size, plus per-IP rate limits in app.js.
 *
 * Env:
 *   RUST_RUNNER_URL       override the endpoint (e.g. a self-hosted playground)
 *   RUST_RUNNER_DISABLED  "true" to switch Rust runs off
 */
const https = require("https");
const http = require("http");

const RUNNER_URL = process.env.RUST_RUNNER_URL || "https://play.rust-lang.org/execute";
const CODE_LIMIT = 50_000; // bytes
const TIMEOUT_MS = 25_000;
const OUTPUT_LIMIT = 64_000; // characters per stream

const fail = (status, message) => Object.assign(new Error(message), { status });

const postJson = (url, body, timeoutMs) =>
  new Promise((resolve, reject) => {
    const u = new URL(url);
    const lib = u.protocol === "http:" ? http : https;
    const payload = JSON.stringify(body);
    const req = lib.request(
      u,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload), "User-Agent": "YareHeight-Sandbox/1.0" },
        timeout: timeoutMs,
      },
      (res) => {
        let data = "";
        res.setEncoding("utf8");
        res.on("data", (c) => {
          data += c;
          if (data.length > OUTPUT_LIMIT * 4) req.destroy(new Error("response too large"));
        });
        res.on("end", () => resolve({ status: res.statusCode, text: data }));
      },
    );
    req.on("timeout", () => req.destroy(Object.assign(new Error("timeout"), { code: "ETIMEDOUT" })));
    req.on("error", reject);
    req.end(payload);
  });

const clip = (s) => {
  const t = typeof s === "string" ? s : "";
  return t.length > OUTPUT_LIMIT ? `${t.slice(0, OUTPUT_LIMIT)}\n… output truncated` : t;
};

/** Compiles and runs `code`; resolves to { success, stdout, stderr, exitDetail, durationMs }. */
const runRust = async (code) => {
  if (String(process.env.RUST_RUNNER_DISABLED).toLowerCase() === "true") throw fail(503, "Rust runs are switched off right now.");
  if (typeof code !== "string" || !code.trim()) throw fail(400, "There's no Rust code to run.");
  if (Buffer.byteLength(code) > CODE_LIMIT) throw fail(413, `Rust code is limited to ${CODE_LIMIT / 1000} KB.`);

  const started = Date.now();
  let res;
  try {
    res = await postJson(
      RUNNER_URL,
      { channel: "stable", mode: "debug", edition: "2021", crateType: "bin", tests: false, backtrace: false, code },
      TIMEOUT_MS,
    );
  } catch (e) {
    if (e.code === "ETIMEDOUT") throw fail(504, "The Rust run took too long and was stopped.");
    throw fail(502, "The Rust runner is unavailable right now. Please try again shortly.");
  }
  if (res.status === 429) throw fail(429, "The Rust runner is busy. Wait a moment and try again.");
  if (res.status < 200 || res.status >= 300) throw fail(502, "The Rust runner couldn't run that code right now.");
  let body;
  try {
    body = JSON.parse(res.text);
  } catch {
    throw fail(502, "The Rust runner sent an unexpected reply.");
  }
  if (body && body.error && !("stdout" in body)) throw fail(502, String(body.error).slice(0, 300));
  return {
    success: Boolean(body.success),
    stdout: clip(body.stdout),
    stderr: clip(body.stderr),
    exitDetail: typeof body.exitDetail === "string" ? body.exitDetail.slice(0, 200) : body.success ? "" : "Build or run failed",
    durationMs: Date.now() - started,
  };
};

module.exports = { runRust, RUST_LIMITS: { CODE_LIMIT, TIMEOUT_MS, OUTPUT_LIMIT } };
