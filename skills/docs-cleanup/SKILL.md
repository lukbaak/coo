---
name: docs-cleanup
description: Review and clean up repository documentation, comments, and docstrings.
disable-model-invocation: true
---

# Docs cleanup

Review repository documentation, comments, and docstrings for accuracy and clarity, and remove content that no longer earns its place. Apply any accompanying user instructions as scope or constraints; otherwise review the whole repository.

## Boundaries

- Never change executable behavior.
- Verify documentation claims against the current repository and follow its existing conventions.
- Preserve content readers or maintainers still need, such as public API docs, legal notices, and notes explaining non-obvious decisions or constraints.
- Apply focused edits by default and summarize what changed; if the request is review-only, report findings without modifying files.

## Preferences

- Fix or remove inaccurate and outdated content, and cut low-value content (such as comments and docstrings that only restate the code).
- Keep each document focused on its audience (for example, keep internal implementation details out of user-facing docs), and consolidate overlapping explanations into one authoritative place.
- Prefer plain, concise prose. Use an enumeration only when the list is exhaustive or each item prevents a distinct mistake; otherwise state the general rule directly, and mark examples as illustrative.
