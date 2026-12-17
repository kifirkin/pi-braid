---
name: vcs-tools
description: "Use when managing version control for parallel work: creating and cleaning git worktrees, checking out a worker branch, reverting or restoring a commit, or recording changes in a readable commit format. Also names the Pijul boundary so no tool is assumed that the harness does not ship. Not for code search (code-refactoring), orchestration policy (subagent-orchestration), or release tagging (release-pipeline)."
validated: 2026-12-17
verdict: UNVALIDATED
triggers:
  - git worktree
  - create a worktree
  - worktree setup
  - vcs tools
  - version control workflow
  - revert a commit
  - surgical undo
  - pijul channel
---

# VCS Tools

Version control workflows for parallel checkouts, safe undo, and readable history.

## Detect the repository

```bash
git rev-parse --git-dir 2>/dev/null && echo "git"
ls .pijul 2>/dev/null && echo "pijul"
```

Use the installed command-line client for whichever line prints. This skill names no Pijul-specific tool because none is shipped by this package.

## Git worktrees

Use one worktree per parallel task or agent. The main workspace stays on the main branch; each task gets its own branch and checkout.

```bash
# create a task worktree
git fetch origin
git worktree add ../wt-<task> -b worker/<task> origin/main
cd ../wt-<task>

# list and inspect
git worktree list

# after merge, clean up
git worktree remove ../wt-<task>
git branch -d worker/<task>
```

Before editing, read the branch you are actually on (`git rev-parse --abbrev-ref HEAD`); a worktree created on an existing branch fails if `-b` is passed for a branch that already exists. Clean up merged worktrees promptly so stale branches and locks do not accumulate.

## Safe undo

Prefer an explicit inverse commit over rewriting shared history:

```bash
git revert --no-commit <sha>
git status
git commit -m "revert(scope): undo <what>"
```

For uncommitted work, restore only the paths you own (`git restore --staged <path>`, `git restore <path>`), then verify with `git diff` and `git status`. Never force-push a shared branch or rewrite another worker's commits without the orchestrator's explicit decision.

For Pijul repositories, use the installed `pijul` CLI and its own channel and log commands; do not assume commands from an older harness.

## Commit format

```text
type(scope): subject
```

Types: `feat`, `fix`, `docs`, `refactor`, `test`, `chore`. Subject under 50 characters, imperative mood, no trailing period. Commit only after the relevant checks pass; keep the message about the change, not the process that made it.

## Related skills

- `subagent-orchestration` - worker branches, locks, merge verification
- `code-refactoring` - structural refactors and import updates
- `release-pipeline` - tags, npm publication, install verification
