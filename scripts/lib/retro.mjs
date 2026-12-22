// Collects what the user typed across recent sessions, so a retro can find the corrections
// that keep coming back. Reading and judging them is Claude's job (skills/retro).
import fs from "node:fs";
import path from "node:path";
import { entriesFor } from "./digest.mjs";
import { sessionFiles } from "./search.mjs";
import { localDate, readJson, writeJsonAtomic } from "./state.mjs";

const DAY = 86400000;
const CHUNK = 4 * 1024 * 1024;
const MAX_TEXT = 400;
const MAX_REPLY = 160;
// Short messages ("still broken") mean nothing without what they answer; long ones stand alone.
const NEEDS_REPLY = 200;
// Long messages with the same opening this many times come from a tool or a script, not the user.
const TEMPLATE_MIN_LENGTH = 150;
const TEMPLATE_OPENING = 30;
const TEMPLATE_REPEATS = 5;
const MAX_DECISIONS = 100;

const USER = Buffer.from('"type":"user"');
const QUEUED = Buffer.from('"queued_command"');
const TOOL_RESULT = Buffer.from('"tool_use_id"');
const ASSISTANT = Buffer.from('"type":"assistant"');
const TEXT_BLOCK = Buffer.from('"type":"text"');

// Pasted blocks and attachment references are not the user's words, and they are long.
function typedPart(text) {
  return text
    .replace(/<([a-z][\w-]*)\b[^>]*>[\s\S]*?<\/\1>/gi, " [attached] ")
    .replace(/\[(?:Image|File|Attached)\b[^\]]*\]/g, " [attached] ")
    .replace(/(?:\[attached\]\s*){2,}/g, "[attached] ")
    .trim();
}

function oneLine(text, max) {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

// Transcripts can be larger than the longest string Node can hold, so read them in chunks and
// decode only the lines that can hold a typed message or a reply.
function eachLine(file, onLine) {
  const fd = fs.openSync(file, "r");
  try {
    const chunk = Buffer.allocUnsafe(CHUNK);
    let pending = [];
    for (;;) {
      const n = fs.readSync(fd, chunk, 0, CHUNK, null);
      if (n <= 0) break;
      let start = 0;
      for (let nl = chunk.indexOf(10); nl !== -1 && nl < n; nl = chunk.indexOf(10, start)) {
        const part = chunk.subarray(start, nl);
        onLine(pending.length ? Buffer.concat([...pending, part]) : part);
        pending = [];
        start = nl + 1;
      }
      if (start < n) pending.push(Buffer.from(chunk.subarray(start, n)));
    }
    // An unfinished last line is still being written; leave it for next time.
  } finally {
    fs.closeSync(fd);
  }
}

function parse(line) {
  try {
    return JSON.parse(line.toString("utf8"));
  } catch {
    return null;
  }
}

function sessionTurns(file, from, seen) {
  const turns = [];
  let reply = "";
  eachLine(file, (line) => {
    if (line.includes(QUEUED) || (line.includes(USER) && !line.includes(TOOL_RESULT))) {
      const record = parse(line);
      const at = Date.parse(record?.timestamp ?? "");
      if ((record?.type !== "user" && record?.type !== "attachment") || !(at >= from)) return;
      const text = entriesFor(record)
        .filter((e) => e.startsWith("USER: "))
        .map((e) => e.slice(6))
        .join("\n")
        .trim();
      if (!text || /^<(command-|local-command-)/.test(text)) return;
      // Resumed and forked sessions copy earlier messages into a new file.
      const key = `${record.timestamp}|${text}`;
      if (seen.has(key)) return;
      seen.add(key);
      turns.push({ at, text: text.startsWith("[Request interrupted") ? "(the user stopped the agent)" : typedPart(text), reply });
      reply = "";
    } else if (line.includes(ASSISTANT) && line.includes(TEXT_BLOCK)) {
      const said = entriesFor(parse(line)).filter((e) => e.startsWith("ASSISTANT: ") && !e.startsWith("ASSISTANT: PEKA:"));
      if (said.length) reply = said[said.length - 1].slice(11);
    }
  });
  return turns;
}

function template(text) {
  return text.length >= TEMPLATE_MIN_LENGTH ? text.replace(/\d+/g, "#").slice(0, TEMPLATE_OPENING) : null;
}

export function collectTurns(claudeHomeDir, { days = 7, now = new Date(), project } = {}) {
  const from = now.getTime() - days * DAY;
  const seen = new Set();
  const sessions = [];
  for (const s of sessionFiles(claudeHomeDir, project)) {
    if (s.mtime < from) break; // newest first
    try {
      const turns = sessionTurns(s.file, from, seen);
      if (turns.length) sessions.push({ project: s.project, session: s.session, turns });
    } catch {
      // A transcript that vanished or cannot be read is not worth failing the retro.
    }
  }
  const openings = new Map();
  for (const s of sessions) {
    for (const t of s.turns) {
      const key = template(t.text);
      if (key) openings.set(key, (openings.get(key) ?? 0) + 1);
    }
  }
  let automated = 0;
  for (const s of sessions) {
    s.turns = s.turns.filter((t) => {
      const drop = (openings.get(template(t.text)) ?? 0) >= TEMPLATE_REPEATS;
      if (drop) automated++;
      return !drop;
    });
  }
  return { sessions: sessions.filter((s) => s.turns.length), automated };
}

function turnLine(t) {
  const d = new Date(t.at);
  const time = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  const after = t.reply && t.text.length < NEEDS_REPLY ? `\n  (after the agent said: ${oneLine(t.reply, MAX_REPLY)})` : "";
  return `- ${localDate(d)} ${time} ${oneLine(t.text, MAX_TEXT)}${after}`;
}

export function loadRetro(d) {
  const data = readJson(path.join(d.state, "retro.json"), {});
  const state = data && typeof data === "object" && !Array.isArray(data) ? data : {};
  return { seededAt: null, lastRunAt: null, lastNudgeAt: null, ...state, decisions: Array.isArray(state.decisions) ? state.decisions : [] };
}

export function saveRetro(d, retro) {
  writeJsonAtomic(path.join(d.state, "retro.json"), { ...retro, decisions: retro.decisions.slice(-MAX_DECISIONS) });
}

export function buildReport({ sessions, automated }, { days, now, decisions = [], maxChars = 80000 }) {
  const total = sessions.reduce((n, s) => n + s.turns.length, 0);
  const body = [];
  let size = 0;
  let shown = 0;
  let shownSessions = 0;
  for (const s of sessions) {
    const heading = `\n## ${s.project} (session ${s.session})`;
    const lines = [];
    let cost = heading.length + 1;
    // Newest messages win when a session does not fit; they still print in order.
    for (let i = s.turns.length - 1; i >= 0; i--) {
      const line = turnLine(s.turns[i]);
      if (size + cost + line.length + 1 > maxChars) break;
      lines.unshift(line);
      cost += line.length + 1;
    }
    if (!lines.length) break;
    body.push(heading, ...lines);
    size += cost;
    shown += lines.length;
    shownSessions++;
    if (lines.length < s.turns.length) break;
  }
  const text = [
    `# What the user typed, ${localDate(new Date(now.getTime() - days * DAY))} to ${localDate(now)}`,
    "",
    `${shown} of ${total} messages, from ${shownSessions} of ${sessions.length} sessions, newest session first.`,
    ...(shown < total ? ["The rest did not fit. Use fewer days or one project to see everything."] : []),
    ...(automated ? [`Left out ${automated} messages that share one opening, which a tool sent.`] : []),
    ...(decisions.length
      ? ["", "## Decided in earlier retros", ...decisions.map((x) => `- ${x.at.slice(0, 10)} ${x.decision}: ${x.what}`)]
      : []),
    ...body,
    "",
  ].join("\n");
  return { text, shown, total, sessions: shownSessions };
}
