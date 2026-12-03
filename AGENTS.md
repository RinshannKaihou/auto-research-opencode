# Agent rules

- Verify with `make test`.
- Branches use the `cursor/` prefix.
- When Ari develops locally with opencode, branches use the `ari/` prefix.
- Sync with `main` by merge; no rebase, no force-push.
- Only push to `main`, merge PRs, tag, or release when explicitly requested by the user.
- PR body has exactly three sections: Why / Verified (commands, results, and whether run in the agent VM or in GitHub CI) / Not verified.
- Before changing compatibility or version wording, check existing decisions in `docs/evidence/*/review-response.md` (lesson from M9).

| Rule | Enforced by |
|---|---|
| Verify with `make test` | CI |
| `cursor/` branch prefix | docs only |
| `ari/` branch prefix for Ari's local opencode | docs only |
| Sync by merge; no rebase; no force-push | docs only |
| Push to `main`, merge PRs, tag, or release only when explicitly requested by the user | docs only |
| PR body sections Why / Verified / Not verified | docs only |
| Check `docs/evidence/*/review-response.md` before compatibility or version wording | docs only |

CI (`.github/workflows/ci.yml` on `main`) runs `make test` on push and pull request to `main`. It does not check the other rows. `main` currently has no branch protection enabled. A failing CI check therefore does not block merging.
