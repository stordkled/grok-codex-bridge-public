## Operator commands

- `bridge.cmd deploy PLAN_ID [--dry-run] [--wait]` starts a deploy and returns `{ deployId, status: "running" }` immediately. `deploy status [DEPLOY_ID]` reads the stored record. `--wait` polls for up to 30 minutes. It never pushes.
- `bridge.cmd notify test` sends one webhook event. The sender key is not printed.
- `bridge.cmd usage [--since YYYY-MM-DD] [--project ID]` sums recorded token and cost fields, including rotated logs. Unknown adapter numbers stay null.
- `bridge.cmd archive [--dry-run] [--older-than 7d]` moves old completed and cancelled plans into `.bridge/archive`. Optional `maintenance.archiveAfterDays`, `maintenance.logMaxBytes`, and `maintenance.logKeep`.
- Deploy restart commands are detached from the daemon process tree. Their stdout and stderr are captured on the deploy record.
- `policy.autoContinue` (default enabled, maxPerTask 4, maxPerPlan 12, sameFailureLimit 2) continues review changes, independent check failures, and retryable attempt failures without waiting for the supervisor. Billing, secrets, destructive actions, paid-provider changes, and explicit human decisions stop at needs_attention. Rate limits keep the existing resume path. The `auto_continue` webhook event carries the reason and counter.
- `projects.<id>.planTemplate` supplies plan defaults. `bridge.cmd plan quick --project ID --goal TEXT [--task id: goal ...] [--depends task:dependency] [--known-failure ID] [--dry-run]` builds a plan from it. Explicit fields override the template; constraints are appended to each task goal.
- A failed independent check is `passed_with_known_failures` when every parsed node:test/TAP failure also fails at the plan base commit, or is listed in `projects.<id>.knownFailures` or the plan's `knownFailures`. New failures stay regressions. Unparsed output still fails. Known failures do not consume auto-continue. Baseline output is cached under `.bridge/check-baseline/`.
