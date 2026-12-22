import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { buildReport, collectTurns } from "../scripts/lib/retro.mjs";

const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "scripts", "peka.mjs");
const NOW = new Date("2026-05-10T12:00:00Z");
const DAY = 86400000;
const ago = (days) => new Date(NOW.getTime() - days * DAY).toISOString();

const user = (text, timestamp, extra = {}) => ({ type: "user", timestamp, message: { role: "user", content: text }, ...extra });
const reply = (text, timestamp) => ({ type: "assistant", timestamp, message: { role: "assistant", content: [{ type: "text", text }] } });
const toolResult = (text, timestamp) => ({
  type: "user",
  timestamp,
  message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t", is_error: true, content: text }] },
});

function home() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "peka-retro-"));
}

function write(claude, project, id, records, { mtime = NOW, tail = "\n" } = {}) {
  const dir = path.join(claude, "projects", project);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${id}.jsonl`);
  fs.writeFileSync(file, records.map((r) => JSON.stringify(r)).join("\n") + tail);
  fs.utimesSync(file, mtime, mtime);
}

const texts = (found) => found.sessions.flatMap((s) => s.turns.map((t) => t.text));

test("collects typed messages with the reply they answer, and nothing else", () => {
  const claude = home();
  write(claude, "-work-app", "s1", [
    user("build the page", ago(1)),
    reply("Working on it.", ago(1)),
    toolResult("ENOENT", ago(1)),
    reply("The page is ready.", ago(1)),
    user("too much text again", ago(0.9)),
    user("skill body", ago(0.9), { isMeta: true }),
    user("from a subagent", ago(0.9), { isSidechain: true }),
    user("<command-name>/peka:status</command-name>", ago(0.9)),
    { type: "attachment", timestamp: ago(0.85), attachment: { type: "queued_command", commandMode: "prompt", prompt: "no, the other one" } },
    user("[Request interrupted by user]", ago(0.8)),
  ]);
  const found = collectTurns(claude, { now: NOW });
  assert.deepEqual(texts(found), ["build the page", "too much text again", "no, the other one", "(the user stopped the agent)"]);
  assert.equal(found.sessions[0].turns[1].reply, "The page is ready.");
  assert.match(buildReport(found, { days: 7, now: NOW }).text, /too much text again\n {2}\(after the agent said: The page is ready\.\)/);
});

test("keeps to the days and the project asked for, also inside a long session", () => {
  const claude = home();
  write(claude, "-work-app", "s1", [user("old", ago(9)), user("recent", ago(2))]);
  write(claude, "-work-app", "s0", [user("whole session is old", ago(20))], { mtime: new Date(NOW.getTime() - 20 * DAY) });
  write(claude, "-work-site", "s2", [user("other project", ago(1))]);
  assert.deepEqual(texts(collectTurns(claude, { now: NOW })).sort(), ["other project", "recent"]);
  assert.deepEqual(texts(collectTurns(claude, { now: NOW, days: 30 })).length, 4);
  assert.deepEqual(texts(collectTurns(claude, { now: NOW, project: "site" })), ["other project"]);
});

test("a resumed session does not count its copied messages twice", () => {
  const claude = home();
  const first = user("is it done?", ago(2));
  write(claude, "-work-app", "s1", [first]);
  write(claude, "-work-app", "s2", [first, user("is it done?", ago(1))]);
  assert.equal(texts(collectTurns(claude, { now: NOW })).length, 2);
});

test("drops messages a tool keeps sending, keeps short ones the user repeats", () => {
  const claude = home();
  const notice = (n) => `Update on pull request #${n} (https://example.com/repo-${n}): ${"all checks passed, look into each item. ".repeat(5)}`;
  write(claude, "-work-app", "s1", [
    ...[1, 22, 333, 4, 5].map((n, i) => user(notice(n), ago(3 - i / 10))),
    ...[1, 2, 3, 4, 5, 6].map((i) => user("is it done?", ago(2 - i / 10))),
  ]);
  const found = collectTurns(claude, { now: NOW });
  assert.equal(found.automated, 5);
  assert.deepEqual(new Set(texts(found)), new Set(["is it done?"]));
  assert.match(buildReport(found, { days: 7, now: NOW }).text, /Left out 5 messages/);
});

test("pasted blocks and attachments do not crowd out what was typed", () => {
  const claude = home();
  write(claude, "-work-app", "s1", [
    user('[Image: a.png; ref=1] [Image: b.png; ref=2] still ugly <ctx version="1"><item id="1">long</item></ctx>', ago(1)),
  ]);
  assert.deepEqual(texts(collectTurns(claude, { now: NOW })), ["[attached] still ugly  [attached]"]);
});

test("reads lines longer than one chunk and skips a half-written last line", () => {
  const claude = home();
  const image = { type: "image", source: { data: "A".repeat(9 * 1024 * 1024) } };
  const big = user("", ago(1));
  big.message.content = [image, { type: "text", text: "make it like this" }];
  write(claude, "-work-app", "s1", [user("first", ago(2)), big, user("after the image", ago(0.5)), user("cut off", ago(0.1))], { tail: "" });
  assert.deepEqual(texts(collectTurns(claude, { now: NOW })), ["first", "make it like this", "after the image"]);
});

test("the report fits its budget, keeps the newest messages, and says what is missing", () => {
  const turns = (n) => Array.from({ length: n }, (_, i) => ({ at: NOW.getTime() - (n - i) * 60000, text: `message ${i} ${"x".repeat(80)}`, reply: "" }));
  const found = { automated: 0, sessions: [{ project: "new", session: "a", turns: turns(10) }, { project: "old", session: "b", turns: turns(100) }] };
  const r = buildReport(found, { days: 7, now: NOW, maxChars: 4000 });
  assert.ok(r.text.length < 4400, String(r.text.length));
  assert.equal(r.total, 110);
  assert.ok(r.shown > 10 && r.shown < 110);
  assert.match(r.text, /message 99 /);
  assert.match(r.text, /did not fit/);
  assert.ok(r.text.indexOf("message 98 ") < r.text.indexOf("message 99 "), "messages stay in order");
});

test("cli: writes the report, records answers, and shows them next time", () => {
  const root = home();
  const env = { ...process.env, PEKA_HOME: path.join(root, "peka"), CLAUDE_CONFIG_DIR: path.join(root, "claude") };
  for (const key of ["DEVIN_PLUGIN_ROOT", "DEVIN_PROJECT_DIR", "AI_AGENT"]) delete env[key];
  fs.mkdirSync(env.CLAUDE_CONFIG_DIR, { recursive: true });
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], { env, encoding: "utf8" });
  assert.equal(run("retro").status, 1, "needs setup");
  assert.equal(run("setup", "--apply").status, 0);
  assert.match(run("retro").stdout, /Nothing typed in the last 7 days/);

  const stateFile = path.join(env.PEKA_HOME, "state", "retro.json");
  assert.equal(fs.existsSync(stateFile), false, "an empty retro does not count as one");
  write(env.CLAUDE_CONFIG_DIR, "-work-app", "s1", [user("too long again", new Date(Date.now() - 3600000).toISOString())], { mtime: new Date() });
  const first = run("retro", "--days", "3");
  assert.equal(first.status, 0, first.stderr);
  const report = first.stdout.match(/^Report: (.+)$/m)[1];
  assert.match(fs.readFileSync(report, "utf8"), /too long again/);
  assert.ok(JSON.parse(fs.readFileSync(stateFile, "utf8")).lastRunAt);

  const done = run("retro", "done", "--applied", "shorter replies", "--applied", "push check", "--declined", "new hook");
  assert.equal(done.status, 0, done.stderr);
  const second = run("retro").stdout.match(/^Report: (.+)$/m)[1];
  const text = fs.readFileSync(second, "utf8");
  assert.match(text, /applied: shorter replies/);
  assert.match(text, /applied: push check/);
  assert.match(text, /declined: new hook/);

  for (const bad of [["retro", "done"], ["retro", "--days", "x"], ["retro", "--days", "0"], ["retro", "nonsense"], ["retro", "done", "--applied", "a", "b"]]) {
    assert.equal(run(...bad).status, 2, bad.join(" "));
  }
});
