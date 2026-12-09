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

## Initial hosted verification record

Verified **2026-12-10 (Asia/Karachi)**: the [passing hosted run](https://github.com/alisafdar35/LedgerPay/actions/runs/48397483412) completed successfully for commit `3eec83281f94f595a65361effff08993ee0955df` in the private repository. The job completed in **1 minute 19 seconds**, including service startup and cleanup.

Actual hosted runtime: **Ubuntu 26.04.1**, Node **22.23.5**, npm **10.9.9**, PostgreSQL **16.16**. All named checks passed: lockfile installation, migrations, lint, formatting, source/test types, coverage tests, production build, both dependency audits and artifact upload. Both audits reported **0 vulnerabilities**.

Downloaded artifact `coverage-48397483412-1` and independently parsed its results:

| Hosted evidence       | Actual result                                                                 |
| --------------------- | ----------------------------------------------------------------------------- |
| Jest                  | **109 passed, 0 failed, 0 skipped; 7 suites**                                 |
| Line coverage         | **98.56%** (481/488)                                                          |
| Statement coverage    | **97.88%** (508/519)                                                          |
| Function coverage     | **97.64%** (83/85)                                                            |
| Branch coverage       | **95.31%** (224/235)                                                          |
| Coverage/test reports | Artifact upload and authenticated download succeeded; retention is seven days |

The workflow also passed local **actionlint 1.7.12**. No application fix was required to make the first hosted run pass. Local application, Docker and Postman results remain in [verification.md](verification.md). This record identifies the verified application commit; later documentation-only commits trigger the same workflow automatically. GitHub Actions does not constitute production deployment, load testing or human financial/security certification.

## Hosted desktop/client follow-up

The [desktop/client follow-up](final-recheck.md) expands the suite to **117 tests**, nine suites. Its [hosted run](https://github.com/alisafdar35/LedgerPay/actions/runs/48427135953) passed every check for commit `95f22c67ae77af537e8ce08ab7c6b99fa6cd175c`. Downloaded artifact `coverage-48427135953-1` independently confirms **117 passed, 0 failed, 0 skipped** and coverage **98.56% lines, 98.07% statements, 97.64% functions, 95.74% branches**. No backend financial source change was needed. The **109-test** artifact above remains the historical result for its explicit earlier commit. Current runs are visible on the [workflow page](https://github.com/alisafdar35/LedgerPay/actions/workflows/ci.yml).
