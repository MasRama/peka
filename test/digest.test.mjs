import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildDigest } from "../scripts/lib/digest.mjs";

const fixture = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "transcript.jsonl");

test("digest keeps conversation, tools and errors, drops noise", () => {
  const { text, toLine } = buildDigest(fixture, 0);
  assert.equal(toLine, 8);
  assert.match(text, /USER: Please fix the login bug/);
  assert.match(text, /ASSISTANT: Looking at auth\.ts now\./);
  assert.match(text, /TOOL Bash: \{"command":"npm test"\}/);
  assert.match(text, /\[tool error\] Error: cannot find module x/);
  assert.match(text, /USER: stop using npm, use pnpm/);
  for (const noise of ["secret reminder", "private musing", "ATTACHMENT BODY", "SIDECHAIN TEXT", "not json"]) {
    assert.ok(!text.includes(noise), `digest should not contain ${noise}`);
  }
});

test("digest starts after fromLine", () => {
  const { text } = buildDigest(fixture, 5);
  assert.match(text, /stop using npm/);
  assert.ok(!text.includes("login bug"));
});

test("digest restarts when fromLine is past the end", () => {
  const { text } = buildDigest(fixture, 999);
  assert.match(text, /login bug/);
});

test("digest keeps the most recent part when over budget", () => {
  const { text } = buildDigest(fixture, 0, { maxChars: 80 });
  assert.ok(text.startsWith("[… earlier part of the session omitted …]"));
  assert.ok(text.endsWith("ASSISTANT: Switched to pnpm."));
  assert.ok(!text.includes("login bug"));
});

test("digest appends the final assistant message once", () => {
  assert.ok(buildDigest(fixture, 0, { lastAssistantMessage: "All done." }).text.endsWith("ASSISTANT: All done."));
  const same = buildDigest(fixture, 0, { lastAssistantMessage: "Switched to pnpm." }).text;
  assert.equal(same.split("Switched to pnpm.").length, 2);
});

test("digest ignores a partially written last line", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "peka-digest-"));
  const file = path.join(dir, "t.jsonl");
  fs.writeFileSync(file, `${fs.readFileSync(fixture, "utf8")}{"type":"user","mess`);
  assert.equal(buildDigest(file, 0).toLine, 8);
});

test("digest of a missing file is empty", () => {
  assert.deepEqual(buildDigest("/nonexistent/t.jsonl", 3), { text: "", toLine: 3 });
});

test("digest leaves out injected records that are not the user speaking", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "peka-digest-"));
  const file = path.join(dir, "t.jsonl");
  const rows = [
    { type: "user", message: { content: "real request" } },
    { type: "user", isMeta: true, message: { content: [{ type: "text", text: "Base directory for this skill: SKILL BODY" }] } },
    { type: "user", isCompactSummary: true, message: { content: "This session is being continued SUMMARY" } },
    { type: "user", promptSource: "system", message: { content: "SYSTEM PROMPT" } },
    { type: "user", message: { content: "<task-notification><task-id>x</task-id>NOTIFY</task-notification>" } },
    { type: "user", message: { content: "<local-command-caveat>CAVEAT</local-command-caveat><local-command-stdout>STDOUT</local-command-stdout>" } },
  ];
  fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  const { text } = buildDigest(file, 0);
  assert.equal(text, "USER: real request");
});

test("digest keeps what the user sent while Claude was working, not notices from tasks or agents", () => {
  const queued = (attachment) => ({ type: "attachment", attachment: { type: "queued_command", commandMode: "prompt", ...attachment } });
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "peka-digest-")), "t.jsonl");
  const records = [
    queued({ prompt: "also use the blue one" }),
    queued({ prompt: [{ type: "image", source: { data: "AAAA" } }, { type: "text", text: "like this" }] }),
    queued({ prompt: "typed by a person", origin: { kind: "human" } }),
    queued({ prompt: "a task finished", commandMode: "task-notification" }),
    queued({ prompt: "from another agent", origin: { kind: "peer" } }),
    { type: "attachment", attachment: { type: "file", prompt: "not a message" } },
  ];
  fs.writeFileSync(file, records.map((r) => JSON.stringify(r)).join("\n") + "\n");
  assert.equal(buildDigest(file, 0).text, "USER: also use the blue one\nUSER: like this\nUSER: typed by a person");
});

test("digest incremental fromByte reads only appended lines and falls back on file rewrite", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "peka-digest-byte-"));
  const file = path.join(dir, "t.jsonl");
  const line1 = JSON.stringify({ type: "user", message: { content: "first turn" } }) + "\n";
  const line2 = JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "first reply" }] } }) + "\n";
  const line3 = JSON.stringify({ type: "user", message: { content: "second turn" } }) + "\n";
  fs.writeFileSync(file, line1 + line2);

  const first = buildDigest(file, 0, { fromByte: 0 });
  assert.equal(first.toLine, 2);
  assert.equal(first.toByte, Buffer.byteLength(line1 + line2));
  assert.match(first.text, /first turn/);

  fs.appendFileSync(file, line3);
  const inc = buildDigest(file, first.toLine, { fromByte: first.toByte });
  assert.equal(inc.toLine, 3);
  assert.equal(inc.toByte, Buffer.byteLength(line1 + line2 + line3));
  assert.equal(inc.text, "USER: second turn");

  // Rewrite with a shorter file so fromByte is invalid: falls back cleanly.
  fs.writeFileSync(file, line3);
  const reset = buildDigest(file, first.toLine, { fromByte: first.toByte });
  assert.equal(reset.toLine, 1);
  assert.equal(reset.text, "USER: second turn");
});

test("digest tail-only mode (needLineCount: false) matches full digest on large files", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "peka-digest-tail-"));
  const file = path.join(dir, "big.jsonl");
  const lines = [];
  for (let i = 0; i < 1200; i++) {
    lines.push(JSON.stringify({ type: "user", message: { content: `turn ${i} ${"x".repeat(300)}` } }));
  }
  fs.writeFileSync(file, lines.join("\n") + "\n");

  const full = buildDigest(file, 0, { maxChars: 30000 });
  const tail = buildDigest(file, 0, { maxChars: 30000, needLineCount: false });
  assert.equal(tail.text, full.text);
});
