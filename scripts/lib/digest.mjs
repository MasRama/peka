import fs from "node:fs";
import path from "node:path";
import { safeId } from "./state.mjs";

const OMITTED = "[… earlier part of the session omitted …]";
// Text Claude Code injects into user turns; none of it is the user speaking.
const INJECTED = /<(system-reminder|task-notification|local-command-caveat|local-command-stdout)>[\s\S]*?<\/\1>/g;

function clip(text, max) {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function clean(text) {
  return typeof text === "string" ? text.replace(INJECTED, "").trim() : "";
}

function blockText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b) => b?.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("\n");
}

export function entriesFor(record) {
  if (!record || typeof record !== "object" || record.isSidechain) return [];
  const content = record.message?.content;
  const out = [];

  if (record.type === "user") {
    if (record.isMeta || record.isCompactSummary || record.promptSource === "system") return out;
    if (typeof content === "string") {
      const text = clean(content);
      if (text) out.push(`USER: ${text}`);
      return out;
    }
    if (!Array.isArray(content)) return out;
    for (const block of content) {
      if (block?.type === "text") {
        const text = clean(block.text);
        if (text) out.push(`USER: ${text}`);
      } else if (block?.type === "tool_result" && block.is_error) {
        const text = clean(blockText(block.content));
        if (text) out.push(`[tool error] ${clip(text, 300)}`);
      }
    }
    return out;
  }

  if (record.type === "assistant" && Array.isArray(content)) {
    for (const block of content) {
      if (block?.type === "text") {
        const text = clean(block.text);
        if (text) out.push(`ASSISTANT: ${clip(text, 2000)}`);
      } else if (block?.type === "tool_use") {
        out.push(`TOOL ${block.name}: ${clip(JSON.stringify(block.input ?? {}), 300)}`);
      }
    }
  }
  return out;
}

function keepTail(entries, maxChars) {
  let fullLen = 0;
  for (let i = 0; i < entries.length; i++) fullLen += entries[i].length + (i > 0 ? 1 : 0);
  if (fullLen <= maxChars) return entries.join("\n");
  const budget = maxChars - OMITTED.length - 1;
  const kept = [];
  let size = 0;
  for (let i = entries.length - 1; i >= 0; i--) {
    const cost = entries[i].length + (kept.length ? 1 : 0);
    if (size + cost > budget) {
      if (!kept.length) kept.push(entries[i].slice(-Math.max(budget, 0)));
      break;
    }
    kept.push(entries[i]);
    size += cost;
  }
  kept.reverse();
  return [OMITTED, ...kept].join("\n");
}

function parseTailFromBuffer(buf, startOffset, lastNl, maxChars, lastEntry) {
  const revEntries = [];
  let totalLen = 0;
  let pendingLast = lastEntry;

  const pushEntry = (e) => {
    totalLen += e.length + (revEntries.length ? 1 : 0);
    revEntries.push(e);
  };

  let end = lastNl;
  while (end >= startOffset) {
    const prevNl = end > startOffset ? buf.lastIndexOf(10, end - 1) : startOffset - 1;
    const lineStart = prevNl < startOffset ? startOffset : prevNl + 1;
    if (lineStart < end) {
      const line = buf.toString("utf8", lineStart, end);
      let record;
      try {
        record = JSON.parse(line);
      } catch {
        record = null;
      }
      if (record) {
        const recEntries = entriesFor(record);
        if (recEntries.length) {
          if (pendingLast !== null) {
            if (recEntries[recEntries.length - 1] !== pendingLast) pushEntry(pendingLast);
            pendingLast = null;
          }
          for (let i = recEntries.length - 1; i >= 0; i--) pushEntry(recEntries[i]);
          if (totalLen > maxChars) break;
        }
      }
    }
    if (prevNl < startOffset) break;
    end = prevNl;
  }

  if (pendingLast !== null) pushEntry(pendingLast);
  revEntries.reverse();
  return keepTail(revEntries, maxChars);
}

// Try reading only the bytes appended after `fromByte` when the file still has a newline at `fromByte - 1`.
function readIncrementalChunk(transcriptPath, fromByte) {
  let fd;
  try {
    fd = fs.openSync(transcriptPath, "r");
    const size = fs.fstatSync(fd).size;
    if (size < fromByte) return null;
    const prev = Buffer.allocUnsafe(1);
    if (fs.readSync(fd, prev, 0, 1, fromByte - 1) !== 1 || prev[0] !== 10) return null;
    const len = size - fromByte;
    if (len === 0) return Buffer.alloc(0);
    const buf = Buffer.allocUnsafe(len);
    let offset = 0;
    while (offset < len) {
      const n = fs.readSync(fd, buf, offset, len - offset, fromByte + offset);
      if (n <= 0) break;
      offset += n;
    }
    return offset === len ? buf : buf.subarray(0, offset);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
}

const TAIL_CHUNK_START = 256 * 1024;

// When the caller only needs the tail (`fromLine <= 0` and `needLineCount === false`, e.g. `peka learn`),
// read exponentially growing chunks from EOF so a 50 MB transcript only touches ~256 KB.
function readTailDigestOnly(transcriptPath, maxChars, lastEntry) {
  let fd;
  try {
    fd = fs.openSync(transcriptPath, "r");
    const size = fs.fstatSync(fd).size;
    if (size === 0) return lastEntry ? keepTail([lastEntry], maxChars) : "";

    let windowSize = Math.min(size, TAIL_CHUNK_START);
    while (true) {
      const offset = size - windowSize;
      const buf = Buffer.allocUnsafe(windowSize);
      let read = 0;
      while (read < windowSize) {
        const n = fs.readSync(fd, buf, read, windowSize - read, offset + read);
        if (n <= 0) break;
        read += n;
      }
      const view = read === windowSize ? buf : buf.subarray(0, read);
      const lastNl = view.lastIndexOf(10);
      // If we started mid-file, skip the leading partial line by starting after the first newline.
      let startOffset = 0;
      if (offset > 0) {
        const firstNl = view.indexOf(10);
        startOffset = firstNl === -1 ? view.length : firstNl + 1;
      }
      if (lastNl >= startOffset) {
        const revEntries = [];
        let totalLen = 0;
        let pendingLast = lastEntry;
        const pushEntry = (e) => {
          totalLen += e.length + (revEntries.length ? 1 : 0);
          revEntries.push(e);
        };
        let end = lastNl;
        while (end >= startOffset) {
          const prevNl = end > startOffset ? view.lastIndexOf(10, end - 1) : startOffset - 1;
          const lineStart = prevNl < startOffset ? startOffset : prevNl + 1;
          if (lineStart < end) {
            let record;
            try {
              record = JSON.parse(view.toString("utf8", lineStart, end));
            } catch {
              record = null;
            }
            if (record) {
              const recEntries = entriesFor(record);
              if (recEntries.length) {
                if (pendingLast !== null) {
                  if (recEntries[recEntries.length - 1] !== pendingLast) pushEntry(pendingLast);
                  pendingLast = null;
                }
                for (let i = recEntries.length - 1; i >= 0; i--) pushEntry(recEntries[i]);
                if (totalLen > maxChars) break;
              }
            }
          }
          if (prevNl < startOffset) break;
          end = prevNl;
        }
        if (totalLen > maxChars || offset === 0) {
          if (pendingLast !== null) pushEntry(pendingLast);
          revEntries.reverse();
          return keepTail(revEntries, maxChars);
        }
      } else if (offset === 0) {
        return lastEntry ? keepTail([lastEntry], maxChars) : "";
      }
      windowSize = Math.min(size, windowSize * 4);
    }
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
}

export function buildDigest(
  transcriptPath,
  fromLine,
  { maxChars = 60000, lastAssistantMessage, fromByte, needLineCount = true } = {},
) {
  const last = clean(lastAssistantMessage);
  const lastEntry = last ? `ASSISTANT: ${clip(last, 2000)}` : null;

  // Tail-only fast path for callers that do not track line numbers (e.g. `peka learn`).
  if (!needLineCount && fromLine <= 0 && fromByte === undefined) {
    const text = readTailDigestOnly(transcriptPath, maxChars, lastEntry);
    if (text !== null) return { text, toLine: 0 };
    return { text: "", toLine: fromLine };
  }

  // Fast incremental path: only read bytes appended since the previous digest.
  if (typeof fromByte === "number" && fromByte > 0 && fromLine > 0) {
    const chunk = readIncrementalChunk(transcriptPath, fromByte);
    if (chunk !== null) {
      let addedLines = 0;
      let lastNl = -1;
      for (let idx = chunk.indexOf(10); idx !== -1; idx = chunk.indexOf(10, idx + 1)) {
        addedLines++;
        lastNl = idx;
      }
      const text = lastNl >= 0 ? parseTailFromBuffer(chunk, 0, lastNl, maxChars, lastEntry) : lastEntry ? keepTail([lastEntry], maxChars) : "";
      return { text, toLine: fromLine + addedLines, toByte: fromByte + (lastNl >= 0 ? lastNl + 1 : 0) };
    }
  }

  let buf;
  try {
    buf = fs.readFileSync(transcriptPath);
  } catch {
    return fromByte !== undefined ? { text: "", toLine: fromLine, toByte: 0 } : { text: "", toLine: fromLine };
  }

  // Count complete lines (ignoring a partially written trailing line) and find the start offset.
  let totalLines = 0;
  let lastNl = -1;
  let startOffset = 0;
  const targetStart = fromLine > 0 ? fromLine : 0;
  for (let idx = buf.indexOf(10); idx !== -1; idx = buf.indexOf(10, idx + 1)) {
    totalLines++;
    if (totalLines === targetStart) startOffset = idx + 1;
    lastNl = idx;
  }
  if (targetStart > totalLines) startOffset = 0;

  const text =
    lastNl >= 0 && startOffset <= lastNl
      ? parseTailFromBuffer(buf, startOffset, lastNl, maxChars, lastEntry)
      : lastEntry
        ? keepTail([lastEntry], maxChars)
        : "";
  const result = { text, toLine: totalLines };
  if (fromByte !== undefined) result.toByte = lastNl >= 0 ? lastNl + 1 : 0;
  return result;
}

export function writeDigest(d, { sessionId, cwd, text, now }) {
  const stamp = now.toISOString().replace(/[-:.TZ]/g, "");
  const file = path.join(d.digests, `${safeId(sessionId)}-${stamp}.md`);
  const header = ["# Session digest", "", `Session: ${sessionId ?? "unknown"}`, `Project: ${cwd ?? "unknown"}`, "", ""].join("\n");
  fs.mkdirSync(d.digests, { recursive: true });
  fs.writeFileSync(file, `${header}${text}\n`);
  return file;
}
