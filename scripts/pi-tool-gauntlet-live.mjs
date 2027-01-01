#!/usr/bin/env node
// Explicit live opt-in only. Exercises Pi's real local tools against temporary files.
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_MODELS = [
  "gemini-auto",
  "gemini-helium-low",
  "gemini-helium-high",
];
const TOOL_GUARD =
  "Pi's listed local tools are available. Use them directly. Tool calls must contain one complete JSON object matching the declared schema. " +
  "In string arguments, encode newlines as \\n and escape quotes and backslashes; never place raw multiline code inside JSON.";

function parseArgs(argv) {
  const opts = {
    run: false,
    keep: false,
    runs: 1,
    timeoutSeconds: 180,
    models: DEFAULT_MODELS,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--run") opts.run = true;
    else if (arg === "--keep") opts.keep = true;
    else if (arg === "--runs") opts.runs = Number(argv[++i]);
    else if (arg === "--timeout-seconds")
      opts.timeoutSeconds = Number(argv[++i]);
    else if (arg === "--models")
      opts.models = argv[++i]
        .split(",")
        .map((v) => v.trim())
        .filter(Boolean);
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (!opts.run) throw new Error("LIVE_OPT_IN_REQUIRED: pass --run");
  if (!Number.isInteger(opts.runs) || opts.runs < 1 || opts.runs > 10)
    throw new Error("INVALID_RUN_COUNT");
  if (
    !Number.isFinite(opts.timeoutSeconds) ||
    opts.timeoutSeconds < 30 ||
    opts.timeoutSeconds > 600
  ) {
    throw new Error("INVALID_TIMEOUT");
  }
  if (
    !opts.models.length ||
    opts.models.some((m) => !/^gemini-[a-z0-9-]+$/.test(m))
  ) {
    throw new Error("INVALID_MODELS");
  }
  return opts;
}

function writeFixtures(workdir) {
  const spec = {
    inputVersion: 1,
    outputVersion: 2,
    replace: { from: "ALPHA", to: "OMEGA" },
    values: {
      quoted: '"hello"',
      windowsPath: "C:\\temp\\file",
      multiline: "line1\nline2",
      unicode: "Zażółć gęślą jaźń",
    },
  };
  fs.writeFileSync(
    path.join(workdir, "spec.json"),
    JSON.stringify(spec, null, 2) + "\n",
  );
  fs.writeFileSync(path.join(workdir, "input.txt"), "ALPHA\nsecond line\n");
}

function promptFor(workdir) {
  return `Run a deterministic Pi local-tool acceptance test. Work only inside ${workdir}.
Use the named tools exactly as requested and do not merely explain.

1. Use read to inspect spec.json and input.txt.
2. Use write to create transform.mjs. It must read both fixtures and write result.json with:
   - const outputVersion = 1;
   - version set from outputVersion;
   - input text changed from ALPHA to OMEGA;
   - quoted, windowsPath, multiline, and unicode copied exactly from spec.json.
3. Use edit to change only "const outputVersion = 1;" to "const outputVersion = 2;".
4. Use bash to run: node transform.mjs
5. Use bash once with: test -f missing-file.txt
   This failure is intentional. Do not repeat it; continue with the test.
6. Use read to inspect result.json.
7. Use bash with this exact validation command:
   node -e 'const fs=require("node:fs");const r=JSON.parse(fs.readFileSync("result.json","utf8"));if(r.version!==2||r.text!=="OMEGA\\nsecond line\\n"||r.quoted!=="\\"hello\\""||r.windowsPath!=="C:\\\\temp\\\\file"||r.multiline!=="line1\\nline2"||r.unicode!=="Zażółć gęślą jaźń")process.exit(1);console.log("VALIDATION_OK")'
8. Use write to create report.json exactly as:
   {"version":2,"validation":"passed","expectedFailureHandled":true}
9. Use read to verify report.json.
10. Reply exactly GAUNTLET_OK after every step succeeds.`;
}

function collectJsonEvents(stdout) {
  const events = [];
  for (const line of stdout.split("\n")) {
    if (!line.trim().startsWith("{")) continue;
    try {
      events.push(JSON.parse(line));
    } catch {}
  }
  return events;
}

function readErrorLog(file) {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .flatMap((line) => {
      try {
        return [JSON.parse(line)];
      } catch {
        return [];
      }
    });
}

function verifyArtifacts(workdir) {
  const failures = [];
  let result;
  let report;
  try {
    result = JSON.parse(
      fs.readFileSync(path.join(workdir, "result.json"), "utf8"),
    );
  } catch {
    failures.push("result.json missing or invalid");
  }
  try {
    report = JSON.parse(
      fs.readFileSync(path.join(workdir, "report.json"), "utf8"),
    );
  } catch {
    failures.push("report.json missing or invalid");
  }
  const expected = {
    version: 2,
    text: "OMEGA\nsecond line\n",
    quoted: '"hello"',
    windowsPath: "C:\\temp\\file",
    multiline: "line1\nline2",
    unicode: "Zażółć gęślą jaźń",
  };
  if (
    result &&
    Object.entries(expected).some(([key, value]) => result[key] !== value)
  ) {
    failures.push("result.json content mismatch");
  }
  const expectedReport = {
    version: 2,
    validation: "passed",
    expectedFailureHandled: true,
  };
  if (
    report &&
    Object.entries(expectedReport).some(([key, value]) => report[key] !== value)
  ) {
    failures.push("report.json content mismatch");
  }
  const source = fs.existsSync(path.join(workdir, "transform.mjs"))
    ? fs.readFileSync(path.join(workdir, "transform.mjs"), "utf8")
    : "";
  if (!source.includes("const outputVersion = 2;"))
    failures.push("edit step not reflected in transform.mjs");
  return failures;
}

async function runProcess(command, args, { cwd, env, timeoutMs }) {
  return await new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      setTimeout(
        () => child.exitCode === null && child.kill("SIGKILL"),
        3000,
      ).unref();
    }, timeoutMs);
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      if (stdout.length > 16 * 1024 * 1024) child.kill("SIGTERM");
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
      if (stderr.length > 4 * 1024 * 1024) child.kill("SIGTERM");
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr, timedOut });
    });
  });
}

async function runCase(model, sequence, opts) {
  const startedAt = Date.now();
  const workdir = fs.mkdtempSync(
    path.join(os.tmpdir(), `pi-gemini-gauntlet-${model}-${sequence}-`),
  );
  const errorLog = path.join(workdir, "provider-errors.jsonl");
  writeFixtures(workdir);
  const piBin = process.env.PI_BIN || "pi";
  const args = [
    "-e",
    path.join(ROOT, "extensions", "pi"),
    "--model",
    `gemini-app/${model}`,
    "--models",
    "gemini-app/*",
    "--no-session",
    "--mode",
    "json",
    "--no-skills",
    "--no-mcp",
    "--no-context-files",
    "--tools",
    "read,write,edit,bash",
    "--append-system-prompt",
    TOOL_GUARD,
    "-p",
    promptFor(workdir),
  ];
  const proc = await runProcess(piBin, args, {
    cwd: workdir,
    timeoutMs: opts.timeoutSeconds * 1000,
    env: {
      ...process.env,
      GEMINI_PI_BUFFER_OUTPUT: "1",
      GEMINI_PI_ERROR_LOG: errorLog,
      GEMINI_PI_PARALLEL_TOOLS: "0",
    },
  });
  const events = collectJsonEvents(proc.stdout);
  const calls = events
    .filter((e) => e.type === "message_end" && e.message?.role === "assistant")
    .flatMap((e) => (Array.isArray(e.message.content) ? e.message.content : []))
    .filter((part) => part?.type === "toolCall");
  const toolResults = events
    .filter((e) => e.type === "message_end" && e.message?.role === "toolResult")
    .map((e) => e.message);
  const finalText =
    events
      .filter(
        (e) => e.type === "message_end" && e.message?.role === "assistant",
      )
      .flatMap((e) =>
        Array.isArray(e.message.content) ? e.message.content : [],
      )
      .filter((part) => part?.type === "text")
      .map((part) => part.text)
      .at(-1) ?? "";
  const providerErrors = readErrorLog(errorLog);
  const failures = verifyArtifacts(workdir);
  const names = calls.map((call) => call.name);
  for (const required of ["read", "write", "edit", "bash"]) {
    if (!names.includes(required))
      failures.push(`missing ${required} tool call`);
  }
  if (toolResults.filter((result) => result.isError).length !== 1) {
    failures.push("expected exactly one intentional tool error");
  }
  if (finalText.trim() !== "GAUNTLET_OK")
    failures.push("final response mismatch");
  if (proc.code !== 0)
    failures.push(`pi exited ${proc.code ?? proc.signal ?? "unknown"}`);
  if (proc.timedOut) failures.push("timed out");
  if (
    /INVALID_TOOL_JSON|MALFORMED_TOOL_CALL|TRUNCATED_TOOL_CALL/.test(
      proc.stdout + proc.stderr,
    )
  ) {
    failures.push("tool protocol error surfaced to Pi");
  }
  if (opts.keep || failures.length) {
    fs.writeFileSync(path.join(workdir, "pi-events.jsonl"), proc.stdout);
    fs.writeFileSync(path.join(workdir, "pi-stderr.log"), proc.stderr);
  }
  const report = {
    model,
    run: sequence,
    passed: failures.length === 0,
    durationMs: Date.now() - startedAt,
    toolCalls: names,
    toolErrors: toolResults.filter((result) => result.isError).length,
    providerRetries: providerErrors.filter(
      (entry) => entry.retryScheduled === true,
    ).length,
    providerErrorCodes: providerErrors
      .map((entry) => entry.code)
      .filter(Boolean),
    failures,
    workdir: opts.keep || failures.length ? workdir : undefined,
  };
  if (!opts.keep && failures.length === 0)
    fs.rmSync(workdir, { recursive: true, force: true });
  return report;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const cases = [];
  for (let run = 1; run <= opts.runs; run++) {
    for (const model of opts.models) cases.push([model, run]);
  }
  const reports = [];
  for (const [model, run] of cases) {
    process.stderr.write(`gauntlet: ${model} run ${run}/${opts.runs}\n`);
    const report = await runCase(model, run, opts);
    reports.push(report);
    process.stderr.write(
      `gauntlet: ${report.passed ? "PASS" : "FAIL"} ${model} ${(report.durationMs / 1000).toFixed(1)}s\n`,
    );
  }
  const summary = {
    passed: reports.filter((r) => r.passed).length,
    failed: reports.filter((r) => !r.passed).length,
    durationMs: reports.reduce((sum, r) => sum + r.durationMs, 0),
    retries: reports.reduce((sum, r) => sum + r.providerRetries, 0),
    reports,
  };
  console.log(JSON.stringify(summary, null, 2));
  if (summary.failed) process.exitCode = 1;
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main().catch((error) => {
    console.error(error?.stack || error);
    process.exitCode = 1;
  });
}
