import fs from "node:fs";
import path from "node:path";
import { isInside, MEMORY_MAX_CHARS, SKILL_MAX_CHARS } from "./guard.mjs";
import { projectsOf, readFrontmatter } from "./frontmatter.mjs";
import { loadProjects, localDate } from "./state.mjs";
import { readMemories } from "./memory-index.mjs";
import { expandHome } from "./paths.mjs";

const DAY = 86400000;

export function listSkills(d) {
  let entries;
  try {
    entries = fs.readdirSync(d.skills, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((e) => e.isDirectory() && fs.existsSync(path.join(d.skills, e.name, "SKILL.md")))
    .map((e) => e.name)
    .sort();
}

function linkTarget(link) {
  try {
    if (!fs.lstatSync(link).isSymbolicLink()) return null;
    return path.resolve(path.dirname(link), fs.readlinkSync(link));
  } catch {
    return null;
  }
}

function pointsIntoPeka(target, d) {
  return [d.skills, d.archive].some((root) => {
    if (isInside(target, root)) return true;
    try {
      return isInside(target, fs.realpathSync(root));
    } catch {
      return false;
    }
  });
}

// Links `names` (every live skill by default) into a skills directory and removes PEKA links
// that are no longer wanted there. Anything else in the directory belongs to the user.
export function syncLinks(d, claudeSkillsDir, names = listSkills(d)) {
  const result = { created: [], removed: [], conflicts: [] };
  const live = new Set(names);
  if (!live.size && !fs.existsSync(claudeSkillsDir)) return result;
  fs.mkdirSync(claudeSkillsDir, { recursive: true });

  for (const name of live) {
    const link = path.join(claudeSkillsDir, name);
    const expected = path.join(d.skills, name);
    const target = linkTarget(link);
    if (target === expected) continue;
    if (target === null && !fs.existsSync(link)) {
      fs.symlinkSync(expected, link, "junction");
      result.created.push(name);
      continue;
    }
    result.conflicts.push(name);
  }

  for (const name of fs.readdirSync(claudeSkillsDir).sort()) {
    if (live.has(name)) continue;
    const link = path.join(claudeSkillsDir, name);
    const target = linkTarget(link);
    if (target && pointsIntoPeka(target, d)) {
      fs.unlinkSync(link);
      result.removed.push(name);
    }
  }
  return result;
}

// Read every skill's project tags once and split global vs per-project lists.
export function partitionSkills(d) {
  const global = [];
  const byProject = new Map();
  for (const name of listSkills(d)) {
    const tags = skillProjects(d, name);
    if (!tags.length) {
      global.push(name);
    } else {
      for (const p of tags) {
        let list = byProject.get(p);
        if (!list) {
          list = [];
          byProject.set(p, list);
        }
        list.push(name);
      }
    }
  }
  return { global, forProject: (project) => (project ? (byProject.get(project) ?? []) : []) };
}

// Skills without a project tag: Claude Code lists these in every session.
export function globalSkills(d) {
  return listSkills(d).filter((name) => !skillProjects(d, name).length);
}

export function projectSkills(d, project) {
  return project ? listSkills(d).filter((name) => skillProjects(d, name).includes(project)) : [];
}

const EXCLUDE_START = "# PEKA: project skill links (managed by PEKA)";
const EXCLUDE_END = "# PEKA: end";

// Lists the PEKA links in the checkout's exclude file so they never show up in git status.
function writeExclude(file, names, dirName = ".claude") {
  let text = "";
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    // No exclude file yet.
  }
  const startMarker = dirName === ".claude" ? EXCLUDE_START : `# PEKA: project skill links (${dirName})`;
  const endMarker = dirName === ".claude" ? EXCLUDE_END : `# PEKA: end (${dirName})`;
  const lines = text.split("\n");
  const start = lines.indexOf(startMarker);
  const end = lines.indexOf(endMarker, start);
  if (start !== -1 && end !== -1) lines.splice(start, end - start + 1);
  let next = lines.join("\n").replace(/\n+$/, "");
  if (names.length) {
    next += `${next ? "\n\n" : ""}${[startMarker, ...names.map((n) => `/${dirName}/skills/${n}`), endMarker].join("\n")}`;
  }
  next = next ? `${next}\n` : "";
  if (next === text) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, next);
}

// Project skills live in the project's own .claude/skills (or .devin/skills), so other projects never list them.
export function syncProjectLinks(d, repo, { dirName = ".claude", skills } = {}) {
  const empty = { created: [], removed: [], conflicts: [] };
  if (!repo?.project || !repo.root) return empty;
  const home = fs.existsSync(d.home) ? fs.realpathSync(d.home) : d.home;
  if (isInside(repo.root, d.home) || isInside(repo.root, home)) return empty;
  const dir = path.join(repo.root, dirName, "skills");
  const result = syncLinks(d, dir, skills ?? projectSkills(d, repo.project));
  if (fs.existsSync(dir) && repo.exclude) {
    const linked = fs.readdirSync(dir).filter((name) => {
      const target = linkTarget(path.join(dir, name));
      return target && pointsIntoPeka(target, d);
    });
    writeExclude(repo.exclude, linked.sort(), dirName);
  }
  return result;
}

export function recordUse(usage, name, nowIso) {
  const entry = (usage.skills[name] ??= { uses: 0 });
  entry.uses = (entry.uses ?? 0) + 1;
  entry.lastUsed = nowIso;
  entry.state = "active";
}

function stamp(now) {
  return now.toISOString().replace(/[-:T]/g, "").slice(0, 14);
}

export function archiveSkill(d, name, now, usage) {
  fs.mkdirSync(d.archive, { recursive: true });
  let dest = path.join(d.archive, name);
  if (fs.existsSync(dest)) dest = path.join(d.archive, `${name}-${stamp(now)}`);
  fs.renameSync(path.join(d.skills, name), dest);
  if (usage) (usage.skills[name] ??= {}).state = "archived";
  return dest;
}

export function skillProjects(d, name) {
  try {
    return projectsOf(readFrontmatter(fs.readFileSync(path.join(d.skills, name, "SKILL.md"), "utf8")));
  } catch {
    return [];
  }
}

// Days a skill has gone unused. A project skill only ages on days one of its projects was
// worked on, so a rarely needed procedure survives while its project sits idle.
export function skillAge(d, name, entry, now, projects, preloadedTags = null) {
  const since = new Date(entry.lastUsed ?? entry.created);
  const tags = preloadedTags ?? skillProjects(d, name);
  if (!tags.length) return (now.getTime() - since.getTime()) / DAY;
  const after = localDate(since);
  const days = new Set();
  for (const p of tags) {
    for (const day of projects[p]?.activeDays ?? []) if (day > after) days.add(day);
  }
  return days.size;
}

export function applyLifecycle(d, usage, now, cfg, projects = loadProjects(d)) {
  const result = { stale: [], archived: [], reactivated: [] };
  for (const name of listSkills(d)) {
    const entry = (usage.skills[name] ??= {});
    // Listed but marked archived: someone brought it back, so it gets a fresh start.
    if (entry.state === "archived") {
      delete entry.created;
      delete entry.lastUsed;
      entry.uses = 0;
    }
    if (!entry.created) {
      entry.created = now.toISOString();
      entry.uses ??= 0;
      entry.state = "active";
      continue;
    }
    if (entry.pinned) continue;
    const ageDays = skillAge(d, name, entry, now, projects);
    const used = (entry.uses ?? 0) > 0;
    const archiveAfter = used ? cfg.archiveAfterDays : cfg.unusedArchiveAfterDays;
    const staleAfter = used ? cfg.staleAfterDays : cfg.unusedStaleAfterDays;
    if (ageDays >= archiveAfter) {
      archiveSkill(d, name, now, usage);
      result.archived.push(name);
    } else if (ageDays >= staleAfter) {
      if (entry.state !== "stale") {
        entry.state = "stale";
        result.stale.push(name);
      }
    } else if (entry.state === "stale") {
      entry.state = "active";
      result.reactivated.push(name);
    }
  }
  return result;
}

const PATH_TOKEN = /(?<![\w:@/.~-])(~\/[^\s`'"()<>[\]]+|\/[\w.-]+(?:\/[^\s`'"()<>[\]]*)+)/g;
const MAX_MISSING = 50;

// Lines that talk about another machine: their paths live there, not here.
const REMOTE_LINE = /\b(ssh|server|host|pm2|staging|production|prod)\b|\w@[\w-]+(\.[\w-]+)+/i;

// Local paths a memory mentions that no longer exist. Lines about other machines are skipped,
// and so are absolute paths whose top folder is not on this machine (URL routes like /api/x).
export function missingPaths(text, home, existsCache = null) {
  const exists = existsCache
    ? (p) => {
        let v = existsCache.get(p);
        if (v === undefined) {
          v = fs.existsSync(p);
          existsCache.set(p, v);
        }
        return v;
      }
    : fs.existsSync;
  const found = [];
  for (const line of String(text).split("\n")) {
    if (REMOTE_LINE.test(line)) continue;
    for (const [token] of line.matchAll(PATH_TOKEN)) {
      const p = token.replace(/[.,;:!?'"`)\]]+$/, "");
      if (p.split("/").filter(Boolean).length < 2) continue;
      if (!p.startsWith("~/") && !exists(`/${p.split("/")[1]}`)) continue;
      const abs = p.startsWith("~/") ? path.join(home, p.slice(2)) : p;
      if (!exists(abs) && !found.includes(p)) found.push(p);
    }
  }
  return found;
}

function bodyOf(text) {
  return text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "");
}

function projectRegex(project) {
  const escaped = project.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![a-z0-9])${escaped}(?![a-z0-9])`, "gi");
}

function matchCount(text, re) {
  return (String(text).match(re) ?? []).length;
}

function section(title, items) {
  return items.length ? ["", `## ${title}`, "", ...items.map((i) => `- ${i}`)] : [];
}

function listingCharsFor(name, fm) {
  return name.length + String(fm.description ?? "").length + String(fm.when_to_use ?? "").length;
}

export function readStoreItems(d) {
  const skills = listSkills(d).map((name) => {
    let raw = "";
    try {
      raw = fs.readFileSync(path.join(d.skills, name, "SKILL.md"), "utf8");
    } catch {
      // Listed skills have a SKILL.md; a race just leaves it empty.
    }
    const fm = readFrontmatter(raw);
    const tags = projectsOf(fm);
    return { name, raw, fm, tags, listingChars: listingCharsFor(name, fm) };
  });
  const memories = readMemories(d, { includeRaw: true });
  return { skills, memories };
}

function knownProjects(d, { skills, memories }) {
  const tagged = new Set([...skills.flatMap((k) => k.tags), ...memories.flatMap((m) => m.projects)]);
  return { tagged, known: [...new Set([...Object.keys(loadProjects(d)), ...tagged])].sort() };
}

// Untagged memories and skills that name a project PEKA knows: candidates for a project tag.
export function untaggedCandidates(d, items = readStoreItems(d)) {
  const { known } = knownProjects(d, items);
  if (!known.length) return [];
  const patterns = known.map((p) => ({ p, re: projectRegex(p) }));
  const candidates = [
    ...items.memories
      .filter((m) => !m.projects.length)
      .map((m) => {
        const fm = m.fm ?? readFrontmatter(m.raw);
        return { label: `memory ${m.file}`, header: `${m.file.replace(/\.md$/, "")} ${fm.description ?? ""}`, body: bodyOf(m.raw) };
      }),
    ...items.skills
      .filter((k) => !k.tags.length)
      .map((k) => {
        const fm = k.fm ?? readFrontmatter(k.raw);
        return { label: `skill ${k.name}`, header: `${k.name} ${fm.description ?? ""}`, body: bodyOf(k.raw) };
      }),
  ];
  const out = [];
  for (const item of candidates) {
    const hits = [];
    for (const { p, re } of patterns) {
      if (matchCount(item.header, re) > 0 || matchCount(item.body, re) >= 2) hits.push(p);
    }
    if (hits.length) out.push(`${item.label}: ${hits.join(", ")}`);
  }
  return out;
}

// Memories and skills that still send Claude to a skill that is now in the archive, without
// saying so. One-word names are skipped: they also turn up as plain words.
export function archivedMentions(d, { skills, memories } = readStoreItems(d)) {
  let names = [];
  try {
    names = fs.readdirSync(d.archive);
  } catch {
    return [];
  }
  const live = new Set(skills.map((k) => k.name));
  const patterns = names
    .filter((name) => name.includes("-") && !live.has(name))
    .map((name) => ({ name, re: new RegExp(`(?<![\\w/-])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-])`) }));
  const mentions = (raw) =>
    patterns.filter(({ name, re }) => re.test(bodyOf(raw)) && !raw.includes(`archive/skills/${name}`)).map(({ name }) => name);
  return [
    ...memories.map((m) => ({ label: `memory ${m.file}`, found: mentions(m.raw) })),
    ...skills.map((k) => ({ label: `skill ${k.name}`, found: mentions(k.raw) })),
  ]
    .filter(({ found }) => found.length)
    .map(({ label, found }) => `${label}: ${found.join(", ")}`);
}

// Skills and memories past their size budget: usually a session log that should be rewritten.
export function oversizedItems(d, { skills, memories } = readStoreItems(d)) {
  return [
    ...skills.filter((k) => k.raw.length > SKILL_MAX_CHARS).map((k) => `skill ${k.name}: ${k.raw.length} characters (budget ${SKILL_MAX_CHARS})`),
    ...memories
      .filter((m) => m.raw.length > MEMORY_MAX_CHARS)
      .map((m) => `memory ${m.file}: ${m.raw.length} characters (budget ${MEMORY_MAX_CHARS})`),
  ];
}

// Claude Code lists every global skill in every session and shortens the descriptions once the
// listing passes about 1% of the context window: 8,000 characters on a 200k-token model.
export const LISTING_BUDGET = 8000;

// MEMORY.md is loaded into every session in full. Claude Code would take up to 25 KB, but every
// line costs context, so PEKA keeps it to about 2,500 tokens.
export const MEMORY_INDEX_BUDGET = 10000;

function readSkillListingStats(d, skills = null) {
  if (skills) {
    let count = 0;
    let chars = 0;
    for (const k of skills) {
      if (!k.tags.length) {
        count++;
        chars += k.listingChars ?? listingCharsFor(k.name, k.fm ?? readFrontmatter(k.raw));
      }
    }
    return { count, chars };
  }
  let count = 0;
  let chars = 0;
  for (const name of listSkills(d)) {
    let fm = {};
    try {
      fm = readFrontmatter(fs.readFileSync(path.join(d.skills, name, "SKILL.md"), "utf8"));
    } catch {
      // Unreadable: counts as its name only.
    }
    if (!projectsOf(fm).length) {
      count++;
      chars += listingCharsFor(name, fm);
    }
  }
  return { count, chars };
}

export function globalListingChars(d, skills = null) {
  return readSkillListingStats(d, skills).chars;
}

export function memoryIndexChars(d) {
  try {
    return fs.readFileSync(path.join(d.memory, "MEMORY.md"), "utf8").length;
  } catch {
    return 0;
  }
}

// What loads into every session and has grown past its budget. The curator must bring each
// back under; until it does, PEKA asks for a curator run once a day.
export function budgetProblems(d, precomputed = null) {
  const over = (what, chars, budget) =>
    chars > budget ? [`${what}: ${chars} characters, ${chars - budget} over its ${budget} budget`] : [];
  const listingChars = precomputed?.listingChars ?? globalListingChars(d);
  const indexChars = precomputed?.indexChars ?? memoryIndexChars(d);
  return [
    ...over("Global skill listing", listingChars, LISTING_BUDGET),
    ...over("MEMORY.md", indexChars, MEMORY_INDEX_BUDGET),
  ];
}

export function listingSummary(d, precomputed = null) {
  const stats = precomputed?.listing ?? readSkillListingStats(d);
  const indexChars = precomputed?.indexChars ?? memoryIndexChars(d);
  const over = stats.chars > LISTING_BUDGET;
  return [
    `Global skill listing: ${stats.count} skills, ${stats.chars} characters of names and descriptions (budget about ${LISTING_BUDGET}).`,
    ...(over ? [`Global skill listing is over budget: tag project-only skills, merge overlapping ones, or archive unused ones.`] : []),
    `MEMORY.md size: ${indexChars} characters (budget about ${MEMORY_INDEX_BUDGET}).`,
  ];
}

export function writeCuratorReport(d, usage, now, { overflow = 0, home = expandHome("~") } = {}) {
  const projects = loadProjects(d);
  const items = readStoreItems(d);
  const { skills, memories } = items;

  const rows = skills.map(({ name, tags, listingChars }) => {
    const u = usage.skills[name] ?? {};
    const last = (u.lastUsed ?? "").slice(0, 10) || "never";
    const age = u.created || u.lastUsed ? Math.floor(skillAge(d, name, u, now, projects, tags)) : 0;
    const listed = tags.length ? "—" : listingChars;
    return `| ${name} | ${u.uses ?? 0} | ${last} | ${u.state ?? "active"} | ${u.pinned ? "yes" : "no"} | ${tags.join(", ") || "—"} | ${age} | ${listed} |`;
  });

  const { tagged } = knownProjects(d, items);
  const untagged = untaggedCandidates(d, items);
  const existsCache = new Map();
  const missing = memories
    .flatMap((m) => missingPaths(bodyOf(m.raw), home, existsCache).map((p) => `${m.file}: ${p}`))
    .slice(0, MAX_MISSING);

  const oversized = oversizedItems(d, items);
  let indexRaw = "";
  let hasIndex = false;
  try {
    indexRaw = fs.readFileSync(path.join(d.memory, "MEMORY.md"), "utf8");
    hasIndex = true;
  } catch {
    // No index yet.
  }
  const indexLines = indexRaw ? indexRaw.split("\n").filter(Boolean).length : 0;
  const memoryFileCount = memories.length + (hasIndex ? 1 : 0);
  const listing = readSkillListingStats(d, skills);
  const precomputed = { listing, listingChars: listing.chars, indexChars: indexRaw.length };

  const text = [
    `# PEKA curator report (${now.toISOString().slice(0, 10)})`,
    "",
    `Skills dir: ${d.skills}`,
    `Memory dir: ${d.memory}`,
    `Memory files: ${memoryFileCount}`,
    `MEMORY.md lines: ${indexLines}`,
    ...listingSummary(d, precomputed),
    ...(overflow ? [`MEMORY.md overflow: ${overflow} global memories did not fit; merge or tag some.`] : []),
    ...section("Must fix: over budget", budgetProblems(d, precomputed)),
    "",
    "Age is calendar days since last use for global skills, and days the project was worked on for project skills.",
    "Listing chars is what a global skill adds to the listing in every session (name, description, when_to_use).",
    "",
    "| Skill | Uses | Last used | State | Pinned | Project | Age (days) | Listing chars |",
    "|---|---|---|---|---|---|---|---|",
    ...(rows.length ? rows : ["| (none) | | | | | | | |"]),
    ...section(
      "Project tags with no recorded activity",
      [...tagged].filter((p) => !projects[p]).sort(),
    ),
    ...section("Over the size budget (rewrite shorter)", oversized),
    ...section("Untagged memories and skills that mention a known project", untagged),
    ...section("Mentions of archived skills", archivedMentions(d, items)),
    ...section("Memories mentioning missing local paths", missing),
    "",
  ].join("\n");
  const file = path.join(d.state, "curator-report.md");
  fs.mkdirSync(d.state, { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}
