#!/usr/bin/env node
// Entry point for every PEKA hook. It must never break a session: any failure is logged
// to state/peka.log and the process still exits 0 with no output.
//
// Hot events (PreToolUse, PostToolUse, PermissionRequest, UserPromptExpansion) take lazy
// fast paths so the common non-PEKA tool call never loads the full module graph.
import fs from "node:fs";
import path from "node:path";
import { claudeHome, devinHome, dirs, isDevinRuntime, pekaHome } from "./lib/paths.mjs";

const event = process.argv[2] ?? "";
const env = process.env;
const WRITE_TOOLS = new Set(["Write", "Edit", "write", "edit"]);
const HEADLESS = new Set(["sdk-cli", "claude-code-github-action", "mcp"]);
let d = null;

function logError(dir, message) {
  try {
    fs.mkdirSync(path.dirname(dir.log), { recursive: true });
    fs.appendFileSync(dir.log, `${new Date().toISOString()} ${message}\n`);
  } catch {
    // Logging must never break a hook.
  }
}

function hasPekaSkill(dir, name) {
  if (typeof name !== "string" || !name || /[\\/]/.test(name) || name.includes("..")) return false;
  const skillDir = path.join(dir.skills, name);
  return Boolean(fs.lstatSync(skillDir, { throwIfNoEntry: false })?.isDirectory()) && fs.existsSync(path.join(skillDir, "SKILL.md"));
}

async function dispatch(ev, input, dir) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  if (/^(1|true|yes)$/i.test(env.PEKA_DISABLE ?? "")) return null;

  const setUp = fs.existsSync(path.join(dir.state, "setup.json"));
  if (!setUp) {
    if (ev !== "SessionStart") return null;
    const { contextFrom, handle } = await import("./lib/handlers.mjs");
    return handle(ev, input, contextFrom(env));
  }

  const devin = isDevinRuntime(env);

  // Events that are no-ops in Claude runtime exit without loading anything else.
  if (!devin && (ev === "PermissionRequest" || ev === "PostCompact" || ev === "PostCompaction")) return null;

  // Fast path: PreToolUse in Claude runtime only needs guard.mjs.
  if (ev === "PreToolUse" && !devin) {
    const { classify } = await import("./lib/guard.mjs");
    const r = classify(input.tool_name, input.tool_input, dir, path.join(claudeHome(env), "skills"), input.agent_type);
    if (!r.decision) return null;
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: r.decision,
        permissionDecisionReason: r.reason ?? "PEKA manages this file.",
      },
    };
  }

  // Fast path: PreToolUse in Devin runtime for normal tools (non-run_subagent).
  if (ev === "PreToolUse" && devin && input.tool_name !== "run_subagent") {
    const [{ loadSession }, { classify }] = await Promise.all([import("./lib/state.mjs"), import("./lib/guard.mjs")]);
    const s = typeof input.session_id === "string" ? loadSession(dir, input.session_id) : null;
    const active =
      Boolean(s?.activeAgent) && (!input?.prompt_id || !s.activeAgent.promptId || s.activeAgent.promptId === input.prompt_id);
    const agentType = input.agent_type || (active ? s.activeAgent.agentType : undefined);
    const r = classify(input.tool_name, input.tool_input, dir, path.join(devinHome(env), "skills"), agentType);
    return r.decision === "deny" ? { decision: "block", reason: r.reason ?? "PEKA manages this file." } : null;
  }

  // Fast path: UserPromptExpansion only loads state if command_name is an actual PEKA skill.
  if (ev === "UserPromptExpansion") {
    if (input.agent_id || !hasPekaSkill(dir, input.command_name)) return null;
    const { contextFrom, handle } = await import("./lib/handlers.mjs");
    return handle(ev, input, contextFrom(env));
  }

  // Fast path: UserPromptSubmit when session project is already cached (normal turn after SessionStart).
  if (ev === "UserPromptSubmit") {
    if (input.agent_id) return null;
    const isDevinSlash = devin && typeof input.prompt === "string" && /^\/[A-Za-z0-9._-]+(?:\s|$)/.test(input.prompt.trim());
    if (!isDevinSlash) {
      const { loadSession, markActive, recordLastSession, saveSession } = await import("./lib/state.mjs");
      const s = loadSession(dir, input.session_id);
      if (s.project !== undefined) {
        if (s.activeAgent && s.activeAgent.promptId !== (input.prompt_id ?? null)) delete s.activeAgent;
        s.turnsSinceMemory += 1;
        saveSession(dir, input.session_id, s);
        markActive(dir, s.project, new Date());
        const cwd = devin ? input?.cwd || env.DEVIN_PROJECT_DIR || env.CLAUDE_PROJECT_DIR || process.cwd() : input?.cwd;
        recordLastSession(dir, cwd, input.session_id);
        return null;
      }
    }
  }

  // Fast path: Stop early exits without loading handlers when subagent, headless, or stop_hook_active.
  if (ev === "Stop") {
    if (input.agent_id || input.stop_hook_active || HEADLESS.has(env.CLAUDE_CODE_ENTRYPOINT)) return null;
    const tasks = Array.isArray(input.background_tasks) ? input.background_tasks : [];
    if (tasks.some((t) => t?.type === "subagent" && typeof t.agent_type === "string" && t.agent_type.startsWith("peka:"))) {
      return null;
    }
  }

  // Fast path: PostToolUse for the 99.9% of tool calls that do not write to PEKA memory/skills or run_subagent.
  if (ev === "PostToolUse") {
    if (input.agent_id) return null;
    const tool = input.tool_name;
    if (!devin || tool !== "run_subagent") {
      const { loadSession, saveSession } = await import("./lib/state.mjs");
      const s = loadSession(dir, input.session_id);
      const activeDevin =
        devin &&
        Boolean(s?.activeAgent) &&
        (!input?.prompt_id || !s.activeAgent.promptId || s.activeAgent.promptId === input.prompt_id);

      // Only write tools can produce kind === "memory" or kind === "skill".
      if (WRITE_TOOLS.has(tool)) {
        const { classify } = await import("./lib/guard.mjs");
        const skillsDir = path.join(devin ? devinHome(env) : claudeHome(env), "skills");
        const { kind } = classify(
          tool,
          input.tool_input,
          dir,
          skillsDir,
          activeDevin ? s.activeAgent.agentType : undefined,
        );
        if (kind === "memory" || kind === "skill") {
          const { contextFrom, handle } = await import("./lib/handlers.mjs");
          return handle(ev, input, contextFrom(env));
        }
      }
      if (activeDevin) return null;

      // Delegate the rare Skill / SKILL.md Read / Write / shell cases to full handler so logic stays in one place.
      const rawPath = input.tool_input?.file_path;
      const isSkillEvent =
        tool === "Skill" ||
        tool === "skill" ||
        ((tool === "Bash" || tool === "exec") && String(input.tool_input?.command ?? "").includes("skills/")) ||
        ((tool === "Read" || tool === "read" || tool === "Write" || tool === "write") &&
          typeof rawPath === "string" &&
          path.basename(rawPath) === "SKILL.md");
      if (isSkillEvent) {
        const { contextFrom, handle } = await import("./lib/handlers.mjs");
        return handle(ev, input, contextFrom(env));
      }

      s.toolsSinceSkill += 1;
      saveSession(dir, input.session_id, s);
      return null;
    }
  }

  const { contextFrom, handle } = await import("./lib/handlers.mjs");
  return handle(ev, input, contextFrom(env));
}

try {
  d = dirs(pekaHome(env));
  let input = null;
  try {
    input = JSON.parse(fs.readFileSync(0, "utf8"));
  } catch {
    // Empty or malformed input: nothing to do.
  }
  const out = await dispatch(event, input, d);
  if (out) process.stdout.write(JSON.stringify(out));
} catch (err) {
  if (d) logError(d, `${event}: ${err?.stack ?? err}`);
}
process.exit(0);
