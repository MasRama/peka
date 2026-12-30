#!/usr/bin/env node
// PEKA command line. Plugin skills call this; it prints plain text for Claude to relay.
import fs from "node:fs";
import path from "node:path";
import { claudeHome, devinHome, devinSessionsDb, dirs, ensureDirs, isDevinRuntime, pekaHome } from "./lib/paths.mjs";
import { isSetUp, readJson } from "./lib/state.mjs";

const env = process.env;
const now = new Date();
const d = dirs(pekaHome(env));
const claude = claudeHome(env);
const devin = devinHome(env);
const devinDb = devinSessionsDb(env);
const runtime = isDevinRuntime(env) ? "devin" : "claude";
const settingsFile = path.join(claude, "settings.json");

async function getConfig() {
  const { loadConfig, loadFileConfig } = await import("./lib/config.mjs");
  return { ...loadConfig(env, loadFileConfig(d)), ...readJson(path.join(d.state, "config.json"), {}) };
}

function skillsDir(rt = runtime) {
  return path.join(rt === "devin" ? devin : claude, "skills");
}

class UsageError extends Error {}

function out(...lines) {
  process.stdout.write(`${lines.join("\n")}\n`);
}

function memoryDirSetting() {
  return env.PEKA_HOME?.trim() ? d.memory : "~/.peka/memory";
}

function option(args, name) {
  const i = args.indexOf(name);
  if (i === -1) return undefined;
  const value = args[i + 1];
  if (value === undefined || value.startsWith("--")) throw new UsageError(`${name} needs a value`);
  args.splice(i, 2);
  return value;
}

function requireSetup() {
  if (!isSetUp(d)) throw new Error("PEKA is not set up yet. Run /peka:setup first.");
}

function plainName(name) {
  return typeof name === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) && !name.includes("..");
}

function legacyMemories() {
  const projects = path.join(claude, "projects");
  const groups = [];
  let entries = [];
  try {
    entries = fs.readdirSync(projects, { withFileTypes: true });
  } catch {
    return groups;
  }
  for (const e of entries.filter((x) => x.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
    const dir = path.join(projects, e.name, "memory");
    let files = [];
    try {
      files = fs.readdirSync(dir).filter((f) => f.endsWith(".md")).sort();
    } catch {
      continue;
    }
    if (files.length) groups.push({ project: e.name, dir, files });
  }
  return groups;
}

async function setup(args) {
  const rt = option(args, "--runtime") ?? runtime;
  if (rt !== "devin" && rt !== "claude") throw new UsageError("--runtime must be devin or claude");
  const memoryDir = memoryDirSetting();
  if (rt === "devin") {
    const linkDir = skillsDir("devin");
    const configFile = path.join(d.home, "config.json");
    if (args.includes("--apply")) {
      const [{ ensureRepo }, { globalSkills, syncLinks }, { writeJsonAtomic }] = await Promise.all([
        import("./lib/git.mjs"),
        import("./lib/skills.mjs"),
        import("./lib/state.mjs"),
      ]);
      ensureDirs(d);
      ensureRepo(d.home);
      writeJsonAtomic(path.join(d.state, "setup.json"), { version: "0.3.1", at: now.toISOString(), memoryDir, runtime: "devin" });
      if (!fs.existsSync(configFile)) {
        writeJsonAtomic(configFile, {
          memory_interval: 10,
          skill_interval: 60,
          curator_interval_days: 7,
          reviewer_model: "sonnet",
          curator_model: "opus",
          auto_save: true,
          auto_commit: true,
          learning_notice: "weekly",
        });
      }
      syncLinks(d, linkDir, globalSkills(d));
      out(
        `PEKA is set up. Home: ${d.home}`,
        `Runtime: devin`,
        `Skills link dir: ${linkDir}`,
        `Config file: ${configFile}`,
        "Start a new session so the global memory and skills take effect.",
      );
      return;
    }
    out(
      isSetUp(d) ? `PEKA is already set up. Home: ${d.home}` : `PEKA is not set up yet. Home will be: ${d.home}`,
      `Runtime: devin`,
      `Skills link dir: ${linkDir}`,
      `Config file: ${configFile}`,
      "Devin loads global memory automatically via PEKA's SessionStart / PostCompaction hooks (no settings.json edits needed).",
    );
    return;
  }
  const { applySettings } = await import("./lib/settings.mjs");
  if (args.includes("--apply")) {
    const [{ ensureRepo }, { globalSkills, syncLinks }, { writeJsonAtomic }] = await Promise.all([
      import("./lib/git.mjs"),
      import("./lib/skills.mjs"),
      import("./lib/state.mjs"),
    ]);
    const r = applySettings(settingsFile, { memoryDir });
    ensureDirs(d);
    ensureRepo(d.home);
    writeJsonAtomic(path.join(d.state, "setup.json"), { version: "0.3.1", at: now.toISOString(), memoryDir });
    syncLinks(d, path.join(claude, "skills"), globalSkills(d));
    out(
      `PEKA is set up. Home: ${d.home}`,
      r.changes.length ? `Changed ${settingsFile}:` : `${settingsFile} already had the right values.`,
      ...r.changes.map((c) => `  - ${c}`),
      r.backup ? `Backup of the previous file: ${r.backup}` : "No backup needed.",
      "Start a new session (or /clear) so the new memory location takes effect.",
    );
    return;
  }
  const plan = applySettings(settingsFile, { memoryDir }, { dryRun: true });
  const legacyCount = legacyMemories().reduce((n, g) => n + g.files.length, 0);
  out(
    isSetUp(d) ? `PEKA is already set up. Home: ${d.home}` : `PEKA is not set up yet. Home will be: ${d.home}`,
    `Settings file: ${settingsFile}`,
    plan.changes.length ? "Planned changes:" : "Settings already match; nothing to change.",
    ...plan.changes.map((c) => `  - ${c}`),
    `Old per-project memory files found: ${legacyCount}`,
  );
}

function legacy() {
  const groups = legacyMemories();
  if (!groups.length) return out("No old per-project memories found.");
  const total = groups.reduce((n, g) => n + g.files.length, 0);
  out(`${total} files in ${groups.length} projects:`);
  for (const g of groups) out(``, `${g.project}  (${g.dir})`, ...g.files.map((f) => `  - ${f}`));
}

function where() {
  requireSetup();
  out(`Memory dir: ${d.memory}`, `Memory index: ${path.join(d.memory, "MEMORY.md")}`, `Skills dir: ${d.skills}`);
}

function frontmatterOf(file, readFrontmatter) {
  try {
    return readFrontmatter(fs.readFileSync(file, "utf8"));
  } catch {
    return {};
  }
}

function unmanagedSkills(readFrontmatter) {
  const targetSkills = skillsDir();
  let entries = [];
  try {
    entries = fs.readdirSync(targetSkills, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((e) => e.isDirectory() && fs.existsSync(path.join(targetSkills, e.name, "SKILL.md")))
    .map((e) => ({ name: e.name, ...(readFrontmatter ? frontmatterOf(path.join(targetSkills, e.name, "SKILL.md"), readFrontmatter) : {}) }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

function stripFrontmatter(raw) {
  return raw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "");
}

function shape(body) {
  return {
    numbered: (body.match(/^\s*\d+[.)]\s+\S/gm) ?? []).length,
    bullets: (body.match(/^\s*[-*]\s+\S/gm) ?? []).length,
    fence: body.includes("```"),
  };
}

// Skills under a "Global" heading, then one heading per project (a skill with several
// projects is listed under its first).
function skillGroups(skills, usage, conflicts, projects, skillAge) {
  const groups = new Map([["Global", []]]);
  for (const k of skills) {
    const key = k.tags[0] ?? "Global";
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(k);
  }
  const ordered = [...groups].filter(([, list]) => list.length).sort(([a], [b]) => (a === "Global" ? -1 : b === "Global" ? 1 : a.localeCompare(b)));
  return ordered.flatMap(([heading, list]) => [
    heading === "Global" ? "  Global (every session):" : `  ${heading} (only in that project):`,
    ...list.map((k) => {
      const u = usage.skills[k.name] ?? {};
      const age = heading !== "Global" && (u.created || u.lastUsed) ? `${Math.floor(skillAge(d, k.name, u, now, projects, k.tags))} active days since last use` : null;
      const flags = [u.state ?? "active", u.pinned ? "pinned" : null, conflicts.has(k.name) ? "name conflict" : null, age];
      return [
        `  - ${k.name} — ${k.fm.description || "(no description)"}`,
        `    ${u.uses ?? 0} uses, last ${(u.lastUsed ?? "never").slice(0, 10)}, ${flags.filter(Boolean).join(", ")}`,
      ].join("\n");
    }),
  ]);
}

async function status() {
  if (!isSetUp(d)) return out("PEKA is not set up yet. Run /peka:setup.");
  const [cfg, { loadCurator, loadProjects, loadUsage }, { listingSummary, memoryIndexChars, oversizedItems, readStoreItems, skillAge }] =
    await Promise.all([getConfig(), import("./lib/state.mjs"), import("./lib/skills.mjs")]);
  const usage = loadUsage(d);
  const curator = loadCurator(d);
  const projects = loadProjects(d);
  const items = readStoreItems(d);
  const { memories, skills } = items;
  const targetSkills = skillsDir();
  const conflictList = [];
  for (const k of skills) {
    const link = path.join(targetSkills, k.name);
    const st = fs.lstatSync(link, { throwIfNoEntry: false });
    if (st && !(st.isSymbolicLink() && path.resolve(targetSkills, fs.readlinkSync(link)) === path.join(d.skills, k.name))) {
      conflictList.push(k.name);
    }
  }
  const conflicts = new Set(conflictList);
  let globalCount = 0;
  let globalChars = 0;
  for (const k of skills) {
    if (!k.tags.length) {
      globalCount++;
      globalChars += k.listingChars;
    }
  }
  const summaryStats = { listing: { count: globalCount, chars: globalChars }, indexChars: memoryIndexChars(d) };
  out(
    `PEKA home: ${d.home}`,
    "",
    `Memories: ${memories.length} (${d.memory})`,
    ...memories.map((m) => {
      const tags = m.projects;
      return `  - ${m.file.slice(0, -3)} [${m.fm.type || "?"}]${tags.length ? ` (${tags.join(", ")})` : ""} — ${m.fm.description || "(no description)"}`;
    }),
    "",
    `Skills: ${skills.length} (${d.skills})`,
    ...listingSummary(d, summaryStats),
    ...skillGroups(skills, usage, conflicts, projects, skillAge),
    "",
    `Curator: ${cfg.curatorIntervalDays ? `every ${cfg.curatorIntervalDays} days` : "only on /peka:curate"}, last run ${curator.lastRunAt ?? "never"}`,
    `Review every ${cfg.memoryInterval} turns (memory) / ${cfg.skillInterval} tool calls (skills); reviewer ${cfg.reviewerModel}, curator ${cfg.curatorModel}, auto-commit ${cfg.autoCommit ? "on" : "off"}`,
    "Open one in full with /peka:status show <name>.",
  );
  const oversized = oversizedItems(d, items);
  if (oversized.length) {
    out(`Over the size budget (the curator rewrites these shorter): ${oversized.length}`, ...oversized.map((i) => `  - ${i}`));
  }
  if (conflictList.length) out(`Name conflicts (a skill of yours already uses the name, PEKA left it alone): ${conflictList.join(", ")}`);
  const outside = unmanagedSkills(null).length;
  if (outside) out(`Skills outside PEKA: ${outside} (see /peka:audit)`);
}

async function audit() {
  requireSetup();
  const [{ buildIndex }, { readStoreItems, untaggedCandidates }, { readFrontmatter }, { isExecutableSkill }] = await Promise.all([
    import("./lib/memory-index.mjs"),
    import("./lib/skills.mjs"),
    import("./lib/frontmatter.mjs"),
    import("./lib/guard.mjs"),
  ]);
  // The index is generated, so rebuild it rather than report drift.
  buildIndex(d);
  const sections = [];
  const add = (title, items) => items.length && sections.push([title, ...items.map((i) => `  - ${i}`)].join("\n"));
  const items = readStoreItems(d);
  const memories = items.memories.map((m) => ({
    file: m.file,
    name: m.file.slice(0, -3),
    fm: m.fm,
    body: stripFrontmatter(m.raw),
  }));
  const skills = items.skills.map((k) => ({
    name: k.name,
    fm: k.fm,
    body: stripFrontmatter(k.raw),
    raw: k.raw,
  }));

  add(
    "Memories that read like procedures (maybe better as skills):",
    memories
      .filter((m) => {
        const sh = shape(m.body);
        return sh.numbered >= 3 || (sh.fence && sh.numbered + sh.bullets >= 2);
      })
      .map((m) => `${m.name} — ${m.fm.description || "(no description)"}`),
  );
  add(
    "Skills that read like plain facts (maybe better as memories):",
    skills
      .filter((k) => {
        const sh = shape(k.body);
        return sh.numbered + sh.bullets === 0 && !sh.fence && k.body.trim().length < 400;
      })
      .map((k) => `${k.name} — ${k.fm.description || "(no description)"}`),
  );
  const skillsLabel = runtime === "devin" ? "~/.config/devin/skills" : "~/.claude/skills";
  add(
    `Skills outside PEKA, in ${skillsLabel} (adopt the ones PEKA should manage):`,
    unmanagedSkills(readFrontmatter).map((k) => `${k.name} — ${k.description || "(no description)"}`),
  );

  add("Memories and skills that mention a known project but have no project tag:", untaggedCandidates(d, items));
  add(
    "Files with missing frontmatter fields (memories need name, description, type; skills need name, description):",
    [
      ...memories.filter((m) => !m.fm.name || !m.fm.description || !m.fm.type).map((m) => `memory ${m.name}`),
      ...skills.filter((k) => !k.fm.name || !k.fm.description).map((k) => `skill ${k.name}`),
    ],
  );
  add(
    "PEKA skills that can run commands or grant tools (review them):",
    skills.filter((k) => isExecutableSkill(k.raw)).map((k) => k.name),
  );

  if (!sections.length) return out("Nothing to fix: memories and skills are where they belong.");
  out(sections.join("\n\n"));
}

async function adopt(name) {
  requireSetup();
  if (!plainName(name)) throw new Error(`Not a skill name: "${name}".`);
  const targetSkills = skillsDir();
  const src = path.join(targetSkills, name);
  const st = fs.lstatSync(src, { throwIfNoEntry: false });
  if (!st) throw new Error(`No skill named "${name}" in ${targetSkills}.`);
  if (st.isSymbolicLink()) throw new Error(`${src} is a link, not a skill folder; nothing to adopt.`);
  if (!st.isDirectory() || !fs.existsSync(path.join(src, "SKILL.md"))) throw new Error(`${src} has no SKILL.md.`);
  const dest = path.join(d.skills, name);
  if (fs.existsSync(dest)) throw new Error(`PEKA already has a skill named "${name}". Rename one of them first.`);
  // PEKA versions its store in git; a nested repo, dependencies, or secrets do not belong there.
  const unsafe = fs
    .readdirSync(src, { recursive: true })
    .map(String)
    .filter((rel) => rel.split(path.sep).some((part) => part === ".git" || part === "node_modules" || /^\.env(\..*)?$/.test(part)));
  if (unsafe.length) {
    throw new Error(`${src} contains ${unsafe.slice(0, 3).join(", ")}; PEKA does not adopt folders with a git repo, node_modules, or .env files. Remove them first or keep this skill where it is.`);
  }
  const [cfg, { globalSkills, syncLinks }, { loadUsage, saveUsage }, { autoCommit }] = await Promise.all([
    getConfig(),
    import("./lib/skills.mjs"),
    import("./lib/state.mjs"),
    import("./lib/git.mjs"),
  ]);
  fs.mkdirSync(d.skills, { recursive: true });
  // Copy beside the store, swap it in, and only then remove the original, so a failure at any
  // point leaves the skill working where it was.
  const temp = path.join(d.skills, `.adopt-${name}-${process.pid}`);
  const backup = `${src}.peka-adopting-${process.pid}`;
  try {
    fs.cpSync(src, temp, { recursive: true, verbatimSymlinks: true });
    fs.renameSync(temp, dest);
    fs.renameSync(src, backup);
  } catch (err) {
    fs.rmSync(temp, { recursive: true, force: true });
    if (!fs.existsSync(src)) fs.renameSync(backup, src);
    if (fs.existsSync(src) && fs.existsSync(dest)) fs.rmSync(dest, { recursive: true, force: true });
    throw err;
  }
  syncLinks(d, targetSkills, [...new Set([...globalSkills(d), name])]);
  if (!fs.lstatSync(src, { throwIfNoEntry: false })?.isSymbolicLink()) {
    fs.rmSync(src, { force: true });
    fs.renameSync(backup, src);
    fs.rmSync(dest, { recursive: true, force: true });
    throw new Error(`Could not link ${src} back to PEKA; the skill was left where it was.`);
  }
  fs.rmSync(backup, { recursive: true, force: true });
  const usage = loadUsage(d);
  usage.skills[name] = {
    ...usage.skills[name],
    created: now.toISOString(),
    uses: usage.skills[name]?.uses ?? 0,
    state: "active",
    pinned: true,
  };
  saveUsage(d, usage);
  if (cfg.autoCommit) autoCommit(d.home, `peka: adopt skill ${name}`);
  out(
    `Adopted ${name}: moved to ${dest} and linked back at ${src}. It works exactly as before.`,
    `It is pinned, so the curator will not archive it. Run /peka:status unpin ${name} to let PEKA manage it like a learned skill.`,
  );
}

const MODES = new Set(["decide", "skill", "memory"]);

async function resolveSessionId(rawId) {
  if (rawId && rawId !== "${CLAUDE_SESSION_ID}") {
    return plainName(rawId) ? rawId : null;
  }
  const { lastSessionFor } = await import("./lib/state.mjs");
  const last = lastSessionFor(d, process.cwd());
  if (last) return last;
  const { findLatestDevinSession } = await import("./lib/devin-sessions.mjs");
  return findLatestDevinSession(devinDb, process.cwd())?.id ?? null;
}

async function learn(args) {
  const mode = option(args, "--mode") ?? "decide";
  const rawId = option(args, "--session");
  if (!MODES.has(mode)) throw new UsageError(`--mode must be one of: ${[...MODES].join(", ")}`);
  const id = await resolveSessionId(rawId);
  if (rawId === undefined && !id && runtime === "claude") throw new UsageError("learn needs --session <id>");
  requireSetup();
  const [cfg, { loadSession, saveSession }, { learnerInstruction }, { projectOf }] = await Promise.all([
    getConfig(),
    import("./lib/state.mjs"),
    import("./lib/prompts.mjs"),
    import("./lib/project.mjs"),
  ]);
  let session = null;
  if (plainName(id)) {
    // The user is saving by hand, so the next automatic review of the same kind can wait.
    session = loadSession(d, id);
    saveSession(d, id, mode === "skill" ? { ...session, toolsSinceSkill: 0 } : { ...session, turnsSinceMemory: 0 });
  }
  let digest = null;
  if (plainName(id)) {
    const transcript = findTranscript(id);
    if (transcript) {
      const { buildDigest, writeDigest } = await import("./lib/digest.mjs");
      const built = buildDigest(transcript, 0, { maxChars: 30000, needLineCount: false });
      if (built?.text) digest = writeDigest(d, { sessionId: id, cwd: process.cwd(), text: built.text, now });
    } else {
      const [{ buildDevinDigest, hasDevinSession }, { writeDigest }] = await Promise.all([
        import("./lib/devin-sessions.mjs"),
        import("./lib/digest.mjs"),
      ]);
      const built = hasDevinSession(devinDb, id) ? buildDevinDigest(devinDb, id, 0, { maxChars: 30000 }) : null;
      if (built?.text) digest = writeDigest(d, { sessionId: id, cwd: process.cwd(), text: built.text, now });
    }
  }
  const saved = session ? session.project : undefined;
  const project = saved !== undefined ? saved : projectOf(process.cwd());
  out(learnerInstruction({ digest, mode, d, model: cfg.reviewerModel, project, runtime }));
}

function show(name) {
  requireSetup();
  if (!name) throw new UsageError("show needs a memory or skill name");
  const base = name.endsWith(".md") ? name.slice(0, -3) : name;
  if (!plainName(base)) throw new Error(`Not a memory or skill name: "${name}".`);
  const candidates = [path.join(d.memory, `${base}.md`), path.join(d.skills, base, "SKILL.md")];
  const found = candidates.filter((f) => fs.lstatSync(f, { throwIfNoEntry: false })?.isFile());
  if (!found.length) throw new Error(`No memory or skill named "${base}". Run /peka:status to list them.`);
  for (const file of found) out(`==> ${file}`, fs.readFileSync(file, "utf8").trimEnd(), "");
}

async function setPin(name, pinned) {
  requireSetup();
  const skillDir = plainName(name) ? path.join(d.skills, name) : null;
  const exists =
    Boolean(skillDir && fs.lstatSync(skillDir, { throwIfNoEntry: false })?.isDirectory()) &&
    fs.existsSync(path.join(skillDir, "SKILL.md"));
  if (!exists) throw new Error(`No PEKA skill named "${name}".`);
  const { loadUsage, saveUsage } = await import("./lib/state.mjs");
  const usage = loadUsage(d);
  (usage.skills[name] ??= {}).pinned = pinned;
  saveUsage(d, usage);
  out(pinned ? `Pinned ${name}: it will never be marked stale or archived.` : `Unpinned ${name}.`);
}

async function search(args) {
  const project = option(args, "--project");
  const limit = Number(option(args, "--limit") ?? 10);
  if (!args.length) throw new UsageError("search needs at least one term");
  const { searchTranscripts } = await import("./lib/search.mjs");
  const hits = searchTranscripts(claude, args, { project, limit: Number.isFinite(limit) ? limit : 10, devinDbPath: devinDb });
  if (!hits.length) return out(`No matches for: ${args.join(" ")}`);
  for (const h of hits) out(`- ${h.when.slice(0, 10)} ${h.project} session ${h.session}`, `  ${h.snippet}`);
}

function findTranscript(id) {
  const projects = path.join(claude, "projects");
  let dirs_ = [];
  try {
    dirs_ = fs.readdirSync(projects);
  } catch {
    return null;
  }
  for (const dir of dirs_) {
    const file = path.join(projects, dir, `${id}.jsonl`);
    if (fs.existsSync(file)) return file;
  }
  return null;
}

async function review(args) {
  requireSetup();
  const id = await resolveSessionId(option(args, "--session"));
  if (!plainName(id)) throw new UsageError("review needs --session <id>");
  const [cfg, { loadDigestOffset, loadSession, saveDigestOffset, saveSession }, { buildDigest, writeDigest }, { reviewerInstruction }, { projectOf }] =
    await Promise.all([
      getConfig(),
      import("./lib/state.mjs"),
      import("./lib/digest.mjs"),
      import("./lib/prompts.mjs"),
      import("./lib/project.mjs"),
    ]);
  const s = loadSession(d, id);
  const transcript = findTranscript(id);
  let digest;
  if (transcript) {
    const savedOff = loadDigestOffset(d, id);
    const fromByte = savedOff && savedOff.line === s.lastDigestLine ? savedOff.byte : 0;
    digest = buildDigest(transcript, s.lastDigestLine, { fromByte });
    if (!digest.text) digest = buildDigest(transcript, 0, { fromByte: 0 });
  } else {
    const { buildDevinDigest, hasDevinSession } = await import("./lib/devin-sessions.mjs");
    if (hasDevinSession(devinDb, id)) {
      digest = buildDevinDigest(devinDb, id, s.lastDigestLine);
      if (!digest.text) digest = buildDevinDigest(devinDb, id, 0);
    } else {
      throw new Error(`No transcript found for session ${id}.`);
    }
  }
  if (!digest.text) throw new Error("This session has nothing to review yet.");
  const file = writeDigest(d, { sessionId: id, cwd: process.cwd(), text: digest.text, now });
  saveSession(d, id, { ...s, turnsSinceMemory: 0, toolsSinceSkill: 0, lastDigestLine: digest.toLine });
  if (transcript && digest.toByte !== undefined) saveDigestOffset(d, id, digest.toLine, digest.toByte);
  const project = s.project !== undefined ? s.project : projectOf(process.cwd());
  out(reviewerInstruction({ digest: file, focus: "memory and skills", d, model: cfg.reviewerModel, project, runtime }));
}

async function curate() {
  requireSetup();
  const [cfg, { buildIndex }, { budgetProblems, writeCuratorReport }, { loadCurator, loadUsage, saveCurator }, { curatorInstruction }] =
    await Promise.all([
      getConfig(),
      import("./lib/memory-index.mjs"),
      import("./lib/skills.mjs"),
      import("./lib/state.mjs"),
      import("./lib/prompts.mjs"),
    ]);
  const { overflow } = buildIndex(d);
  const report = writeCuratorReport(d, loadUsage(d), now, { overflow });
  const c = loadCurator(d);
  c.lastPromptAt = now.toISOString();
  saveCurator(d, c);
  const lead = budgetProblems(d).length ? "PEKA maintenance: the store is over budget." : "PEKA maintenance is due.";
  out(curatorInstruction({ report, d, model: cfg.curatorModel, lead, runtime }));
}

async function retro(args) {
  requireSetup();
  const { buildReport, collectTurns, loadRetro, saveRetro } = await import("./lib/retro.mjs");
  const state = loadRetro(d);
  if (args[0] === "done") {
    args.shift();
    const added = [];
    for (const decision of ["applied", "declined"]) {
      for (let what = option(args, `--${decision}`); what !== undefined; what = option(args, `--${decision}`)) {
        added.push({ at: now.toISOString(), decision, what: what.replace(/\s+/g, " ").trim() });
      }
    }
    if (!added.length || args.length) throw new UsageError('retro done needs --applied "<fix>" or --declined "<fix>"');
    saveRetro(d, { ...state, decisions: [...state.decisions, ...added] });
    return out(...added.map((x) => `Recorded as ${x.decision}: ${x.what}`));
  }
  const rawDays = option(args, "--days") ?? "7";
  const project = option(args, "--project");
  if (!/^\d+$/.test(rawDays) || Number(rawDays) < 1) throw new UsageError("--days takes a whole number of days");
  if (args.length) throw new UsageError(`retro does not know "${args[0]}"`);
  const days = Math.min(Number(rawDays), 365);
  const found = collectTurns(claude, { days, now, project });
  if (!found.sessions.length) return out(`Nothing typed in the last ${days} days${project ? ` in projects matching "${project}"` : ""}.`);
  const report = buildReport(found, { days, now, decisions: state.decisions });
  // Kept with the digests, which are removed after 7 days.
  fs.mkdirSync(d.digests, { recursive: true });
  const file = path.join(d.digests, `retro-${now.toISOString().replace(/[-:.TZ]/g, "")}.md`);
  fs.writeFileSync(file, report.text);
  saveRetro(d, { ...state, lastRunAt: now.toISOString() });
  out(
    `Report: ${file}`,
    `Messages: ${report.shown} of ${report.total}, from ${report.sessions} sessions in ${days} days`,
    `Memory index: ${path.join(d.memory, "MEMORY.md")}`,
  );
}

async function history(raw) {
  requireSetup();
  if (raw !== undefined && !/^\d+$/.test(raw)) throw new UsageError("log takes a number of days");
  const days = Math.min(Math.max(Number(raw ?? 7), 1), 365);
  if (!fs.existsSync(path.join(d.home, ".git"))) {
    return out(`PEKA's change log needs git and auto-commit; ${d.home} has no git history.`);
  }
  const [cfg, { changesSince }] = await Promise.all([getConfig(), import("./lib/changes.mjs")]);
  const commits = changesSince(d.home, null, { since: new Date(now.getTime() - days * 86400000) }).filter((c) => c.items.length);
  if (!cfg.autoCommit) out("Auto-commit is off, so recent changes may not be in the history yet; PEKA's change log needs git and auto-commit.");
  if (!commits.length) return out(`No changes to memories or skills in the last ${days} days.`);
  out(`PEKA changes in the last ${days} days:`, "");
  for (const c of commits) {
    out(`${c.date.slice(0, 10)} ${c.sha.slice(0, 7)} ${c.subject}`, ...c.items.map((i) => `  - ${i.kind} ${i.name} ${i.status}`));
  }
  out("", `Undo a change with: git -C ${d.home} revert <hash>`);
}

const [command, ...args] = process.argv.slice(2);
const commands = {
  setup: () => setup(args),
  legacy,
  status,
  where,
  show: () => show(args[0]),
  audit,
  adopt: () => adopt(args[0]),
  learn: () => learn(args),
  pin: () => setPin(args[0], true),
  unpin: () => setPin(args[0], false),
  search: () => search(args),
  review: () => review(args),
  curate,
  retro: () => retro(args),
  log: () => history(args[0]),
};

try {
  if (!commands[command]) throw new UsageError(`unknown command "${command ?? ""}"`);
  await commands[command]();
} catch (err) {
  if (err instanceof UsageError) {
    process.stderr.write(`peka: ${err.message}\nUsage: peka setup --check|--apply [--runtime devin|claude] | legacy | status | where | show <name> | audit | adopt <skill> | learn [--session <id>] --mode decide|skill|memory | pin <skill> | unpin <skill> | search <terms…> [--project p] [--limit n] | review [--session <id>] | curate | retro [--days n] [--project p] | retro done --applied|--declined <fix> | log [days]\n`);
    process.exit(2);
  }
  process.stderr.write(`${err?.name === "SettingsParseError" ? "" : "peka: "}${err.message}\n`);
  process.exit(1);
}
