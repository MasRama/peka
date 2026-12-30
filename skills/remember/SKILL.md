---
name: remember
description: Keep something for future sessions in PEKA, as a memory (facts, preferences, corrections) or a skill (procedures). Use when the user runs /peka:remember, asks you to remember or note something, corrects you, or teaches you how to do something.
argument-hint: <what to remember>
allowed-tools:
  - Bash(node "${CLAUDE_PLUGIN_ROOT}/scripts/peka.mjs" learn *)
  - Bash(node "${CLAUDE_PLUGIN_ROOT}/scripts/peka.mjs" archive *)
---

# Remember this

What to keep: `$ARGUMENTS`

If that is empty, use what the user just asked you to keep. If it is still unclear, ask
one short question first.

1. Run:

   ```
   node "${CLAUDE_PLUGIN_ROOT}/scripts/peka.mjs" learn --session "${CLAUDE_SESSION_ID}" --mode decide
   ```

   If `${CLAUDE_PLUGIN_ROOT}` is not expanded in your environment (e.g. Devin CLI), replace `${CLAUDE_PLUGIN_ROOT}/scripts/peka.mjs` with `<Base directory>/../../scripts/peka.mjs` (or the PEKA CLI path from the session briefing), and omit `--session "${CLAUDE_SESSION_ID}"` if `${CLAUDE_SESSION_ID}` is not expanded.

   If it says PEKA is not set up, tell the user to run `/peka:setup` and stop.
2. It prints where things go, the format and the rules. Follow it and save the memory or
   skill yourself, with the details from this conversation that the request depends on.
   Keep only what the user asked for.
3. Tell the user in one line what was saved and whether it is a memory, a skill, or both.
