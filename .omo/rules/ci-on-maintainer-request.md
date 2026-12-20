---
alwaysApply: true
description: Oh My Rigel only - CI checks are run exclusively when the maintainer explicitly orders it; otherwise skip CI and merge to v2-mirror without waiting for or reporting CI.
---

# CI is opt-in, ordered by the maintainer

This rule applies **only to this repository** (`GaboEI/oh-my-rigel`). It does not apply to any other project.

CI is not a default gate here. Run, re-run, wait for, or report GitHub Actions CI **only** when the maintainer explicitly says so in the current session (for example "pasa el CI"). If the maintainer does not say so, **skip CI entirely**.

Mandatory behavior when CI is not ordered:

- Do not run `gh run`, `gh pr checks`, `gh run view`, `gh run rerun`, or any equivalent CI inspection.
- Do not start watchers, background shells, or subagents whose purpose is waiting for CI results.
- Do not add CI verification as a todo, a blocking condition, or a reason to delay a merge.
- Merge directly to `v2-mirror` once local verification is done.
- Do not treat a red or pending CI run as a blocker and do not try to repair it unless asked.
- Add `[skip ci]` to the commit message when pushing under this rule, so the push itself does not start workflows.

Local verification is **not** waived: tests, typecheck and freshness checks still run locally before a commit. This rule concerns the remote CI pipeline only.

When the maintainer explicitly orders CI, run it in full, report the concrete result, and resume the default opt-in behavior afterwards.
