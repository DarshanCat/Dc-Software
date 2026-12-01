<!-- BEGIN:nextjs-agent-rules -->

# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

## Production Deployment, Backup & Diff Rules (MANDATORY)

1. **Preserve Current Production**: Never overwrite, force-push, or directly run ad-hoc `gcloud run deploy` replacing the active production revision (`dc-material` in `asia-south1`, project `vspl-oms-510015`). Keep existing live production features and data intact.
2. **Compare Before Deploying**: Before building or pushing any change to production, run `git fetch origin main` and compare local changes against previous production (`origin/main` and the currently live Cloud Run revision). If `origin/main` contains commits missing from your branch, reconcile/merge them first so previous production changes are never wiped out. Deploy only verified additive/new changes.
3. **Pre-Deploy Rollback Backup**: Before any production deployment or database migration, ALWAYS:
   - Tag the currently live Cloud Run container image digest in Artifact Registry (`rollback-<timestamp>-<revision>`) and record the active revision name.
   - Create an on-demand Cloud SQL backup on `vspl-oms-db` (`gcloud sql backups create`) and verify `SUCCESSFUL` status.
   - Save a rollback manifest in `backups/deployments/`.
4. **Standard Deploy & Rollback Commands**:
   - Dry-run compare check: `powershell -ExecutionPolicy Bypass -File scripts/deploy-prod.ps1 -DryRun`
   - Guarded production deploy (backup + compare + deploy): `powershell -ExecutionPolicy Bypass -File scripts/deploy-prod.ps1`
   - Instant Cloud Run traffic rollback: `powershell -ExecutionPolicy Bypass -File scripts/rollback-prod.ps1 -Revision <previous-revision>`
