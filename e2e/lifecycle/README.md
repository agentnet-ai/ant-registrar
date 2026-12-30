# Lifecycle propagation: cross-service validation (ANR-003)

These scripts run real `ant-registrar` and `ant-resolver-public` processes
(and ant-capsulizer's real registrar client) against **scratch** MySQL
databases on a loopback server. They are not part of `npm test`.

| Script | What it does |
|---|---|
| `harness.js` | 35 end-to-end checks plus propagation latency (immediate, burst, missed push, restart, duplicates and out-of-order events, concurrency, revocation while cached, payment fail-closed). Creates and drops `anr003_e2e_*_test`. About 5 minutes. |
| `bench.js` | Resolution overhead: the baseline resolver (`BASELINE_REF`, default `3727594`; ANR-004 used `490971a`) against the current one on the same scratch data set, including verified node resolution on a warm identity cache and the payment decision (`/v1/lifecycle/status`) with the Registrar unreachable. Creates and drops `anr004_bench_resolver_test`. |
| `db-state.js` | Read-only schema, count and checksum summary of a registrar/resolver database pair. Used before and after migrating. |
| `dev-clone-smoke.js` | Old-vs-new resolver comparison on migrated clones of the dev databases (see its header for prerequisites). |

Requirements:

- Sibling checkouts: `../ant-capsulizer`, and `ant-resolver-public` beside
  the `ant/` folder. Override with `ANR_RESOLVER_DIR` and
  `ANR_CAPSULIZER_DIR`.
- A registrar `.env` whose `DB_HOST` is loopback. The scripts refuse
  anything else.

Every child process gets a fully explicit database environment, so no
repository `.env` can redirect it. Secrets are random per run and never
printed. Output (logs, fresh results) goes to `ANR_E2E_OUT`, default
`./out/`, which is git-ignored.

`results/` holds the measurements reported for ANR-003 (2026-12-29) and the
ANR-004 runs (`anr004-*.json`). The contract they validate is
`docs/LIFECYCLE_CONTRACT.md`. Scenario I was updated in ANR-004 for mandatory
binding and principal issuance. The ANR-004 identity and registration harness
is `../identity/harness.js`.
