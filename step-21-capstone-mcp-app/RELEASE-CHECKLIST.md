# Release checklist

`push to main → tests → staging → your checks → you approve → production`

Before approving the `production-21` deployment in GitHub:

- [ ] `check` and `deploy-staging` are green for this commit.
- [ ] `package.json`, `src/version.ts` and `CHANGELOG.md` carry the new version.
- [ ] The 25 prompts and the oracle cases pass on staging (`NOTES.md`, `VERIFICATION.md`), with no tenant failure.
- [ ] Migrations in this release only add things, so the old code still works.
- [ ] You noted the current version ID: `npm run release:status:production`.

After:

- [ ] Sign in on production and ask "How's the stockroom doing?".
- [ ] Watch `result = "failed"` and `error_type = "database"` for an hour (`OBSERVABILITY.md`).

Roll back with `npm run release:rollback:production -- <old version id>`. A rollback does not undo migrations or data.
