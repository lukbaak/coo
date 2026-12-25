---
name: docs-cleanup
description: Review and clean up repository documentation, comments, and docstrings.
disable-model-invocation: true
---

# Docs cleanup

Review repository documentation, comments, and docstrings for content that no longer earns its place. If arguments follow the command, apply them as scope or constraints for this run; otherwise review the whole repository.

Boundaries and output:

- Never change executable behavior.
- Verify documentation claims against the current repository and follow its existing conventions.
- Preserve content readers or maintainers still need, such as required API or legal notices and notes explaining non-obvious decisions or constraints.
- Apply focused edits by default and summarize what changed; if the request is review-only, report findings without modifying files.

Cleanup and writing preferences:

- Cut inaccurate, outdated, or low-value content, including comments and docstrings that only restate the code.
- Consolidate overlapping explanations into one authoritative place rather than keeping parallel copies.
- Prefer plain, concise prose, and use enumerations only when the list is exhaustive or each item prevents a distinct mistake (mark examples as illustrative rather than exhaustive).
