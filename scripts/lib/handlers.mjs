import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  claudeHome,
  devinHome,
  dirs,
  ensureDirs,
  expandHome,
  isDevinRuntime,
  pekaHome,
  pluginRoot,
} from "./paths.mjs";
import { loadConfig, loadFileConfig } from "./config.mjs";
import {
  isSetUp,
  loadCurator,
  loadNotice,
  loadSession,
  loadUsage,
  log,
  markActive,
  readJson,
  recordLastSession,
  saveCurator,
  saveNotice,
  saveSession,
  saveUsage,
  writeJsonAtomic,
} from "./state.mjs";
import { classify, isInside, resolveReal } from "./guard.mjs";
import {
  applyLifecycle,
  archiveSkill,
  budgetProblems,
  listSkills,
  partitionSkills,
  recordUse,
  syncLinks,
  syncProjectLinks,
} from "./skills.mjs";
import { sessionBrief } from "./prompts.mjs";
import { autoCommit, ensureRepo } from "./git.mjs";
import { archiveMemory, buildIndex } from "./memory-index.mjs";
import { projectOf, repoOf } from "./project.mjs";
import { changesSince, commitExists, describe, headCommit, mergeItems, summarize } from "./changes.mjs";

const DAY = 86400000;
const HOUR = 3600000;
const SHELL_TOOLS = new Set(["Bash", "exec"]);
const PEKA_AGENT = /^peka:(reviewer|curator)$/;
// Entry points with no one at the keyboard: `claude -p`, the GitHub action, `claude mcp serve`.
// A reminder there would be spent on nobody.
const HEADLESS = new Set(["sdk-cli", "claude-code-github-action", "mcp"]);

export function contextFrom(env = process.env, now = new Date()) {
  const d = dirs(pekaHome(env));
  const root = pluginRoot(env);
  return {
    env,
    now,
    d,
    cfg: loadConfig(env, loadFileConfig(d)),
    runtime: isDevinRuntime(env) ? "devin" : "claude",
    claudeSkillsDir: path.join(claudeHome(env), "skills"),
    devinSkillsDir: path.join(devinHome(env), "skills"),
    cliPath: root ? path.join(root, "scripts", "peka.mjs") : null,
    userHome: env.HOME?.trim() || os.homedir(),
  };
}

function skillsDirFor(ctx) {
  return ctx.runtime === "devin" ? ctx.devinSkillsDir : ctx.claudeSkillsDir;
}

function inputCwd(input, ctx) {
  if (ctx.runtime === "devin") {
    return input?.cwd || ctx.env?.DEVIN_PROJECT_DIR || ctx.env?.CLAUDE_PROJECT_DIR || process.cwd();
  }
  return input?.cwd;
}

function isActiveDevinSubagent(ctx, input, s) {
  return (
    ctx.runtime === "devin" &&
    Boolean(s?.activeAgent) &&
    (!input?.prompt_id || !s.activeAgent.promptId || s.activeAgent.promptId === input.prompt_id)
  );
}

function since(now, iso) {
  return iso ? now.getTime() - Date.parse(iso) : Infinity;
}

function context(event, text) {
  return { hookSpecificOutput: { hookEventName: event, additionalContext: text } };
}

// Global skills go into the runtime's skills dir; project skills go into the repository's own
// skills dir so other projects never list them.
function sync(ctx, repo = null) {
  let changed = false;
  const apply = (dir, r) => {
    if (r.conflicts.length) log(ctx.d, `skill name conflicts in ${dir}: ${r.conflicts.join(", ")}`);
    changed ||= r.created.length > 0 || r.removed.length > 0;
  };
  const partitioned = partitionSkills(ctx.d);
  if (ctx.runtime === "devin") {
    apply(ctx.devinSkillsDir, syncLinks(ctx.d, ctx.devinSkillsDir, partitioned.global));
    if (repo) {
      apply(
        path.join(repo.root, ".devin", "skills"),
        syncProjectLinks(ctx.d, repo, { dirName: ".devin", skills: partitioned.forProject(repo.project) }),
      );
    }
    return changed;
  }
  apply(ctx.claudeSkillsDir, syncLinks(ctx.d, ctx.claudeSkillsDir, partitioned.global));
  if (repo) {
    apply(
      path.join(repo.root, ".claude", "skills"),
      syncProjectLinks(ctx.d, repo, { skills: partitioned.forProject(repo.project) }),
    );
  }
  return changed;
}

function sessionRepo(ctx, input) {
  return repoOf(inputCwd(input, ctx), { home: ctx.userHome });
}

function commitErrorFile(ctx) {
  return path.join(ctx.d.state, "commit-error.json");
}

// A failed commit loses nothing in the store, but its history stops there. Keep the reason
// until a commit works again, so the next session start can say so.
function commit(ctx, message) {
  if (!ctx.cfg.autoCommit) return;
  let failed = null;
  autoCommit(ctx.d.home, message, (reason) => {
    failed = reason;
  });
  if (failed) {
    log(ctx.d, `commit failed: ${failed}`);
    writeJsonAtomic(commitErrorFile(ctx), { at: ctx.now.toISOString(), reason: failed });
  } else {
    fs.rmSync(commitErrorFile(ctx), { force: true });
  }
}

// Another session holding git's lock also fails a commit, so try once more before speaking up.
function historyWarning(ctx) {
  if (!ctx.cfg.autoCommit || !fs.existsSync(commitErrorFile(ctx))) return null;
  commit(ctx, "peka: save pending changes");
  const { reason } = readJson(commitErrorFile(ctx), {});
  if (!reason) return null;
  return `PEKA: the change history of ${ctx.d.home} is not being saved (git: ${reason}). Memories and skills are still saved. Ask your agent to repair that git repository, after making a copy of its .git folder.`;
}

// The session's project, worked out once from its directory and kept in the session state.
function sessionProject(ctx, input, s) {
  if (s.project !== undefined) return s.project;
  s.project = projectOf(inputCwd(input, ctx), { home: ctx.userHome });
  return s.project;
}

// Once a week, one line on what PEKA saved since the last notice. The first call only seeds.
function weeklyNotice(ctx) {
  if (ctx.cfg.learningNotice !== "weekly") return null;
  const n = loadNotice(ctx.d);
  if (n.lastNoticeAt && since(ctx.now, n.lastNoticeAt) < 7 * DAY) return null;
  const head = headCommit(ctx.d.home);
  const reseed = () => saveNotice(ctx.d, { ...n, lastNoticeAt: ctx.now.toISOString(), lastNoticeCommit: head });
  if (!n.lastNoticeAt) return reseed(), null;
  if (n.lastNoticeCommit && !commitExists(ctx.d.home, n.lastNoticeCommit)) return reseed(), null;
  const commits = n.lastNoticeCommit
    ? changesSince(ctx.d.home, n.lastNoticeCommit)
    : changesSince(ctx.d.home, null, { since: new Date(n.lastNoticeAt) });
  reseed();
  const text = summarize(mergeItems(commits));
  return text ? `PEKA this week: ${text}. Details: /peka:status log` : null;
}

// Nothing tidies the store on its own, so say when it costs more context than it should: at
// most once a week, and never as an agent run.
function budgetNotice(ctx) {
  if (ctx.cfg.learningNotice === "off" || HEADLESS.has(ctx.env?.CLAUDE_CODE_ENTRYPOINT)) return null;
  const n = loadNotice(ctx.d);
  if (since(ctx.now, n.lastBudgetAt) < 7 * DAY) return null;
  const problems = budgetProblems(ctx.d);
  if (!problems.length) return null;
  saveNotice(ctx.d, { ...n, lastBudgetAt: ctx.now.toISOString() });
  return `PEKA: the store is over budget: ${problems.join("; ")}. Run /peka:curate to tidy it.`;
}

function sessionStart(input, ctx) {
  ensureDirs(ctx.d);
  ensureRepo(ctx.d.home);
  // Plugin options only reach hooks; the CLI reads them from here.
  writeJsonAtomic(path.join(ctx.d.state, "config.json"), ctx.cfg);
  const cwd = inputCwd(input, ctx);
  const repo = sessionRepo(ctx, input);
  const project = repo?.project ?? null;
  if (typeof input.session_id === "string") {
    const s = loadSession(ctx.d, input.session_id);
    s.project = project;
    saveSession(ctx.d, input.session_id, s);
    recordLastSession(ctx.d, cwd, input.session_id);
  }
  markActive(ctx.d, project, ctx.now);
  const curator = loadCurator(ctx.d);
  if (since(ctx.now, curator.lastLifecycleAt) >= DAY) {
    const usage = loadUsage(ctx.d);
    const r = applyLifecycle(ctx.d, usage, ctx.now, ctx.cfg);
    saveUsage(ctx.d, usage);
    curator.lastLifecycleAt = ctx.now.toISOString();
    saveCurator(ctx.d, curator);
    if (r.archived.length) {
      log(ctx.d, `archived unused skills: ${r.archived.join(", ")}`);
      commit(ctx, `peka: archive unused skills (${r.archived.join(", ")})`);
    }
  }
  const { memories, indexText } = buildIndex(ctx.d);
  if (ctx.runtime === "devin") {
    const brief = sessionBrief(ctx.d, project, {
      runtime: "devin",
      includeMemory: true,
      cliPath: ctx.cliPath,
      memories,
      indexText,
      autoSave: ctx.cfg.autoSave,
    });
    sync(ctx, repo);
    return context("SessionStart", [brief, historyWarning(ctx), weeklyNotice(ctx)].filter(Boolean).join("\n\n"));
  }
  const out = { hookEventName: "SessionStart", additionalContext: sessionBrief(ctx.d, project, { memories, autoSave: ctx.cfg.autoSave }) };
  if (sync(ctx, repo)) out.reloadSkills = true;
  // One PEKA line at a time: a reminder that is due waits for the next session start.
  const notice = [historyWarning(ctx), weeklyNotice(ctx) ?? budgetNotice(ctx)].filter(Boolean).join("\n");
  return notice ? { systemMessage: notice, hookSpecificOutput: out } : { hookSpecificOutput: out };
}

function postCompaction(input, ctx, event = "PostCompact") {
  if (ctx.runtime !== "devin") return null;
  const project =
    typeof input.session_id === "string"
      ? sessionProject(ctx, input, loadSession(ctx.d, input.session_id))
      : projectOf(inputCwd(input, ctx), { home: ctx.userHome });
  const { memories, indexText } = buildIndex(ctx.d);
  return context(
    event,
    sessionBrief(ctx.d, project, { runtime: "devin", includeMemory: true, cliPath: ctx.cliPath, memories, indexText, autoSave: ctx.cfg.autoSave }),
  );
}

function userPromptSubmit(input, ctx) {
  const s = loadSession(ctx.d, input.session_id);
  if (s.activeAgent && s.activeAgent.promptId !== (input.prompt_id ?? null)) {
    delete s.activeAgent;
  }
  const project = sessionProject(ctx, input, s);
  saveSession(ctx.d, input.session_id, s);
  markActive(ctx.d, project, ctx.now);
  recordLastSession(ctx.d, inputCwd(input, ctx), input.session_id);
  if (ctx.runtime === "devin" && typeof input.prompt === "string") {
    const m = input.prompt.trim().match(/^\/([A-Za-z0-9._-]+)(?:\s|$)/);
    if (m) recordSkillUse(ctx, m[1]);
  }
  return null;
}

function preToolUse(input, ctx) {
  if (ctx.runtime === "devin") {
    if (input.tool_name === "run_subagent") {
      const profile = input.tool_input?.profile;
      const match = typeof profile === "string" && profile.match(PEKA_AGENT);
      if (match && !input.tool_input?.is_background && typeof input.session_id === "string") {
        const s = loadSession(ctx.d, input.session_id);
        s.activeAgent = { role: match[1], agentType: profile, promptId: input.prompt_id ?? null };
        saveSession(ctx.d, input.session_id, s);
      }
      return null;
    }
    const s = typeof input.session_id === "string" ? loadSession(ctx.d, input.session_id) : null;
    const agentType = input.agent_type || (isActiveDevinSubagent(ctx, input, s) ? s.activeAgent.agentType : undefined);
    const r = classify(input.tool_name, input.tool_input, ctx.d, ctx.devinSkillsDir, agentType);
    return r.decision === "deny" ? { decision: "block", reason: r.reason ?? "PEKA manages this file." } : null;
  }
  const r = classify(input.tool_name, input.tool_input, ctx.d, ctx.claudeSkillsDir, input.agent_type);
  if (!r.decision) return null;
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: r.decision,
      permissionDecisionReason: r.reason ?? "PEKA manages this file.",
    },
  };
}

const SAFE_PEKA_CLI_SUBCOMMANDS = new Set([
  "status",
  "show",
  "log",
  "pin",
  "unpin",
  "search",
  "where",
  "legacy",
  "audit",
  "learn",
  "review",
  "curate",
]);

function isSafePekaCli(toolInput, cliPath) {
  const cmd = toolInput?.command;
  if (!cliPath || typeof cmd !== "string" || /[;&|`$<>()\n\r]/.test(cmd)) return false;
  const m = cmd.match(/^\s*node\s+(?:"([^"]+)"|'([^']+)'|(\S+))\s+([a-z]+)(?:\s|$)/);
  if (!m) return false;
  const script = m[1] || m[2] || m[3];
  const sub = m[4];
  if (!SAFE_PEKA_CLI_SUBCOMMANDS.has(sub)) return false;
  try {
    return fs.realpathSync(path.resolve(script)) === fs.realpathSync(path.resolve(cliPath));
  } catch {
    return path.resolve(script) === path.resolve(cliPath);
  }
}

function permissionRequest(input, ctx) {
  if (ctx.runtime !== "devin") return null;
  if (input.tool_name === "exec") {
    return isSafePekaCli(input.tool_input, ctx.cliPath) ? { decision: "approve" } : null;
  }
  const s = typeof input.session_id === "string" ? loadSession(ctx.d, input.session_id) : null;
  const agentType = input.agent_type || (isActiveDevinSubagent(ctx, input, s) ? s.activeAgent.agentType : undefined);
  const r = classify(input.tool_name, input.tool_input, ctx.d, ctx.devinSkillsDir, agentType);
  if (r.decision === "allow") return { decision: "approve" };
  if (r.decision === "deny") return { decision: "block", reason: r.reason ?? "PEKA manages this file." };
  return null;
}

function skillNameFromRead(input, ctx) {
  const raw = input.tool_input?.file_path;
  if (typeof raw !== "string" || path.basename(raw) !== "SKILL.md") return null;
  const real = resolveReal(raw);
  const skills = resolveReal(ctx.d.skills);
  if (!isInside(real, skills)) return null;
  const parts = path.relative(skills, real).split(path.sep);
  return parts.length === 2 ? parts[0] : null;
}

function hasPekaSkill(d, name) {
  if (!plainName(name)) return false;
  const dir = path.join(d.skills, name);
  return (
    Boolean(fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) &&
    fs.existsSync(path.join(dir, "SKILL.md"))
  );
}

function recordSkillUse(ctx, name) {
  if (!hasPekaSkill(ctx.d, name)) return;
  const usage = loadUsage(ctx.d);
  recordUse(usage, name, ctx.now.toISOString());
  saveUsage(ctx.d, usage);
}

const MAX_SHELL_SKILLS = 3;

// Skills are often opened with `cat` or run from their scripts folder instead of through the
// Skill tool. A command naming many skills is upkeep of the store, and one skill's script can
// run dozens of times in a session, so that counts once an hour.
function recordShellSkillUse(ctx, command) {
  if (typeof command !== "string") return;
  const named = new Set([...command.matchAll(/(?<!archive\/)\bskills\/([\w.-]+)\//g)].map((m) => m[1]));
  const names = [...named].filter((name) => hasPekaSkill(ctx.d, name));
  if (!names.length || names.length > MAX_SHELL_SKILLS) return;
  const usage = loadUsage(ctx.d);
  const due = names.filter((name) => since(ctx.now, usage.skills[name]?.lastUsed) >= HOUR);
  if (!due.length) return;
  for (const name of due) recordUse(usage, name, ctx.now.toISOString());
  saveUsage(ctx.d, usage);
}

function userPromptExpansion(input, ctx) {
  recordSkillUse(ctx, input.command_name);
  return null;
}

// A SKILL.md written into a real directory under the runtime's skills dir bypassed PEKA's store.
function unmanagedSkillWrite(input, ctx) {
  const raw = input.tool_input?.file_path;
  if ((input.tool_name !== "Write" && input.tool_name !== "write") || typeof raw !== "string" || path.basename(raw) !== "SKILL.md") {
    return null;
  }
  const skillsDir = skillsDirFor(ctx);
  const file = path.resolve(expandHome(raw));
  const parts = path.relative(skillsDir, file).split(path.sep);
  if (parts.length !== 2 || parts[0].startsWith("..")) return null;
  const st = fs.lstatSync(path.join(skillsDir, parts[0]), { throwIfNoEntry: false });
  if (!st || st.isSymbolicLink() || !st.isDirectory()) return null;
  return {
    hookSpecificOutput: {
      hookEventName: "PostToolUse",
      additionalContext: `PEKA: this skill was saved outside PEKA, in ${path.dirname(file)}, so it is not versioned, curated, or listed by /peka:status. If it is something learned in this session, tell the user they can move it into PEKA with /peka:audit adopt ${parts[0]}. If the user made it on purpose as their own skill, leave it.`,
    },
  };
}

function savedName(ctx, input, kind) {
  const file = resolveReal(input.tool_input.file_path);
  const name = kind === "skill" ? path.relative(resolveReal(ctx.d.skills), file).split(path.sep)[0] : path.basename(file, ".md");
  return `${kind} ${name}`;
}

function postToolUse(input, ctx) {
  if (ctx.runtime === "devin" && input.tool_name === "run_subagent") {
    const profile = input.tool_input?.profile;
    const match = typeof profile === "string" && profile.match(PEKA_AGENT);
    if (match) {
      if (typeof input.session_id === "string") {
        const s = loadSession(ctx.d, input.session_id);
        if (s.activeAgent) {
          delete s.activeAgent;
          saveSession(ctx.d, input.session_id, s);
        }
      }
      const { noticeText, warningText } = finishPekaAgent(match[1], input, ctx);
      const combined = [noticeText, warningText].filter(Boolean).join("\n");
      return combined ? context("PostToolUse", combined) : null;
    }
  }

  const s = loadSession(ctx.d, input.session_id);
  if (isActiveDevinSubagent(ctx, input, s)) {
    const { kind } = classify(input.tool_name, input.tool_input, ctx.d, ctx.devinSkillsDir, s.activeAgent.agentType);
    if (kind === "memory") buildIndex(ctx.d);
    if (kind === "skill") sync(ctx, sessionRepo(ctx, input));
    return null;
  }

  const { kind } = classify(input.tool_name, input.tool_input, ctx.d, skillsDirFor(ctx));
  // Saved by the main agent itself, so there is no later moment to index, link and commit it.
  if (kind === "memory") buildIndex(ctx.d);
  if (kind === "skill") sync(ctx, sessionRepo(ctx, input));
  if (kind === "memory" || kind === "skill") commit(ctx, `peka: save ${savedName(ctx, input, kind)}`);

  let used = null;
  if (input.tool_name === "Skill" || input.tool_name === "skill") used = input.tool_input?.skill;
  else if (input.tool_name === "Read" || input.tool_name === "read") used = skillNameFromRead(input, ctx);
  recordSkillUse(ctx, used);
  if (SHELL_TOOLS.has(input.tool_name)) recordShellSkillUse(ctx, input.tool_input?.command);
  return unmanagedSkillWrite(input, ctx);
}

function plainName(name) {
  return typeof name === "string" && name !== "" && !/[\\/]/.test(name) && !name.includes("..");
}

// What the curator asked to retire.
function applyActions(ctx) {
  const file = path.join(ctx.d.state, "curator-actions.json");
  if (!fs.existsSync(file)) return;
  const actions = readJson(file, {});
  fs.rmSync(file, { force: true });

  const usage = loadUsage(ctx.d);
  const live = new Set(listSkills(ctx.d));
  const archived = [];
  const kept = [];
  for (const name of Array.isArray(actions.archiveSkills) ? actions.archiveSkills : []) {
    if (!plainName(name) || !live.has(name)) continue;
    if (usage.skills[name]?.pinned) {
      kept.push(name);
      continue;
    }
    archiveSkill(ctx.d, name, ctx.now, usage);
    archived.push(name);
  }
  saveUsage(ctx.d, usage);

  const retired = [];
  for (const name of Array.isArray(actions.deleteMemories) ? actions.deleteMemories : []) {
    if (plainName(name) && archiveMemory(ctx.d, name, ctx.now)) retired.push(name);
  }
  log(
    ctx.d,
    `curator actions: archived skills [${archived.join(", ")}], kept pinned [${kept.join(", ")}], archived memories [${retired.join(", ")}]`,
  );
}

function pruneDigests(ctx) {
  let names = [];
  try {
    names = fs.readdirSync(ctx.d.digests);
  } catch {
    return;
  }
  for (const name of names) {
    const file = path.join(ctx.d.digests, name);
    const st = fs.lstatSync(file, { throwIfNoEntry: false });
    if (st?.isFile() && ctx.now.getTime() - st.mtimeMs > 7 * DAY) fs.rmSync(file);
  }
}

function finishPekaAgent(role, input, ctx) {
  if (role === "curator") {
    applyActions(ctx);
    const c = loadCurator(ctx.d);
    c.lastRunAt = ctx.now.toISOString();
    saveCurator(ctx.d, c);
  }
  sync(ctx, sessionRepo(ctx, input));
  pruneDigests(ctx);
  buildIndex(ctx.d);
  const before = headCommit(ctx.d.home);
  commit(ctx, `peka: ${role} update`);
  const noticeText = eachNoticeText(ctx, before);
  const left = role === "curator" ? budgetProblems(ctx.d) : [];
  const warningText = left.length ? `PEKA: still over budget: ${left.join("; ")}. Run /peka:curate to continue.` : null;
  return { noticeText, warningText };
}

function subagentStop(input, ctx) {
  const match = typeof input.agent_type === "string" && input.agent_type.match(PEKA_AGENT);
  if (!match) return null;
  const { noticeText, warningText } = finishPekaAgent(match[1], input, ctx);
  if (!noticeText && !warningText) return null;
  return { systemMessage: [noticeText, warningText].filter(Boolean).join("\n") };
}

// learning_notice "each": name what the commit just made changed.
function eachNoticeText(ctx, before) {
  if (ctx.cfg.learningNotice !== "each" || !before) return null;
  const commits = changesSince(ctx.d.home, before);
  const items = mergeItems(commits);
  return items.length ? `PEKA: ${describe(items)}.` : null;
}

export function handle(event, input, ctx) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  if (/^(1|true|yes)$/i.test(ctx.env?.PEKA_DISABLE ?? "")) return null;
  if (!isSetUp(ctx.d)) {
    if (event !== "SessionStart") return null;
    const msg = "PEKA is installed but not set up yet. Run /peka:setup to turn on global memory and learning.";
    if (ctx.runtime === "devin") {
      return context("SessionStart", msg + (ctx.cliPath ? `\nPEKA CLI: node "${ctx.cliPath}"` : ""));
    }
    return { systemMessage: msg };
  }
  const mainAgent = !input.agent_id;
  switch (event) {
    case "SessionStart":
      return sessionStart(input, ctx);
    case "PostCompact":
    case "PostCompaction":
      return postCompaction(input, ctx, event);
    case "UserPromptSubmit":
      return mainAgent ? userPromptSubmit(input, ctx) : null;
    case "UserPromptExpansion":
      return mainAgent ? userPromptExpansion(input, ctx) : null;
    case "PreToolUse":
      return preToolUse(input, ctx);
    case "PermissionRequest":
      return permissionRequest(input, ctx);
    case "PostToolUse":
      return mainAgent ? postToolUse(input, ctx) : null;
    case "SubagentStop":
      return subagentStop(input, ctx);
    default:
      return null;
  }
}
