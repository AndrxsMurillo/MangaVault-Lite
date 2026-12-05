# Deployment guide

> ⚠️ Deploying creates AWS resources that can generate charges (see [COSTS.md](COSTS.md)).
> `infra/scripts/deploy.sh` refuses to run unless you export `MANGAVAULT_DESPLIEGUE_AUTORIZADO=si`.

The stack `mangavault-lite` creates: a Cognito user pool (Lite tier, no public sign-up, TOTP MFA
by default) with a domain, app client and `owner` group; the Lambda function `mangavault-lite-api`
with a function URL; a private library bucket; a private site bucket; a CloudFront distribution
with Origin Access Control and security headers; a log group (14 days); a budget with alerts.

## 0. Prerequisites

1. An AWS account. Do **not** use the root user: create an IAM user with MFA for administration.
2. AWS CLI v2 ≥ 2.32, signed in with temporary credentials: `aws login --profile <profile>`.
   Never create long-lived access keys for this.
3. AWS SAM CLI, Node.js 20+, Python 3 with PyYAML, Git. On Windows run the `.sh` scripts from
   Git Bash; `infra\scripts\check-tools.ps1 -Install` checks/installs the tools.
4. Pick a globally unique Cognito domain prefix (lowercase; must not contain `aws`, `amazon` or
   `cognito`) and an email for budget alerts.
5. Region: `us-east-1` is configured in `infra/samconfig.toml`.

## 1. Local checks (no AWS calls)

```powershell
powershell -ExecutionPolicy Bypass -File infra\scripts\validate.ps1
```
or, on any OS:
```bash
python3 infra/validate_template.py && (cd backend && node --test test/*.test.mjs)
```

## 2. Deploy

```bash
export MANGAVAULT_DESPLIEGUE_AUTORIZADO=si
# optional: export REQUIRE_MFA=false   (password only — not recommended)
bash infra/scripts/deploy.sh <profile> us-east-1 <domain-prefix> <alert-email>
```

The script: rejects the root account → shows the account and asks you to type `desplegar` →
runs backend tests and template validation (`sam validate --lint`) → `sam build && sam deploy`
(CloudFormation asks you to confirm the change set) → publishes the site to S3 and invalidates
CloudFront → generates `app-config.json` with public values → creates the owner user in the `owner`
group (Cognito emails a temporary password).

New AWS accounts have a Lambda concurrency quota of 10 and cannot reserve concurrency, so
`ReservedConcurrency` is 0. When *Service Quotas → AWS Lambda → Concurrent executions* shows 1,000,
redeploy with `RESERVED_CONCURRENCY=5`.

## 3. Publish the site manually (what the script does)

```bash
aws cloudformation describe-stacks --stack-name mangavault-lite --output json > salidas.json
rm -rf dist && mkdir dist && cp -r index.html css js vendor assets dist/
node infra/scripts/generate-app-config.mjs salidas.json > dist/app-config.json
aws s3 sync dist/ s3://<SiteBucketName>/ --delete
aws cloudfront create-invalidation --distribution-id <DistributionId> --paths "/*"
```

`salidas.json` and `dist/` are git-ignored. Never commit a generated `app-config.json`.

## 4. Smoke tests (use synthetic PDFs before uploading your real library)

| # | Test | Expected |
|---|---|---|
| 1 | Open the site URL signed out | Only the sign-in screen |
| 2 | Wrong password / TOTP code | Rejected |
| 3 | Sign in | Empty library; "0 B of 5 GB" |
| 4 | Upload 2 PDFs at once | Covers generated; objects under `library/<sub>/` and `state/<sub>.json`; `staging/` empty |
| 5 | Upload the same PDF with another name | Reported as duplicate |
| 6 | Download and compare `sha256sum` | Identical; original file name |
| 7 | Reuse a download URL after 6 minutes | `AccessDenied` |
| 8 | `curl -i <ApiUrl>/v1/library` without token | `401` |
| 9 | Request `state/<sub>.json` directly from S3 | `403` |
| 10 | Delete several volumes | Removed from S3; usage decreases |
| 11 | Sign out | Sign-in screen; no library data in browser storage |
| 12 | CloudWatch log group `/aws/lambda/mangavault-lite-api` | Only method, masked path, status and duration |
| 13 | Billing after 24–48 h | No unexpected charges |

## 5. Operations

- **Update the app:** repeat step 3 (and step 2 if backend or template changed).
- **Backups:** the bucket has no versioning — deletions are final. Keep your original files.
- **Emergency API stop (keeps data):**
  `aws lambda put-function-concurrency --function-name mangavault-lite-api --reserved-concurrent-executions 0`
- **Revoke all sessions:**
  `aws cognito-idp admin-user-global-sign-out --user-pool-id <id> --username <user>`

## 6. Remove everything

> ⚠️ Irreversible: deletes PDFs, covers, library state and users.

```bash
bash infra/scripts/teardown.sh <profile> us-east-1    # asks you to type: eliminar mangavault-lite
```

It empties both buckets, deletes the stack (CloudFront takes 15–30 min), removes the log group if
Lambda recreated it and lists anything left with the `mangavault-lite` prefix. Check Billing and
Cost Explorer for the next 2–3 days. The SAM artifacts bucket (`aws-sam-cli-managed-default`) can be
deleted too if you don't use SAM for anything else.
