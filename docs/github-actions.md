# GitHub Actions

The [Verify LedgerPay workflow](../.github/workflows/ci.yml) runs on pushes, pull requests and manual dispatch. The repository is private at [alisafdar35/LedgerPay](https://github.com/alisafdar35/LedgerPay).

## What CI verifies

A GitHub-hosted Ubuntu job installs Node 22 and starts a disposable PostgreSQL 16 service. Its application migration database and destructive `_test` database are separate. Every run performs:

1. Clean lockfile installation with `npm ci`.
2. Application migrations.
3. ESLint and Prettier checks.
4. Application and test TypeScript checking.
5. Real PostgreSQL integration tests and unit tests with coverage and machine-readable Jest results.
6. Production build, including SQL migration assets.
7. Full and production-only dependency audits.

Coverage, lcov/HTML and `coverage/jest-results.json` are uploaded as a run-specific artifact retained for seven days. Upload is attempted even after a failed check when files exist. Assertions about test totals or success must come from the actual run, not merely the presence of this workflow.

Checkout, Node setup and artifact actions are pinned to verified full commit SHAs. The job has read-only repository permissions, no persisted checkout credentials, a fifteen-minute timeout and cancellation of superseded runs for the same ref. The action runtimes use Node 24; application/tests use Node 22 as required by the assessment.

The workflow uses public local-only CI database/signing values. It does not read `.env`, require repository secrets, connect to development/production databases or deploy the application. Destructive test cleanup remains restricted to the ephemeral `_test` database.

## Run and inspect

Pushes automatically start verification. To manually run the workflow after it exists on the default branch:

```sh
gh workflow run ci.yml --repo alisafdar35/LedgerPay --ref main
gh run list --repo alisafdar35/LedgerPay --workflow ci.yml
gh run watch RUN_ID --repo alisafdar35/LedgerPay --exit-status
```

Open the run's job to inspect each named check and download its coverage artifact. A failed audit or test must be investigated; do not suppress it just to obtain a green status.

## Verification record

Hosted execution is pending the initial push. This section will record the actual GitHub run and conclusion after it completes. The prepared workflow has passed local `actionlint` validation; local application verification is recorded separately in [verification.md](verification.md).
