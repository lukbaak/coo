---
name: docs-cleanup
description: Review and clean up repository documentation, comments, and docstrings.
disable-model-invocation: true
---

# Docs cleanup

Review all documentation files, comments, and docstrings in the repository for content that no longer earns its place. Examples include stale claims, duplication, and contradictions. Use arguments after the command to narrow the scope or add constraints; otherwise review the whole repository.

Check claims against the current repository and recent changes. Follow the repository's `AGENTS.md` and existing conventions. Preserve content that readers or maintainers still need, such as required API or legal documentation and comments or docstrings that explain non-obvious decisions or constraints. Do not change executable behavior.

## What to cut

Cut content that no longer earns its place. Common targets:

- Details that are stale, contradicted, obsolete, or otherwise low-value.
- Duplicated or overlapping explanations. Merge useful content into one authoritative place instead of adding another version.
- Comments and docstrings that restate code instead of adding information the code cannot express.
- Writing that adds noise rather than meaning.

## How to write

Prefer clear, plain writing:

- Use the repository's exact names and existing terminology.
- Use enumerations only when each item prevents a distinct mistake; otherwise state the general rule. When you give examples, make clear they are illustrative rather than exhaustive.
- Cut words that do no work and prefer short, everyday words.
- Make every sentence clear on first read: keep one idea per sentence, name who does what, and avoid ambiguous references.
- When a writing rule makes a sentence worse, fix the sentence another way or leave it alone.

Apply focused edits when cleanup is requested. If the request is review-only, report findings without changing files. Summarize what changed, merged, or removed.
