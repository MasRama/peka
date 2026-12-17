import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

export function normalizeProject(name) {
  if (typeof name !== "string") return null;
  const cleaned = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "");
  return cleaned || null;
}

// Fast pure-FS git directory discovery (normal repos and worktrees), falling back to
// `git rev-parse` only when GIT_DIR/GIT_WORK_TREE or an unusual layout is present.
function gitPathsFromFs(cwd) {
  if (process.env.GIT_DIR || process.env.GIT_WORK_TREE) return undefined;
  let cur;
  try {
    cur = fs.realpathSync(cwd);
  } catch {
    return null;
  }
  while (true) {
    if (path.basename(cur) === ".git") return undefined;
    const dotGit = path.join(cur, ".git");
    const st = fs.lstatSync(dotGit, { throwIfNoEntry: false });
    if (st) {
      if (st.isDirectory()) {
        if (!fs.existsSync(path.join(dotGit, "HEAD"))) return undefined;
        return { common: dotGit, root: cur, exclude: path.join(dotGit, "info", "exclude") };
      }
      if (st.isFile()) {
        try {
          const text = fs.readFileSync(dotGit, "utf8");
          const m = text.match(/^gitdir:\s*(.+)$/m);
          if (!m) return undefined;
          const gitDir = fs.realpathSync(path.resolve(cur, m[1].trim()));
          let common = gitDir;
          const commondirFile = path.join(gitDir, "commondir");
          if (fs.existsSync(commondirFile)) {
            const rel = fs.readFileSync(commondirFile, "utf8").trim();
            if (rel) common = fs.realpathSync(path.resolve(gitDir, rel));
          }
          return { common, root: cur, exclude: path.join(common, "info", "exclude") };
        } catch {
          return undefined;
        }
      }
    }
    const parent = path.dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

// One git call for the common dir (the main repository, also for worktrees), the checkout
// root, and the exclude file every checkout of the repository shares.
function gitPaths(cwd) {
  const fast = gitPathsFromFs(cwd);
  if (fast !== undefined) return fast;
  try {
    const out = execFileSync(
      "git",
      ["rev-parse", "--path-format=absolute", "--git-common-dir", "--show-toplevel", "--git-path", "info/exclude"],
      { cwd, stdio: ["ignore", "pipe", "ignore"], timeout: 2000 },
    );
    const [common, root, exclude] = out.toString().trim().split("\n");
    return common && root && exclude ? { common, root, exclude } : null;
  } catch {
    return null;
  }
}

// The repository a session works in: its project (the folder of the main repository, so
// worktrees resolve to it), the checkout root, and the exclude file. Outside git, and for home
// or the filesystem root, there is none, so folders like Downloads or /tmp never turn into a
// project.
export function repoOf(cwd, { home = os.homedir() } = {}) {
  if (typeof cwd !== "string" || !cwd) return null;
  const dir = path.resolve(cwd);
  if (!fs.existsSync(dir)) return null;
  if (dir === path.resolve(home) || dir === path.parse(dir).root) return null;
  const git = gitPaths(dir);
  if (!git) return null;
  const main = path.dirname(git.common);
  if (main === path.resolve(home) || main === path.parse(main).root) return null;
  const project = normalizeProject(path.basename(main));
  return project ? { project, root: git.root, exclude: git.exclude } : null;
}

export function projectOf(cwd, options) {
  return repoOf(cwd, options)?.project ?? null;
}
