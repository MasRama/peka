import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";

const OMITTED = "[… earlier part of the session omitted …]";
const RADIUS = 150;
const INJECTED_BLOCKS =
  /<(t3_code_instructions|runtime_info|pull_request_linking|system_info|available_skills|system_guidance|system-reminder|task-notification|local-command-caveat|local-command-stdout)\b[^>]*>[\s\S]*?<\/\1>|<rules\b[^>]*>[\s\S]*?<\/rules>/g;

let cachedSqlite = undefined;

function loadNodeSqlite() {
  if (cachedSqlite !== undefined) return cachedSqlite;
  const orig = process.emitWarning;
  process.emitWarning = (warning, ...args) => {
    const msg = typeof warning === "string" ? warning : warning?.message ?? "";
    if (msg.includes("SQLite is an experimental feature")) return;
    return orig.call(process, warning, ...args);
  };
  try {
    const req = createRequire(import.meta.url);
    cachedSqlite = req("node:sqlite").DatabaseSync ?? null;
  } catch {
    cachedSqlite = null;
  } finally {
    process.emitWarning = orig;
  }
  return cachedSqlite;
}

function sqlLiteral(value) {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return `'${String(value).replace(/'/g, "''")}'`;
}

function withDb(dbPath, fn, fallback = []) {
  if (!dbPath || !fs.existsSync(dbPath)) return fallback;
  const DatabaseSync = loadNodeSqlite();
  if (DatabaseSync) {
    let db = null;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      const query = (sql, params = []) => {
        try {
          return db.prepare(sql).all(...params);
        } catch {
          return [];
        }
      };
      return fn(query);
    } catch {
      return fallback;
    } finally {
      try {
        db?.close();
      } catch {
        // Ignore close errors.
      }
    }
  }
  // Without node:sqlite every query is a separate sqlite3 process, so callers prefer fewer, larger queries.
  const query = (sql, params = []) => {
    let idx = 0;
    const inlined = sql.replace(/\?/g, () => sqlLiteral(params[idx++]));
    try {
      const out = execFileSync("sqlite3", ["-readonly", "-json", dbPath, inlined], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 5000,
      }).trim();
      return out ? JSON.parse(out) : [];
    } catch {
      return [];
    }
  };
  query.spawnsProcess = true;
  return fn(query);
}

function queryRows(dbPath, sql, params = []) {
  return withDb(dbPath, (query) => query(sql, params), []);
}

function clip(text, max) {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function contentText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b) => b?.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("\n");
}

function cleanUserText(raw) {
  if (typeof raw !== "string") return "";
  let text = raw.replace(INJECTED_BLOCKS, "");
  const wrapped = text.match(/<user_request>([\s\S]*?)<\/user_request>/);
  if (wrapped) text = wrapped[1];
  return text.trim();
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

function snippet(text, at) {
  const start = Math.max(0, at - RADIUS);
  const end = Math.min(text.length, at + RADIUS);
  const body = text.slice(start, end).replace(/\s+/g, " ").trim();
  return `${start > 0 ? "…" : ""}${body}${end < text.length ? "…" : ""}`;
}

export function entriesForDevinMessage(msg) {
  if (!msg || typeof msg !== "object") return [];
  const out = [];
  const role = msg.role;
  const raw = contentText(msg.content);

  if (role === "user") {
    const meta = msg.metadata;
    if (meta && meta.is_user_input === false) return out;
    if (meta?.telemetry?.source && meta.telemetry.source !== "user") return out;
    const text = cleanUserText(raw);
    if (text) out.push(`USER: ${text}`);
    return out;
  }

  if (role === "assistant") {
    const text = raw.replace(INJECTED_BLOCKS, "").trim();
    if (text) out.push(`ASSISTANT: ${clip(text, 2000)}`);
    if (Array.isArray(msg.tool_calls)) {
      for (const tc of msg.tool_calls) {
        if (!tc?.name) continue;
        const args = typeof tc.arguments === "string" ? tc.arguments : JSON.stringify(tc.arguments ?? {});
        out.push(`TOOL ${tc.name}: ${clip(args, 300)}`);
      }
    }
    return out;
  }

  if (role === "tool") {
    const text = raw.trim();
    const isError =
      msg.is_error === true ||
      msg.metadata?.is_error === true ||
      /Exit code:\s*[1-9]\d*/.test(text) ||
      /^(Error:|Tool rejected:)/i.test(text);
    if (isError && text) out.push(`[tool error] ${clip(text, 300)}`);
  }
  return out;
}

export function hasDevinSession(dbPath, sessionId) {
  if (!sessionId) return false;
  const rows = queryRows(dbPath, "SELECT 1 AS ok FROM sessions WHERE id = ? LIMIT 1", [sessionId]);
  return rows.length > 0;
}

export function findLatestDevinSession(dbPath, cwd) {
  const dir = typeof cwd === "string" && cwd ? path.resolve(cwd) : null;
  return withDb(
    dbPath,
    (query) => {
      if (dir) {
        const exact = query(
          "SELECT id, working_directory FROM sessions WHERE working_directory = ? ORDER BY last_activity_at DESC LIMIT 1",
          [dir],
        );
        if (exact.length) return { id: exact[0].id, workingDirectory: exact[0].working_directory };
      }
      const latest = query("SELECT id, working_directory FROM sessions ORDER BY last_activity_at DESC LIMIT 1");
      return latest.length ? { id: latest[0].id, workingDirectory: latest[0].working_directory } : null;
    },
    null,
  );
}

// Walk only node_id / parent_node_id integers along the main chain, newest first.
// Fetching (node_id, parent_node_id) in one range scan and walking pointers in JS avoids
// thousands of recursive B-tree lookups in SQLite's CTE engine.
function mainChainNodeIds(query, sessionId, head) {
  const rows = query("SELECT node_id, parent_node_id FROM message_nodes WHERE session_id = ? ORDER BY node_id DESC", [sessionId]);
  if (!rows.length) return [];
  if (head !== null && head !== undefined) {
    const parentOf = new Map();
    for (const r of rows) {
      const nid = Number(r.node_id) || 0;
      parentOf.set(nid, r.parent_node_id === null || r.parent_node_id === undefined ? null : Number(r.parent_node_id) || 0);
    }
    const headId = Number(head) || 0;
    if (parentOf.has(headId)) {
      const chain = [];
      const seen = new Set();
      let cur = headId;
      while (cur !== null && parentOf.has(cur) && !seen.has(cur) && chain.length < MAX_CHAIN_DEPTH) {
        seen.add(cur);
        chain.push(cur);
        cur = parentOf.get(cur);
      }
      if (chain.length) return chain;
    }
  }
  return rows.map((r) => Number(r.node_id) || 0);
}

const DIGEST_CHUNK = 64;
const MAX_CHAIN_DEPTH = 10000;
const ASCII_ONLY = /^[\x00-\x7f]*$/;

function quoteIdent(name) {
  return `"${String(name).replace(/"/g, '""')}"`;
}

function hasSessionIndex(query) {
  const indexes = query("PRAGMA index_list('message_nodes')");
  for (const idx of indexes) {
    if (!idx?.name) continue;
    const cols = query(`PRAGMA index_info(${quoteIdent(idx.name)})`);
    if (cols.some((c) => Number(c.seqno) === 0 && c.name === "session_id")) return true;
  }
  return false;
}

function fetchChainChunk(query, sessionId, startId, limitDepth) {
  return query(
    `WITH RECURSIVE chain(node_id, parent_node_id, chat_message, depth) AS (
       SELECT node_id, parent_node_id, chat_message, 0
       FROM message_nodes
       WHERE session_id = ? AND node_id = ?
       UNION ALL
       SELECT m.node_id, m.parent_node_id, m.chat_message, c.depth + 1
       FROM message_nodes m
       JOIN chain c ON m.session_id = ? AND m.node_id = c.parent_node_id
       WHERE c.depth < ?
     )
     SELECT node_id, parent_node_id, chat_message FROM chain ORDER BY depth ASC`,
    [sessionId, startId, sessionId, limitDepth],
  );
}

export function buildDevinDigest(dbPath, sessionId, fromNodeId = 0, { maxChars = 60000, lastAssistantMessage } = {}) {
  const last = typeof lastAssistantMessage === "string" ? lastAssistantMessage.replace(INJECTED_BLOCKS, "").trim() : "";
  const lastEntry = last ? `ASSISTANT: ${clip(last, 2000)}` : null;

  return withDb(
    dbPath,
    (query) => {
      const sess = query("SELECT main_chain_id FROM sessions WHERE id = ? LIMIT 1", [sessionId]);
      if (!sess.length) return { text: lastEntry ?? "", toLine: fromNodeId };
      const head = sess[0].main_chain_id;

      const revEntries = [];
      let totalLen = 0;
      let pendingLast = lastEntry;
      const pushEntry = (e) => {
        totalLen += e.length + (revEntries.length ? 1 : 0);
        revEntries.push(e);
      };
      const consumeRow = (raw) => {
        let msg;
        try {
          msg = JSON.parse(raw);
        } catch {
          return false;
        }
        const recEntries = entriesForDevinMessage(msg);
        if (!recEntries.length) return false;
        if (pendingLast !== null) {
          if (recEntries[recEntries.length - 1] !== pendingLast) pushEntry(pendingLast);
          pendingLast = null;
        }
        for (let i = recEntries.length - 1; i >= 0; i--) pushEntry(recEntries[i]);
        return totalLen > maxChars;
      };

      let maxNode = 0;
      let usedChain = false;

      if (head !== null && head !== undefined) {
        let startAfter = fromNodeId;
        const headNum = Number(head) || 0;
        if (fromNodeId > headNum) {
          const allIds = mainChainNodeIds(query, sessionId, head);
          if (allIds.length) {
            for (const id of allIds) if (id > maxNode) maxNode = id;
            if (fromNodeId > maxNode) startAfter = -1;
          }
        } else {
          maxNode = headNum;
        }

        let cur = head;
        let walked = 0;
        let done = false;
        while (cur !== null && cur !== undefined && walked < MAX_CHAIN_DEPTH && !done) {
          const remaining = Math.min(DIGEST_CHUNK - 1, MAX_CHAIN_DEPTH - walked - 1);
          const chunk = fetchChainChunk(query, sessionId, cur, remaining);
          if (!chunk.length) break;
          usedChain = true;
          walked += chunk.length;

          for (const row of chunk) {
            const nid = Number(row.node_id) || 0;
            if (nid > maxNode) maxNode = nid;
            if (startAfter >= 0 && nid <= startAfter) {
              done = true;
              break;
            }
            if (consumeRow(row.chat_message)) {
              done = true;
              break;
            }
          }
          if (!done) {
            const tail = chunk[chunk.length - 1];
            cur = tail.parent_node_id;
          }
        }
      }

      if (!usedChain) {
        const rows = query("SELECT node_id, chat_message FROM message_nodes WHERE session_id = ? ORDER BY node_id DESC", [sessionId]);
        if (!rows.length) return { text: lastEntry ?? "", toLine: fromNodeId };
        maxNode = Number(rows[0].node_id) || 0;
        const startAfter = fromNodeId > maxNode ? -1 : fromNodeId;
        for (const row of rows) {
          const nid = Number(row.node_id) || 0;
          if (startAfter >= 0 && nid <= startAfter) break;
          if (consumeRow(row.chat_message)) break;
        }
      }

      if (pendingLast !== null) pushEntry(pendingLast);
      revEntries.reverse();
      return { text: keepTail(revEntries, maxChars), toLine: maxNode };
    },
    { text: lastEntry ?? "", toLine: fromNodeId },
  );
}

function isoFromTimestamp(ts) {
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return new Date(0).toISOString();
  // Handle seconds, milliseconds, or microseconds.
  const ms = n > 1e14 ? Math.floor(n / 1000) : n < 1e11 ? n * 1000 : n;
  return new Date(ms).toISOString();
}

function likeExpr(col, needle) {
  return ASCII_ONLY.test(needle) ? `${col} LIKE ? ESCAPE '\\'` : `lower(${col}) LIKE ? ESCAPE '\\'`;
}

export function searchDevinTranscripts(dbPath, terms, { project, limit = 10, minWhen = null } = {}) {
  const needles = terms.map((t) => String(t).toLowerCase()).filter(Boolean);
  if (!needles.length || limit < 1 || !dbPath || !fs.existsSync(dbPath)) return [];
  const escapeLike = (s) => `%${s.replace(/[\\%_]/g, "\\$&")}%`;
  const likeClauses = needles.map((n) => likeExpr("m.chat_message", n));
  const likeParams = needles.map(escapeLike);
  const filter = project?.toLowerCase();

  return withDb(
    dbPath,
    (query) => {
      const hits = [];
      const mainChainSets = new Map();

      const processNode = (session, row, projLabel) => {
        if (session.main_chain_id !== null && session.main_chain_id !== undefined) {
          const nid = Number(row.node_id) || 0;
          if (nid !== (Number(session.main_chain_id) || 0)) {
            let chainSet = mainChainSets.get(session.id);
            if (!chainSet) {
              chainSet = new Set(mainChainNodeIds(query, session.id, session.main_chain_id));
              mainChainSets.set(session.id, chainSet);
            }
            if (!chainSet.has(nid)) return false;
          }
        }
        let msg;
        try {
          msg = JSON.parse(row.chat_message);
        } catch {
          return false;
        }
        const entries = entriesForDevinMessage(msg);
        for (let i = entries.length - 1; i >= 0; i--) {
          const entry = entries[i];
          const lower = entry.toLowerCase();
          if (needles.every((n) => lower.includes(n))) {
            hits.push({
              project: projLabel,
              session: session.id,
              when: isoFromTimestamp(session.last_activity_at),
              snippet: snippet(entry, lower.indexOf(needles[0])),
            });
            if (hits.length >= limit) return true;
          }
        }
        return false;
      };

      // When message_nodes is indexed on session_id, scan sessions newest-first and stop as soon
      // as `limit` hits are collected or sessions become older than `minWhen`.
      // Per-session queries are only cheap in-process; with the sqlite3 CLI they would spawn one
      // process per session, so that path takes the single-pass join below.
      if (!query.spawnsProcess && hasSessionIndex(query)) {
        const sessWhere = [];
        const sessParams = [];
        if (filter) {
          const projExpr = likeExpr("working_directory", filter);
          sessWhere.push("devin".includes(filter) ? `(${projExpr} OR working_directory = '')` : projExpr);
          sessParams.push(escapeLike(filter));
        }
        const sessions = query(
          `SELECT id, working_directory, last_activity_at, main_chain_id
           FROM sessions
           ${sessWhere.length ? `WHERE ${sessWhere.join(" AND ")}` : ""}
           ORDER BY last_activity_at DESC`,
          sessParams,
        );
        const nodeSql = `SELECT node_id, chat_message FROM message_nodes m WHERE m.session_id = ? AND ${likeClauses.join(" AND ")} ORDER BY m.node_id DESC`;
        for (const s of sessions) {
          if (minWhen && isoFromTimestamp(s.last_activity_at) < minWhen) break;
          const dir = String(s.working_directory ?? "");
          const projLabel = path.basename(dir) || dir || "devin";
          if (filter && !dir.toLowerCase().includes(filter) && !projLabel.toLowerCase().includes(filter)) continue;
          const rows = query(nodeSql, [s.id, ...likeParams]);
          for (const row of rows) {
            if (processNode(s, row, projLabel)) return hits;
          }
        }
        return hits;
      }

      // Unindexed fallback: single-pass join so we scan message_nodes at most once.
      const whereParts = [...likeClauses];
      const params = [...likeParams];
      if (filter) {
        const projExpr = likeExpr("s.working_directory", filter);
        whereParts.push("devin".includes(filter) ? `(${projExpr} OR s.working_directory = '')` : projExpr);
        params.push(escapeLike(filter));
      }
      params.push(Math.max(limit * 20, 200));
      const rows = query(
        `SELECT m.session_id, m.node_id, m.chat_message, s.working_directory, s.last_activity_at, s.main_chain_id
         FROM sessions s
         ${filter ? "CROSS JOIN" : "JOIN"} message_nodes m ON m.session_id = s.id
         WHERE ${whereParts.join(" AND ")}
         ORDER BY s.last_activity_at DESC, m.node_id DESC
         LIMIT ?`,
        params,
      );
      for (const row of rows) {
        if (minWhen && isoFromTimestamp(row.last_activity_at) < minWhen) break;
        const dir = String(row.working_directory ?? "");
        const projLabel = path.basename(dir) || dir || "devin";
        if (filter && !dir.toLowerCase().includes(filter) && !projLabel.toLowerCase().includes(filter)) continue;
        const s = { id: row.session_id, last_activity_at: row.last_activity_at, main_chain_id: row.main_chain_id };
        if (processNode(s, row, projLabel)) return hits;
      }
      return hits;
    },
    [],
  );
}
