# PEKA

> Your coding agent remembers what you teach it.

PEKA is a plugin for **Claude Code** and **Devin CLI** that gives your coding agent one
memory and one skill library shared by all your projects (and across both tools). Tell it
something once and every later session knows it: your preferences, corrections, project
facts, and step-by-step procedures.

It never starts an agent on its own. Everything stays on your machine, in plain Markdown,
with git history.

- **Global memory.** One store in `~/.peka`, loaded into every session in every project.
- **Remembers on purpose.** Say "remember this" or `/peka:remember …`, and Claude files it on
  the spot, as a memory or a skill, whichever fits. By default it also does so when you
  correct it; turn that off with `auto_save`.
- **Looks back when you ask.** `/peka:review` reads the session so far and saves what you
  did not think to save.
- **Knows which project you are in.** Memories and skills can belong to a project. A
  session sees your global memories plus the current project's in full; other projects
  show up as one line each. Project skills are listed only inside their project, so the
  context stays lean as the store grows.
- **Stays small.** Files have size limits, unused skills are archived, and `/peka:curate`
  merges duplicates. Nothing is ever hard-deleted.
- **Shows what it learned.** A short weekly note (or one after every review,
  if you prefer) and `/peka:status log` list what PEKA added, changed, or archived.
- **Native.** Uses only Claude Code's own hooks, subagents, skills, and auto memory. No
  extra API keys, no external services, no network calls, no npm dependencies.

## Install

Requires Claude Code or Devin CLI (local), Node.js 18 or later (Node 22+ recommended for
Devin CLI's built-in SQLite reader), and git (optional, for history).

### Claude Code

```
/plugin marketplace add MasRama/peka
/plugin install peka@peka
```

Then, in any session:

```
/peka:setup
```

Setup shows exactly what it will change and asks before changing anything. It sets two
keys in `~/.claude/settings.json`, after writing a backup next to it:

| Key | Value | Why |
|---|---|---|
| `autoMemoryDirectory` | `~/.peka/memory` | makes Claude Code's built-in memory global instead of per project |
| `cleanupPeriodDays` | at least `365` | keeps session history around so `/peka:search` can find it |

If you already have per-project memories, setup lists them and offers to merge them into
the global memory. The originals are left in place.

Start a new session afterwards.

### Devin CLI

```bash
devin plugins install MasRama/peka
# or from a local checkout:
devin plugins install --local .
```

Then, in any Devin session:

```
/peka:setup
```

In Devin CLI, PEKA uses the same `~/.peka` store (shared with Claude Code if you use both):

- **Global memory** is injected at `SessionStart` and re-injected after compaction (`PostCompact`).
- **Global skills** link into `~/.config/devin/skills`, and **project skills** link into
  `<repo>/.devin/skills` (ignored via `.git/info/exclude`).
- **Reviews & `/peka:search`** read Devin's local `sessions.db` (and Claude transcripts if present).
- **Options** live in `~/.peka/config.json` (with `PEKA_*` environment overrides).
- **Subagent models** are set in `agents/*.md` or `agent.subagent_model` in `~/.config/devin/config.json`.

Start a new session afterwards.

## How it works

```
~/.peka/
├── memory/               one file per memory; MEMORY.md and projects/ are generated indexes
├── skills/<name>/        skills PEKA learned, linked into ~/.claude/skills/<name>
│                         (project skills: <repo>/.claude/skills/<name> instead)
├── archive/              retired skills and memories
├── state/                counters, usage, digests, logs (not in git)
└── .git                  local history, committed after every save
```

1. **Briefing.** Each session starts with a short note telling Claude its memory is
   global, to check the index before a task, and to run
   `/peka:remember` for what you teach it. The note also names the current project (the
   folder of its git repository, so worktrees count as the same project; outside git there
   is no project) and lists that project's memories.
2. **Saving.** `/peka:remember` and `/peka:skill` give Claude the location, the format and
   the rules, and Claude writes the file itself, without a subagent. A fact or preference
   becomes a memory, a procedure becomes a skill. If something similar exists, it updates
   that instead of adding a copy.
3. **Commit.** After each save PEKA rebuilds the index, links new skills (global ones into
   `~/.claude/skills`, project ones into the repository's `.claude/skills`) and commits
   `~/.peka` to its local git repository.
4. **Review, when you ask.** `/peka:review` writes a compact digest of the conversation and
   runs the `peka:reviewer` agent on it. It keeps only what a future session would get wrong
   without it, never progress notes or what was just built. It has no shell access: it can
   only read files and edit files inside `~/.peka`.
5. **Curate, when you ask.** `/peka:curate` runs the `peka:curator` agent. It merges
   overlapping skills and memories, tags project-specific ones, checks memories that mention
   local paths that no longer exist, and rewrites items over their size budget shorter.
6. **Ageing.** Skills unused for 14 days are marked stale and archived after 30, unless you
   pin them; a skill that was never used at all is archived after 10 days. For a skill tagged
   with a project, only days you actually worked on that project count, so a deploy procedure
   is not lost while its project sits idle. This is a plain check, not an agent.

### Keeping the store small

Everything PEKA saves is loaded into later sessions, so it keeps the store short:

- **Size budgets.** A memory file holds at most 2,500 characters and a skill file at most
  6,000. A write that would grow a file past that is refused with a request to rewrite it
  shorter; updates replace what changed instead of appending history. Files that are
  already too long may only shrink, and `/peka:status` and the curator report list them.
- **Unused skills go first.** A skill nobody has used is archived after 10 days (10 active
  days of its project for a project skill). Opening a skill with `cat` or running its
  scripts counts as use too. Archived items stay in `archive/` and git.
- **Context budgets.** The global skill listing (about 8,000 characters) and `MEMORY.md`
  (about 10,000 characters) load into every session. When either passes its budget, a
  session start says so at most once a week, and the next `/peka:curate` has to bring it
  back under by tagging project-only items, archiving unused skills, merging overlaps, and
  shortening descriptions.

### Projects and the index

A memory or skill belongs to a project through its frontmatter:

```yaml
metadata:
  type: feedback
  project: wajom-portal, wajom-client   # leave out for global
```

PEKA builds `memory/MEMORY.md` from the memory files: global memories first, then one
line per project pointing to `memory/projects/<project>.md`. It rebuilds the index when
a session starts, when Claude writes a memory, and after each PEKA agent, so the index
never drifts from the files; hand edits to it are overwritten. Untagged memories stay
global, so nothing changes until things are tagged. `/peka:audit` and the curator
suggest tags for items that mention a project PEKA has seen.

Skills follow the same split. Claude Code lists every skill in `~/.claude/skills` in every
session and starts shortening descriptions once that listing passes about 1% of the
context window, so PEKA links only global skills there. A skill tagged with a project is
linked into `<repo>/.claude/skills` when a session starts in that repository, and listed
in `.git/info/exclude` so it never shows up in `git status`. A skill of the repository's
own with the same name is left alone. `/peka:status` and the curator report show how big
the global listing is and flag it when it passes about 8,000 characters.

PEKA writes skills to `~/.peka` and only links them into `~/.claude/skills`, so the
reviewer and curator do not trigger permission prompts. That shortcut is
limited on purpose:

- Only PEKA's own agents (reviewer, curator) get it. When Claude in your main session
  writes a PEKA skill, you are asked as usual. Memories are saved without asking.
- A skill is saved without asking only if its frontmatter sticks to `name`,
  `description`, `when_to_use`, `argument-hint`, `metadata`, `license`, and `version`, and
  it has no `` !` `` or ```` ```! ```` command blocks. Anything else (`hooks`,
  `allowed-tools`, `shell`, `model`, `context`, ...) can make a skill run commands or
  pre-approve tools, so you are asked. Edits are judged by the file they produce.

If you already have a skill with the same name, PEKA leaves yours alone and reports the
conflict in `/peka:status`.

If Claude writes a skill straight into `~/.claude/skills` instead, PEKA notices and
suggests `/peka:audit adopt <name>`, which moves it into PEKA and leaves a link so it
keeps working. Adopted skills are pinned, so the curator never archives them. Folders
holding a `.git`, `node_modules`, or `.env` are not adopted, since PEKA's store is a git
repo.

### Commands

| Command | What it does |
|---|---|
| `/peka:setup` | first-time setup and import of old memories |
| `/peka:status` | every memory and skill PEKA has, with descriptions and usage |
| `/peka:status show <name>` | open one memory or skill in full |
| `/peka:status log [days]` | what PEKA added, changed, or archived recently, and how to undo it |
| `/peka:status pin <skill>` | never mark this skill stale or archive it (`unpin` to undo) |
| `/peka:remember <what>` | keep something now, as a memory or a skill |
| `/peka:skill <what>` | save a procedure as a reusable skill |
| `/peka:audit` | find knowledge in the wrong place and fix it |
| `/peka:audit adopt <skill>` | move a skill from `~/.claude/skills` into PEKA |
| `/peka:search <terms>` | search your past sessions in all projects (faster with ripgrep `rg` on PATH) |
| `/peka:review` | let an agent look back over this session and save what matters |
| `/peka:curate` | tidy memory and skills now |

## Privacy

- Everything lives under `~/.peka` and `~/.claude` on your machine. PEKA makes no network
  calls and the git repository has no remote.
- Session digests handed to the reviewer are stored in `~/.peka/state/digests` and removed
  after 7 days.
- The reviewer is told never to store secrets, but it reads what you said in the
  session. Look through `~/.peka/memory` now and then, and do not add a remote to
  `~/.peka` unless you are comfortable with its contents leaving your machine.

## Terms of use

PEKA is built only from features Claude Code provides for this purpose: plugins, hooks,
subagents, skills, and auto memory. It does not read or reuse your login or API
credentials, does not call any Anthropic API itself, does not start `claude -p` or the
Agent SDK, and does not share your account with another app. Agents run inside your own
Claude Code session, under the same terms as everything else you do there.

## Cost

PEKA starts no agent by itself. Saving is a few file writes by Claude in your own session.
`/peka:review` (Sonnet) and `/peka:curate` (Opus) are ordinary Claude Code subagents that
count toward your usage the same way any subagent does; pick other models in the options.
The memory index and the skill listing load into every session, which is why both have a
budget.

## Configuration

Set when you enable the plugin, and editable later in `/config`:

| Option | Default | Meaning |
|---|---|---|
| `reviewer_model` | `sonnet` | `sonnet`, `opus`, `haiku`, or `inherit` |
| `curator_model` | `opus` | `sonnet`, `opus`, `haiku`, or `inherit` |
| `auto_save` | `true` | let Claude run `/peka:remember` when you correct it or state a preference (`false` = only when you ask it to remember) |
| `auto_commit` | `true` | commit `~/.peka` after each save |
| `learning_notice` | `weekly` | `weekly`: one line a week on what PEKA saved; `each`: one line after every review; `off`, which also turns off the over-budget reminder |

On Claude Code, PEKA's agents run at medium effort, whatever effort your session uses.

Learning notices and `/peka:status log` read the git history of `~/.peka`, so they need
git and `auto_commit` on. If a commit fails, PEKA says so at the next session start; your
memories and skills are saved either way.

Environment variables:

- `PEKA_HOME`: keep the store somewhere other than `~/.peka`, then run `/peka:setup`
  again.
- `PEKA_DISABLE=1`: turn PEKA off completely for that process.

## Uninstall

```
/plugin uninstall peka@peka
```

Then, if you want Claude Code's memory back to per project:

1. Remove `autoMemoryDirectory` from `~/.claude/settings.json` (or restore the
   `settings.json.peka-backup-*` file setup created).
2. Remove the skill links PEKA created:
   `find ~/.claude/skills -maxdepth 1 -type l -lname "$HOME/.peka/*" -delete`, and the
   same in each repository's `.claude/skills` (the lines between `# PEKA:` markers in its
   `.git/info/exclude` can go too).
3. Delete `~/.peka` if you no longer want what it learned.

## Development

```
npm test
claude plugin validate .
```

## License

MIT
