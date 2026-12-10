# coo

- Do not stage, unstage, or otherwise modify the Git index, create commits, or discard or stash working-tree changes (`git restore`, `git checkout`, `git reset`, `git clean`, `git stash`), unless explicitly asked; edit files directly rather than reverting via Git.
- Do not hard-wrap prose in Markdown paragraphs or list items; keep each paragraph or bullet on a single source line.
- Keep READMEs, comments, and docstrings concise and focused on current behavior, contracts, and operational requirements; do not include conversation history, rejected alternatives, or answers to one-off questions.
- Write all temporary files, scratch scripts, build artifacts, and command outputs to `./.tmp/` instead of `/tmp`, `/var/tmp`, or OS temp directories; create `./.tmp/` if missing and prefix commands that spawn system temp files with `TMPDIR="$PWD/.tmp"`.
- Add a rule to `AGENTS.md` only when code or tools cannot convey it; state each rule once.
