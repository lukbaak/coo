# Skills

Reusable Pi agent skills that are independent of the `coo` extension.

## docs-cleanup

The `docs-cleanup` skill reviews and cleans up repository documentation, comments, and docstrings.

Install it separately from `coo` by copying `docs-cleanup/` into your project's `.agents/skills/` or your user `~/.agents/skills/` directory, or load it for one session:

```sh
pi --skill ./skills/docs-cleanup
```

Then run `/skill:docs-cleanup [scope or constraints]` in session; omit arguments to review the whole repository.
