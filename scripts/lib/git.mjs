import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

// By default git leaves new objects in the page cache, so a crash or power cut right after a
// commit can empty them and break the whole history. fsync everything this repo writes.
const DURABLE = ["-c", "core.fsync=all"];

function git(home, args) {
  return execFileSync("git", [...DURABLE, ...args], { cwd: home, stdio: ["ignore", "pipe", "pipe"] }).toString();
}

function hasIdentity(home) {
  try {
    return git(home, ["config", "user.email"]).trim() !== "";
  } catch {
    return false;
  }
}

// The PEKA repo is a private safety net: never sign, never run the user's commit hooks.
function commit(home, message) {
  const identity = hasIdentity(home) ? [] : ["-c", "user.name=PEKA", "-c", "user.email=peka@localhost"];
  git(home, [...identity, "-c", "commit.gpgsign=false", "commit", "--no-verify", "-q", "-m", message]);
}

function stageAndCommit(home, message) {
  git(home, ["add", "-A"]);
  try {
    git(home, ["diff", "--cached", "--quiet"]);
    return false;
  } catch {
    commit(home, message);
    return true;
  }
}

export function ensureRepo(home) {
  try {
    if (fs.existsSync(path.join(home, ".git"))) return true;
    fs.mkdirSync(home, { recursive: true });
    git(home, ["init", "-q"]);
    const ignore = path.join(home, ".gitignore");
    if (!fs.existsSync(ignore)) fs.writeFileSync(ignore, "state/\n");
    stageAndCommit(home, "peka: initialize");
    return true;
  } catch {
    return false;
  }
}

function reason(err) {
  const lines = String(err?.stderr || err?.message || err).split("\n").map((l) => l.trim()).filter(Boolean);
  return lines.find((l) => /^(fatal|error):/.test(l)) ?? lines[0] ?? "unknown error";
}

// Never throws. `onError` gets git's one-line reason when there was something to do and it failed.
export function autoCommit(home, message, onError = () => {}) {
  try {
    if (!fs.existsSync(path.join(home, ".git"))) return false;
    return stageAndCommit(home, message);
  } catch (err) {
    onError(reason(err));
    return false;
  }
}
