import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

function frontmatter(file) {
  const text = fs.readFileSync(file, "utf8");
  const m = text.match(/^---\n([\s\S]*?)\n---\n/);
  assert.ok(m, `${file} has no frontmatter`);
  const fields = {};
  for (const line of m[1].split("\n")) {
    const kv = line.match(/^([A-Za-z-]+):\s*(.*)$/);
    if (kv) fields[kv[1]] = kv[2].trim();
  }
  return { fields, body: text.slice(m[0].length) };
}

const agents = ["reviewer", "curator"];
const skills = ["setup", "search", "status", "review", "curate", "remember", "skill", "audit"];

test("agents declare name, description, model, and no Bash", () => {
  const expected = {
    reviewer: { model: "sonnet", background: undefined },
    curator: { model: "opus", background: undefined },
  };
  for (const name of agents) {
    const { fields, body } = frontmatter(path.join(root, "agents", `${name}.md`));
    assert.equal(fields.name, name);
    assert.ok(fields.description.length > 20);
    assert.equal(fields.model, expected[name].model, name);
    assert.equal(fields.effort, "medium", name);
    assert.equal(fields.background, expected[name].background, name);
    assert.equal(fields.tools, "Read, Write, Edit, Glob, Grep");
    assert.ok(body.trim().length > 200);
  }
});

test("skills declare name and description", () => {
  for (const name of skills) {
    const { fields, body } = frontmatter(path.join(root, "skills", name, "SKILL.md"));
    assert.equal(fields.name, name);
    assert.ok(fields.description.length > 20, name);
    assert.ok(body.includes("${CLAUDE_PLUGIN_ROOT}/scripts/peka.mjs"), `${name} calls the CLI`);
  }
});

test("hooks.json registers every event through the entrypoint", () => {
  const { hooks } = JSON.parse(fs.readFileSync(path.join(root, "hooks", "hooks.json"), "utf8"));
  const expected = {
    SessionStart: undefined,
    UserPromptSubmit: undefined,
    UserPromptExpansion: undefined,
    PreToolUse: "Write|Edit|Read|Glob|Grep|write|edit|apply_patch|read|glob|grep|run_subagent",
    PermissionRequest: "Write|Edit|Read|Glob|Grep|write|edit|apply_patch|read|glob|grep|exec",
    PostToolUse: "Write|Edit|Read|Bash|Skill|write|edit|read|exec|skill|run_subagent",
    PostCompact: undefined,
    SubagentStop: "^peka:(reviewer|curator)$",
  };
  assert.deepEqual(Object.keys(hooks).sort(), Object.keys(expected).sort());
  for (const [event, matcher] of Object.entries(expected)) {
    const [entry] = hooks[event];
    assert.equal(entry.matcher, matcher, event);
    assert.equal(entry.hooks[0].command, `node "\${CLAUDE_PLUGIN_ROOT}/scripts/hook.mjs" ${event}`);
    assert.equal(entry.hooks[0].timeout, 10);
  }
});

test("versions agree and docs exist", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  const plugin = JSON.parse(fs.readFileSync(path.join(root, ".claude-plugin", "plugin.json"), "utf8"));
  const devinPlugin = JSON.parse(fs.readFileSync(path.join(root, ".devin-plugin", "plugin.json"), "utf8"));
  assert.equal(pkg.version, "0.4.0");
  assert.equal(plugin.version, pkg.version);
  assert.equal(devinPlugin.name, plugin.name);
  assert.equal(devinPlugin.version, pkg.version);
  assert.deepEqual(devinPlugin.platforms, ["local"]);
  assert.equal(fs.existsSync(path.join(root, "hooks.json")), false, "root hooks.json would double-load in Devin");
  assert.match(fs.readFileSync(path.join(root, "CHANGELOG.md"), "utf8"), /## 0\.4\.0/);
  const readme = fs.readFileSync(path.join(root, "README.md"), "utf8");
  for (const section of ["Install", "How it works", "Privacy", "Cost", "Configuration", "Uninstall"]) {
    assert.match(readme, new RegExp(`^## ${section}`, "m"), section);
  }
});

test("no file mentions the project PEKA was inspired by", () => {
  const banned = new RegExp(["her", "mes"].join(""), "i");
  const walk = (dir) =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      // PEKA links project skills into .claude/skills; those links point outside the repo.
      if ([".git", "node_modules", ".superpowers"].includes(e.name) || e.isSymbolicLink()) return [];
      const p = path.join(dir, e.name);
      return e.isDirectory() ? walk(p) : [p];
    });
  for (const file of walk(root)) {
    assert.doesNotMatch(fs.readFileSync(file, "utf8"), banned, path.relative(root, file));
  }
});

test("agent prompts treat session text as data and forbid executable skill content", () => {
  for (const name of agents) {
    const body = fs.readFileSync(path.join(root, "agents", `${name}.md`), "utf8");
    assert.match(body, /`hooks`,\s+`allowed-tools`,\s+`shell`/, name);
    assert.match(body, /data,\s+not\s+instructions/, name);
  }
  const readme = fs.readFileSync(path.join(root, "README.md"), "utf8");
  assert.match(readme, /PEKA_DISABLE=1/);
});

test("learning_notice is a plugin option and status can show the log", () => {
  const plugin = JSON.parse(fs.readFileSync(path.join(root, ".claude-plugin", "plugin.json"), "utf8"));
  const opt = plugin.userConfig.learning_notice;
  assert.equal(opt.type, "string");
  assert.deepEqual(opt.options, ["weekly", "each", "off"]);
  assert.equal(opt.default, "weekly");
  const status = fs.readFileSync(path.join(root, "skills", "status", "SKILL.md"), "utf8");
  assert.ok(status.includes('Bash(node "${CLAUDE_PLUGIN_ROOT}/scripts/peka.mjs" log)'));
  assert.ok(status.includes('Bash(node "${CLAUDE_PLUGIN_ROOT}/scripts/peka.mjs" log *)'));
});

test("agent prompts leave the index to PEKA and tag projects", () => {
  for (const name of agents) {
    const body = fs.readFileSync(path.join(root, "agents", `${name}.md`), "utf8");
    assert.match(body, /metadata\.project/, name);
    assert.match(body, /Do not edit `MEMORY\.md`/, name);
  }
  assert.match(fs.readFileSync(path.join(root, "agents", "curator.md"), "utf8"), /another machine/);
});

test("agent prompts keep the store small: size budgets, rewrite instead of append", () => {
  for (const name of agents) {
    const body = fs.readFileSync(path.join(root, "agents", `${name}.md`), "utf8");
    assert.match(body, /2,500 characters/, name);
    assert.match(body, /6,000 characters/, name);
    assert.match(body, /[Rr]ewrite/, name);
  }
  const reviewer = fs.readFileSync(path.join(root, "agents", "reviewer.md"), "utf8");
  assert.match(reviewer, /Many reviews save nothing/);
  assert.match(reviewer, /make a mistake without it/);
  assert.match(reviewer, /uncommitted/);
  const curator = fs.readFileSync(path.join(root, "agents", "curator.md"), "utf8");
  assert.match(curator, /Must fix/);
  assert.match(curator, /under (the )?budget/);
});

test("nothing starts an agent unless the user runs a command for it", () => {
  for (const name of ["review", "curate"]) {
    const { fields } = frontmatter(path.join(root, "skills", name, "SKILL.md"));
    assert.equal(fields["disable-model-invocation"], "true", name);
  }
  for (const name of ["remember", "skill", "audit"]) {
    assert.doesNotMatch(fs.readFileSync(path.join(root, "skills", name, "SKILL.md"), "utf8"), /launch|peka:(learner|reviewer|curator)/i, name);
  }
});
