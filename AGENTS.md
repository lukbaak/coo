# AGENTS.md

- Do not write comments or docstrings in code files; name modules, classes, functions, methods, and variables so their meaning and intent are clear without explanation, preferring a longer, descriptive name over a short, ambiguous one.
- Put only important design decisions, trade-offs, and other context that naming cannot express in `doc/development.md`, stating the choice and its reason; do not document behavior observable from reading the code or purely preferential choices.
- Split `doc/development.md` into `doc/development/<section-name>.md` sections only when the user asks; once split, keep every note in `doc/development/` (the matching section file, or a new section file when none fits) instead of `doc/development.md`.
- Do not wrap prose in Markdown paragraphs or list items; keep each paragraph or bullet on one source line.
- In prose and prompts, use an enumeration only when the list is exhaustive or each item prevents a distinct mistake; otherwise state the general rule directly, and mark examples clearly as illustrative. Write plain sentences without coined terms, double negatives, or em dashes.
- When a request is ambiguous about an irreversible state change, skip the irreversible action and report it so the caller can follow up.
- Write temporary files, scratch scripts, build artifacts, and command outputs to `.agents/tmp/` rather than `/tmp`, `/var/tmp`, or OS temp directories; create `.agents/tmp/` if missing, and prefix commands that spawn system temp files with `TMPDIR="$PWD/.agents/tmp"`.
- By default, verify changes with temporary tests or verification scripts under `.agents/tmp/` and delete them after use; only add persistent test files when the user asks for them. Test dependencies may be added as needed.
- Add a rule to `AGENTS.md` only when code or tools cannot convey it, and state each rule once.

## Prompts and tool schemas

- Because models grow more capable over time, prompts should declare only workflow rules and preferences, omitting anything a model can discover or handle well on its own.
- Because obsolete or noisy context degrades model intelligence, give each role only the rules and context it needs.
- Keep workflow rules in `prompts/*.txt`, and keep tool schemas to what the tool does and any non-obvious constraints.
- Keep role prompts focused on identity, boundaries, context, and communication contracts. Keep runtime messages to their payload plus one concise task-purpose sentence. Avoid methods, checklists, and extra next actions.
