# Production deployment runbook (OMS + DC Software)

Production runs on Google Cloud project `vspl-oms-510015`, region `asia-south1`. Deploys are manual; merging to GitHub does not deploy.

| Service | URL | Source repo |
|---|---|---|
| `vspl-oms` (OMS API + web) | https://oms.vijayspheroidals.in | DarshanCat/VSPL-OMS (`recovery/oms-cc-pm-reconciliation`) |
| `dc-material` (DC Software) | https://dc.vijayspheroidals.in | DarshanCat/Dc-Software (`main`) |

Both use Cloud SQL `vspl-oms-db` (OMS database and `dc_material` database) and run as `vspl-oms-runner@vspl-oms-510015.iam.gserviceaccount.com`.
Sign in first: `gcloud auth login data.analyst@vijayspheroidals.com`.

## Before any deploy
1. Back up: `gcloud sql backups create --instance vspl-oms-db --project vspl-oms-510015` (one backup covers both databases).
2. Note the current revisions for rollback (`gcloud run services describe <svc> --region asia-south1`).

## OMS
Run `deploy.ps1` (builds the image, deploys). It uses `--update-env-vars/--update-secrets` so these stay set:
- Env: `VENDOR_TRIPS_ENABLED=true`, `SETUP_PLANNING_ENABLED=true` (without them Vendor Tracking and Planning & Scheduling disappear), `DC_INTEGRATION_ENABLED=true`, `DC_API_URL=https://dc.vijayspheroidals.in`.
- Secrets: `DC_API_TOKEN` <- `DC_OMS_INTEGRATION_TOKEN`, `DC_INBOUND_TOKEN` <- `OMS_DC_INBOUND_TOKEN`.

If traffic is pinned to a revision, a deploy makes a 0% revision: tag it (`update-traffic --update-tags candidate=<rev>`), test, then `update-traffic --to-latest` and remove the tag.

## DC Software
The DC repo has `deploy/cloudrun/Dockerfile` (app image), `deploy/cloudrun/Dockerfile.migrate` (migration runner) and matching `cloudbuild-app.yaml` / `cloudbuild-migrate.yaml`. The app image does not run migrations.
1. Build from a clean checkout of Dc-Software `main`:
   `gcloud builds submit . --config deploy/cloudrun/cloudbuild-app.yaml --substitutions _TAG=<tag> --region asia-south1`
   `gcloud builds submit . --config deploy/cloudrun/cloudbuild-migrate.yaml --substitutions _TAG=<tag> --region asia-south1`
2. Migrate (Cloud Run job `dc-migrate`, needs `DATABASE_URL` and `DIRECT_URL` both from secret `DC_DATABASE_URL` and the Cloud SQL attachment):
   `gcloud run jobs update dc-migrate --image <registry>/dc-migrate:<tag> ...` then `gcloud run jobs execute dc-migrate --wait`. Migrations must be additive so the running app keeps working.
3. Deploy with `--no-traffic --tag candidate`, check `/login` (200), then `update-traffic --to-latest` and remove the tag.
4. DC env/secrets for the link: `OMS_SYNC_ENABLED=true`, `OMS_API_URL=https://oms.vijayspheroidals.in`, secrets `OMS_INTEGRATION_TOKEN` <- `DC_OMS_INTEGRATION_TOKEN`, `OMS_API_TOKEN` <- `OMS_DC_INBOUND_TOKEN`.

## The DC-OMS link (v2)
Contract: `docs/dc-oms-integration-contract.md`. Token pairing:
- OMS -> DC calls send header `x-oms-token` = `DC_OMS_INTEGRATION_TOKEN` (DC `OMS_INTEGRATION_TOKEN`, OMS `DC_API_TOKEN`).
- DC -> OMS calls send header `x-dc-token` = `OMS_DC_INBOUND_TOKEN` (DC `OMS_API_TOKEN`, OMS `DC_INBOUND_TOKEN`).
Missing token -> 503, wrong -> 401. To switch the link off: set `DC_INTEGRATION_ENABLED=false` (OMS) and `OMS_SYNC_ENABLED=false` (DC); nothing is lost, the outbox keeps pending events.
Safe check (writes nothing): no token -> 401; right token + empty body -> 400 (DC) / 422 (OMS).

## Rollback
`gcloud run services update-traffic <svc> --to-revisions <previous>=100`. State on 2026-12-01: OMS `vspl-oms-00130-45k` (before link), DC `dc-material-00011-nn4` (before link). DC migrations are additive and stay in place.
