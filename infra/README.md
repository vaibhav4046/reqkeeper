# Cloud Run and Cloud SQL (written, validated, never applied)

`terraform fmt -check` and `terraform validate` pass. **No resource was ever created.**

## Expected monthly cost

About **US$11 a month**, nearly all of it the database, which runs all the time.

| Item | Per month | Source, read on 27 December 2026 |
|---|---|---|
| Cloud SQL `db-f1-micro`, London | about US$9 | [bytebase.com](https://www.bytebase.com/dbcost/cloudsql/instance/db-f1-micro/) (third party, updated 16 November 2026) |
| 10 GiB SSD | about US$1.70 (US$0.000232877 per GiB-hour) | [Google Cloud SQL pricing](https://cloud.google.com/sql/pricing), default region |
| Cloud Run, demo use | US$0 inside the free tier | [Google Cloud Run pricing](https://cloud.google.com/run/pricing) |

- Google's page showed only its default region (US$0.0105 per hour for `db-f1-micro`). Check London in the pricing calculator before you apply.
- Cloud Run free tier: 180,000 vCPU-seconds, 360,000 GiB-seconds and 2 million requests. Two containers use 2 vCPU together, so that is about 25 hours of active time a month.
- The worst case with one instance busy all month is far above the free tier, about US$130. The budget alerts, but it does not stop spending.
- Google lists US$0.01 per hour for a public IPv4 address while idle, for example on a stopped instance.
- Not priced here: Secret Manager (one secret) and Artifact Registry (one image).
- A free PostgreSQL from another provider would cost less. It would put the data outside this project and outside the delete command.

## Apply (only after you accept the cost)

```bash
cd infra
terraform init                      # set project_id and billing_account in terraform.tfvars first
terraform apply -target=google_artifact_registry_repository.images -var image=none
gcloud auth configure-docker europe-west2-docker.pkg.dev
docker build -f ../reserve-once/Dockerfile -t <image_repository>/app:v1 .. && docker push <image_repository>/app:v1
terraform apply -var image=<image_repository>/app:v1
gcloud run services proxy reserve-once --region europe-west2 --port 8200
```

## Delete everything

```bash
terraform -chdir=infra destroy
```

It asks for the same variables. The enabled APIs stay on. They cost nothing.

## Limits

- Cloud Run gives CPU only while a request runs. Readings and the resolver move while the dashboard is open.
- The simulated battery forgets its journal when the instance stops. An unknown command from before the stop then stays `UNKNOWN`. That is the safe answer.
- Terraform state holds the database password. It is local by default. Do not commit it.
