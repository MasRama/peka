import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { entriesFor } from "./digest.mjs";
import { searchDevinTranscripts } from "./devin-sessions.mjs";

const RADIUS = 150;
// Words that appear in synthetic entry prefixes ("USER: ", "ASSISTANT: ", "TOOL ", "[tool error] ").
const SYNTHETIC_WORDS = ["user", "assistant", "tool", "error"];
const PLAIN_TOKEN = /^[a-z0-9._/@-]+$/;
const RG_MIN_FILES = 16;

let rgAvailable = undefined;

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Needles that cannot match across JSON escaping or synthetic entry prefixes can be pre-filtered
// directly on raw JSONL text before calling JSON.parse + entriesFor.
function rawPrefilterNeedles(needles) {
  return needles
    .filter((n) => PLAIN_TOKEN.test(n) && !SYNTHETIC_WORDS.some((w) => w.includes(n)))
    .sort((a, b) => b.length - a.length);
}

// When ripgrep is installed and many transcript files exist, let its multi-threaded SIMD scanner
// narrow the file list before Node opens any files. Returns a Set of matching paths, or null to fall back.
function rgFilterFiles(projectsDir, files, needle) {
  if (rgAvailable === false || files.length < RG_MIN_FILES) return null;
  const r = spawnSync("rg", ["-l", "-i", "-F", "--follow", "--no-ignore", "--hidden", "--no-messages", "--glob", "*.jsonl", "--", needle, projectsDir], {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    timeout: 5000,
  });
  if (r.error) {
    if (r.error.code === "ENOENT") rgAvailable = false;
    return null;
  }
  rgAvailable = true;
  if (r.status === 1) return new Set();
  if (r.status !== 0) return null;
  const matched = new Set();
  for (const line of r.stdout.split(/\r?\n/)) {
    if (line) matched.add(path.resolve(line));
  }
  return matched;
}

export function sessionFiles(claudeHomeDir, project) {
  const projects = path.join(claudeHomeDir, "projects");
  let dirs = [];
  try {
    dirs = fs.readdirSync(projects, { withFileTypes: true }).filter((e) => e.isDirectory());
  } catch {
    return [];
  }
  const filter = project?.toLowerCase();
  const files = [];
  for (const dir of dirs) {
    if (filter && !dir.name.toLowerCase().includes(filter)) continue;
    const dirPath = path.join(projects, dir.name);
    let entries;
    try {
      entries = fs.readdirSync(dirPath, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.name.endsWith(".jsonl") || entry.isDirectory()) continue;
      const file = path.join(dirPath, entry.name);
      const stat = fs.statSync(file, { throwIfNoEntry: false });
      if (stat?.isFile()) files.push({ file, project: dir.name, session: entry.name.slice(0, -6), mtime: stat.mtimeMs });
    }
  }
  return files.sort((a, b) => b.mtime - a.mtime);
}

function snippet(text, at) {
  const start = Math.max(0, at - RADIUS);
  const end = Math.min(text.length, at + RADIUS);
  const body = text.slice(start, end).replace(/\s+/g, " ").trim();
  return `${start > 0 ? "…" : ""}${body}${end < text.length ? "…" : ""}`;
}

export function searchTranscripts(claudeHomeDir, terms, { project, limit = 10, devinDbPath } = {}) {
  const needles = terms.map((t) => String(t).toLowerCase()).filter(Boolean);
  if (!needles.length || limit < 1) return [];
  const safeNeedles = rawPrefilterNeedles(needles);
  const prefilters = safeNeedles.map((n) => new RegExp(escapeRegExp(n), "i"));
  const useLatin1 = prefilters.length > 0;
  let files = sessionFiles(claudeHomeDir, project);
  if (useLatin1 && files.length >= RG_MIN_FILES) {
    const matched = rgFilterFiles(path.join(claudeHomeDir, "projects"), files, safeNeedles[0]);
    if (matched !== null) files = files.filter((s) => matched.has(path.resolve(s.file)));
  }
  const hits = [];
  for (const s of files) {
    let raw;
    try {
      // ASCII prefilter bytes are identical in latin1 and UTF-8, avoiding UTF-8 decoding
      // for the 99% of transcript files that do not match.
      raw = fs.readFileSync(s.file, useLatin1 ? "latin1" : "utf8");
    } catch {
      continue;
    }
    if (useLatin1 && !prefilters.every((re) => re.test(raw))) continue;
    const found = [];
    const when = new Date(s.mtime).toISOString();
    let pos = 0;
    while (pos <= raw.length) {
      const nl = raw.indexOf("\n", pos);
      const end = nl === -1 ? raw.length : nl;
      if (end > pos) {
        const rawLine = raw.slice(pos, end);
        if (!useLatin1 || prefilters.every((re) => re.test(rawLine))) {
          const line = useLatin1 ? Buffer.from(rawLine, "latin1").toString("utf8") : rawLine;
          let record;
          try {
            record = JSON.parse(line);
          } catch {
            record = null;
          }
          if (record) {
            for (const entry of entriesFor(record)) {
              const lower = entry.toLowerCase();
              if (needles.every((n) => lower.includes(n))) {
                found.push({
                  file: s.file,
                  project: s.project,
                  session: s.session,
                  when,
                  snippet: snippet(entry, lower.indexOf(needles[0])),
                });
              }
            }
          }
        }
      }
      if (nl === -1) break;
      pos = nl + 1;
    }
    for (let i = found.length - 1; i >= 0; i--) {
      hits.push(found[i]);
      if (hits.length >= limit) break;
    }
    if (hits.length >= limit) break;
  }
  if (!devinDbPath) return hits;
  const minWhen = hits.length >= limit ? hits[hits.length - 1].when : null;
  const devinHits = searchDevinTranscripts(devinDbPath, terms, { project, limit, minWhen });
  if (!devinHits.length) return hits;
  return [...hits, ...devinHits].sort((a, b) => b.when.localeCompare(a.when)).slice(0, limit);
}
