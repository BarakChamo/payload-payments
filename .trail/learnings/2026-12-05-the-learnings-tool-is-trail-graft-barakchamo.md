---
title: The learnings tool is trail; graft is its old name
author: Barakchamo
date: 2026-12-05
branch: main
cost: { minutes: 1, tokens: 915 }
id: l-7018d2c4
scope: repo
status: active
src: agent
---

## Decided
Save and look up learnings with the `trail` CLI, because graft was renamed to trail and only the `trail` binary is installed; `graft note` fails with "command not found".
## Watch out
- A session-start hook may still say "indexed by graft" and tell you to run `graft note`. That text is stale, otherwise it would match the installed tool: run the trail equivalent (`trail note`, `trail ask`, `trail check`).
- Run `trail check` before committing, pushing or opening a PR, because skipping it is how a whole session went by without it.
In the code: .trail/learnings/ holds the repo's learnings; `/graft/` in .gitignore is the old local cache.
