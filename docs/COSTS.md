# Cost estimate

Prices taken from official AWS pricing pages on **2 December 2026**, region us-east-1. AWS changes
prices and free-tier terms: recalculate with <https://calculator.aws/> for your region before deploying.

> **AWS Budgets is not a spending cap.** It sends alerts hours late and never stops a service.

## Services and prices

| Service | Use | Free allowance | Price above it |
|---|---|---|---|
| Amazon S3 Standard | PDFs + covers (≤ 5 GB), library state (KB), site (~4 MB) | none permanent for new accounts | 0.023 USD/GB-month; PUT/COPY/LIST 0.005 USD/1,000; GET 0.0004 USD/1,000 |
| Data transfer S3 → Internet | Downloads | 100 GB/month (account-wide) | ~0.09 USD/GB |
| Amazon Cognito (Lite) | 1 user, TOTP | 10,000 MAU/month | 0.0055 USD/MAU |
| AWS Lambda + function URL | API | 1 M requests + 400,000 GB-s/month | 0.20 USD/M requests |
| Amazon CloudFront (PriceClass_100) | Serves the app | 1 TB + 10 M requests/month | ≈ 0.085 USD/GB |
| CloudWatch Logs | API logs (14 days) | 5 GB/month | 0.50 USD/GB ingested |
| AWS Budgets | 1 budget, 4 email alerts | free | — |

## Scenarios (one owner)

| Scenario | Stored | Activity / month | Total / month |
|---|---|---|---|
| Minimal | 1 GB | 20 uploads, 20 downloads | ≈ 0.03 USD |
| Full library | 5 GB | 50 uploads, 100 downloads (5 GB) | ≈ 0.12 USD |
| Heavy | 5 GB | 150 GB downloaded | ≈ 4.63 USD (50 GB over the 100 GB allowance × 0.09) |

The 5 GB server-side quota caps storage at about 0.12 USD/month. Taxes not included.

## Cost risks

| Risk | Possible cost | Built-in mitigation | Extra option |
|---|---|---|---|
| Abuse of the public API URL (requests without token are rejected in ms but billed) | ~230 USD/month in a sustained worst case (1 billion requests) | Account concurrency quota; optional reserved concurrency; gross-cost alerts | CloudFront + WAF in front of the API |
| Leaked download URL | Access to one PDF for 5 minutes | Short-lived URLs, owner-only | Lower the download TTL |
| More than 100 GB/month downloaded | 0.09 USD/GB | — | — |
| Forgotten resources | < 0.20 USD/month | `teardown.sh` | — |

## Why alerts use gross cost

By default Budgets subtracts credits, so on an account with promotional credits the net cost is 0
and alerts would never fire. The template's budget excludes credits and refunds and alerts at
1 USD actual, 50 %, 100 % and forecast > 100 %.

## Sources

- <https://aws.amazon.com/s3/pricing/> · <https://aws.amazon.com/cognito/pricing/> · <https://aws.amazon.com/lambda/pricing/>
- <https://aws.amazon.com/cloudfront/pricing/> · <https://aws.amazon.com/cloudwatch/pricing/>
- <https://aws.amazon.com/aws-cost-management/aws-budgets/pricing/> · <https://aws.amazon.com/free/>
