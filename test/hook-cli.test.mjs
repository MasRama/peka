import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const hook = path.join(root, "scripts", "hook.mjs");

function run(event, stdin, setUp = true) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "peka-cli-"));
  const env = { ...process.env, PEKA_HOME: path.join(tmp, "peka"), CLAUDE_CONFIG_DIR: path.join(tmp, "claude") };
  if (setUp) {
    fs.mkdirSync(path.join(env.PEKA_HOME, "state"), { recursive: true });
    fs.writeFileSync(path.join(env.PEKA_HOME, "state", "setup.json"), "{}");
  }
  return { ...spawnSync(process.execPath, [hook, event], { input: stdin, env, encoding: "utf8" }), home: env.PEKA_HOME };
}

test("garbage stdin exits 0 with no output", () => {
  for (const event of ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "Stop", "SubagentStop", "Bogus"]) {
    for (const stdin of ["", "not json", "{\"tool_input\":", "[]"]) {
      const r = run(event, stdin);
      assert.equal(r.status, 0, `${event} ${stdin}`);
      assert.equal(r.stdout, "", `${event} ${stdin}`);
      assert.equal(r.stderr, "", `${event} ${stdin}`);
    }
  }
});

test("a valid event prints JSON", () => {
  const r = run("SessionStart", JSON.stringify({ session_id: "a" }), false);
  assert.equal(r.status, 0);
  assert.match(JSON.parse(r.stdout).systemMessage, /\/peka:setup/);
});

test("an internal error is logged, not raised", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "peka-cli-"));
  const home = path.join(tmp, "peka");
  fs.mkdirSync(path.join(home, "state"), { recursive: true });
  fs.writeFileSync(path.join(home, "state", "setup.json"), "{}");
  fs.writeFileSync(path.join(home, "memory"), "a file where a directory should be");
  const env = { ...process.env, PEKA_HOME: home, CLAUDE_CONFIG_DIR: path.join(tmp, "claude") };
  const r = spawnSync(process.execPath, [hook, "SessionStart"], { input: "{\"session_id\":\"a\"}", env, encoding: "utf8" });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, "");
  assert.match(fs.readFileSync(path.join(home, "state", "peka.log"), "utf8"), /SessionStart/);
});

test("hook fast paths handle PreToolUse, PostToolUse, UserPromptSubmit, UserPromptExpansion, and Stop accurately", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "peka-fast-hook-"));
  const home = path.join(tmp, "peka");
  const claude = path.join(tmp, "claude");
  const env = { ...process.env, PEKA_HOME: home, CLAUDE_CONFIG_DIR: claude };
  fs.mkdirSync(path.join(home, "state"), { recursive: true });
  fs.mkdirSync(path.join(home, "memory"), { recursive: true });
  fs.mkdirSync(path.join(home, "skills", "deploy"), { recursive: true });
  fs.writeFileSync(path.join(home, "skills", "deploy", "SKILL.md"), "---\nname: deploy\ndescription: d\n---\n");
  fs.writeFileSync(path.join(home, "state", "setup.json"), "{}");

  const call = (event, payload) =>
    spawnSync(process.execPath, [hook, event], { input: JSON.stringify(payload), env, encoding: "utf8" });

  // PreToolUse: non-PEKA read -> empty; PEKA memory write -> allow.
  const preNon = call("PreToolUse", { session_id: "s1", tool_name: "Read", tool_input: { file_path: path.join(tmp, "other.js") } });
  assert.equal(preNon.status, 0);
  assert.equal(preNon.stdout, "");

  const memFile = path.join(home, "memory", "note.md");
  const preAllow = call("PreToolUse", { session_id: "s1", tool_name: "Write", tool_input: { file_path: memFile, content: "hi" } });
  assert.equal(JSON.parse(preAllow.stdout).hookSpecificOutput.permissionDecision, "allow");

  // PostToolUse: normal Bash increments toolsSinceSkill; PEKA memory write resets turnsSinceMemory & builds MEMORY.md.
  call("SessionStart", { session_id: "s1", cwd: tmp });
  call("UserPromptSubmit", { session_id: "s1", cwd: tmp });
  call("PostToolUse", { session_id: "s1", tool_name: "Bash", tool_input: { command: "ls" } });
  let sess = JSON.parse(fs.readFileSync(path.join(home, "state", "sessions", "s1.json"), "utf8"));
  assert.equal(sess.turnsSinceMemory, 1);
  assert.equal(sess.toolsSinceSkill, 1);

  fs.writeFileSync(memFile, "---\nname: note\ndescription: A note\n---\nBody\n");
  call("PostToolUse", { session_id: "s1", tool_name: "Write", tool_input: { file_path: memFile } });
  sess = JSON.parse(fs.readFileSync(path.join(home, "state", "sessions", "s1.json"), "utf8"));
  assert.equal(sess.turnsSinceMemory, 0);
  assert.match(fs.readFileSync(path.join(home, "memory", "MEMORY.md"), "utf8"), /A note/);

  // UserPromptExpansion: non-PEKA command is no-op; PEKA skill records usage.
  call("UserPromptExpansion", { session_id: "s1", command_name: "unknown-cmd" });
  call("UserPromptExpansion", { session_id: "s1", command_name: "deploy" });
  const usage = JSON.parse(fs.readFileSync(path.join(home, "state", "usage.json"), "utf8"));
  assert.equal(usage.skills.deploy.uses, 1);

  // Stop with stop_hook_active returns immediately.
  const stop = call("Stop", { session_id: "s1", stop_hook_active: true });
  assert.equal(stop.status, 0);
  assert.equal(stop.stdout, "");
});

test("the PostToolUse fast path passes shell commands that name a skill on to the handler", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "peka-bash-hook-"));
  const home = path.join(tmp, "peka");
  const env = { ...process.env, PEKA_HOME: home, CLAUDE_CONFIG_DIR: path.join(tmp, "claude") };
  fs.mkdirSync(path.join(home, "state"), { recursive: true });
  fs.mkdirSync(path.join(home, "skills", "deploy"), { recursive: true });
  fs.writeFileSync(path.join(home, "state", "setup.json"), "{}");
  fs.writeFileSync(path.join(home, "skills", "deploy", "SKILL.md"), "---\nname: deploy\ndescription: d\n---\n");
  const post = (tool_input) =>
    spawnSync(process.execPath, [hook, "PostToolUse"], {
      input: JSON.stringify({ session_id: "s", tool_name: "Bash", tool_input }),
      env,
      encoding: "utf8",
    });
  for (const input of [{ command: "ls" }, {}, { command: 3 }, { command: `cat ${home}/skills/deploy/SKILL.md` }]) {
    const r = post(input);
    assert.equal(r.status, 0);
    assert.equal(r.stdout, "");
  }
  assert.equal(JSON.parse(fs.readFileSync(path.join(home, "state", "usage.json"), "utf8")).skills.deploy.uses, 1);
  const session = JSON.parse(fs.readFileSync(path.join(home, "state", "sessions", "s.json"), "utf8"));
  assert.equal(session.toolsSinceSkill, 4);
  assert.equal(fs.existsSync(path.join(home, "state", "peka.log")), false);
});
