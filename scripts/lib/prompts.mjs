import fs from "node:fs";
import path from "node:path";
import { MEMORY_MAX_CHARS, SKILL_MAX_CHARS } from "./guard.mjs";
import { projectEntries } from "./memory-index.mjs";

function modelLine(model) {
  return model === "inherit"
    ? "Set its model to the same model you are running on (sonnet, opus, haiku, or fable)."
    : `Set model: "${model}".`;
}

function launch(agent, model, lead, fields, { runtime = "claude" } = {}) {
  const firstLine =
    runtime === "devin"
      ? `${lead} Launch the \`${agent}\` subagent now using \`run_subagent\` with profile: "${agent}" and is_background: false, and wait for it.`
      : `${lead} Launch the \`${agent}\` agent now with run_in_background: false and wait for it. ${modelLine(model)}`;
  return [
    firstLine,
    `Do not do this work yourself. Give it exactly this prompt:`,
    ``,
    ...fields,
    ``,
    `When it finishes, end your turn with exactly one short line saying what PEKA saved or changed, for example "PEKA: saved 1 memory, updated skill deploy-app." or "PEKA: nothing new to save." Write nothing else.`,
  ].join("\n");
}

export function reviewerInstruction({ digest, d, model, project = null, runtime = "claude" }) {
  return launch(
    "peka:reviewer",
    model,
    "PEKA review.",
    [
      `Digest: ${digest}`,
      `Project: ${project ?? "none"}`,
      `Memory dir: ${d.memory}`,
      `Skills dir: ${d.skills}`,
    ],
    { runtime },
  );
}

export function curatorInstruction({ report, d, model, lead = "PEKA maintenance is due.", runtime = "claude" }) {
  return launch(
    "peka:curator",
    model,
    lead,
    [
      `Report: ${report}`,
      `Project: none`,
      `Actions file: ${path.join(d.state, "curator-actions.json")}`,
      `Memory dir: ${d.memory}`,
      `Skills dir: ${d.skills}`,
    ],
    { runtime },
  );
}

function projectBrief(d, project, memories = null) {
  if (!project) return [];
  const entries = projectEntries(d, project, memories);
  if (!entries.length) {
    return [`Current project: ${project} (no memories yet). Tag project-specific memories with metadata.project: ${project}.`];
  }
  return [`Current project: ${project}. Its memories (read the ones that apply before working):`, ...entries];
}

function readMemoryIndex(d) {
  try {
    return fs.readFileSync(path.join(d.memory, "MEMORY.md"), "utf8").trim();
  } catch {
    return "";
  }
}

export function sessionBrief(
  d,
  project = null,
  { runtime = "claude", includeMemory = false, cliPath = null, memories = null, indexText = null, autoSave = true } = {},
) {
  const isDevin = runtime === "devin";
  const skillsPath = isDevin ? "~/.config/devin/skills" : "~/.claude/skills";
  const lines = [
    isDevin
      ? `PEKA is active. Your memory in ${d.memory} is global: every project reads and writes the same store, and its index MEMORY.md is included below.`
      : `PEKA is active. Your memory in ${d.memory} is global: every project reads and writes the same store, and its index MEMORY.md is already in your context.`,
    `- Before starting a task, scan the index for entries that apply (this project, the user's preferences, the tools involved) and read those files. Follow them without being asked.`,
    autoSave
      ? `- When the user corrects you, states a preference, teaches you how to do something, or asks you to remember something, run /peka:remember right away: it tells you where and how to save it. For a procedure they want as a skill, run /peka:skill. Do not write skills into ${skillsPath} unless the user asks for a personal skill there.`
      : `- The user turned automatic saving off (auto_save). Save something only when they ask for it to be remembered or saved: then run /peka:remember, or /peka:skill for a procedure. A correction, a preference or something they teach you is not such a request: apply it in this session, and do not run those commands or write memory files for it. Do not write skills into ${skillsPath} unless the user asks for a personal skill there.`,
    `- Project-specific memories and skills carry metadata.project: <project>. PEKA builds MEMORY.md from the memory files, so do not edit the index by hand.`,
    `- A memory can be out of date. If it conflicts with what you observe now, trust what you observe and ${autoSave ? "fix the memory" : "tell the user"}.`,
    `- Skills PEKA learned are in your skill list: global ones in every session, project ones only in their project. Use one whenever its description fits the task.`,
    ...(isDevin && cliPath ? [`- For /peka:* commands, run the PEKA CLI with: node "${cliPath}" <command>`] : []),
    ...projectBrief(d, project, memories),
  ];
  if (includeMemory) {
    const memoryContent = typeof indexText === "string" ? indexText.trim() : readMemoryIndex(d);
    if (memoryContent) lines.push("", "## Global memory index (MEMORY.md)", memoryContent);
  }
  return lines.join("\n");
}

const DECIDE = [
  `Decide where it goes:`,
  `- Memory: one fact, preference, correction or pointer that stays true for weeks ("I use pnpm", "staging is 10.0.0.5").`,
  `- Skill: a procedure, with steps, pitfalls and a way to check it worked ("how to deploy an API to staging"). Something the user taught you to do is almost always a skill.`,
  `- Both: put the steps in the skill and any fact that is useful on its own in a memory.`,
];

// What the main agent needs to save something itself, printed by `peka learn`.
export function saveGuide({ mode, d, project = null }) {
  const lead =
    mode === "decide" ? DECIDE : [`Save it as a ${mode}. If it plainly is not one, save what fits and say why.`];
  return [
    `Save it yourself now with the Write or Edit tool, not through the shell: PEKA indexes, links and commits a save when it sees one of those. Do not launch an agent.`,
    ``,
    `Memory dir: ${d.memory}`,
    `Skills dir: ${d.skills}`,
    `Project: ${project ?? "none"}`,
    ``,
    ...lead,
    ``,
    `First read any existing memory or skill that looks related (MEMORY.md is the index). If one covers this, update that file instead of adding a second one, and rewrite it so it says what is true now: no dated notes, no session history.`,
    ``,
    ...(mode === "skill"
      ? []
      : [
          `Memory: ${path.join(d.memory, "<short-kebab-name>.md")}, at most ${MEMORY_MAX_CHARS} characters`,
          ``,
          `---`,
          `name: <short-kebab-name>`,
          `description: <one short line that states the fact itself; it is the index line>`,
          `metadata:`,
          `  type: user | feedback | project | reference`,
          `  project: <project>`,
          `---`,
          ``,
          `<the fact; for feedback and project memories add **Why:** and **How to apply:** lines>`,
          ``,
        ]),
    ...(mode === "memory"
      ? []
      : [
          `Skill: ${path.join(d.skills, "<kebab-name>", "SKILL.md")}, at most ${SKILL_MAX_CHARS} characters`,
          ``,
          `---`,
          `name: <kebab-name>`,
          `description: <when to use this skill, one or two sentences>`,
          `metadata:`,
          `  project: <project>`,
          `---`,
          ``,
          `<title, when to use it, the steps that worked, the pitfalls, how to check it worked>`,
          ``,
          `Write a skill for the kind of task, not this one incident. It is guidance, never automation: no other frontmatter keys (hooks, allowed-tools, shell) and no blocks that run commands.`,
          ``,
        ]),
    `Rules:`,
    `- Keep the project line only when this matters in certain projects alone (several names separated by commas). Leave it out for anything true everywhere.`,
    `- Use absolute dates. Never store a password, token or key; store where it lives.`,
    `- Do not edit MEMORY.md or memory/projects/. PEKA builds the index, links skills and commits after each save.`,
    `- To retire a memory or skill that this replaces, run the PEKA CLI with: archive memory <name>, or archive skill <name>. It is moved to the archive, not deleted.`,
    ``,
    `Then tell the user in one line what you saved and whether it is a memory or a skill.`,
  ].join("\n");
}
