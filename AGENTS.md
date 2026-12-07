# coo

- Do not stage, unstage, or otherwise modify the Git index, and do not create commits, unless explicitly asked.
- Run only read-only commands against production systems unless the user approves the exact mutation.
- Write each Markdown paragraph or bullet on a single source line.
- Keep READMEs, comments, and docstrings concise and focused on current behavior, contracts, and operational requirements; do not include conversation history, rejected alternatives, or answers to one-off questions.
- Add a rule to `AGENTS.md` only when code or tools cannot convey it; state each rule once.

## Prompting

- Treat `prompts/*.txt` as behavioral contracts: keep the Lead, Worker, and Verifier roles distinct and describe what each agent decides, does, and reports.
- State responsibilities, boundaries, workflow, and completion conditions in plain operational language; avoid internal jargon, unexplained temporal terms, and unnecessary exhaustive lists.
- Do not over-prescribe implementation details or verification commands. Set the outcome and constraints, then leave implementation, check selection, and localized improvements to the responsible agent.
