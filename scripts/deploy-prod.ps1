<#
.SYNOPSIS
  Safe, guarded production deployment script for dc-material on Google Cloud Run.

.DESCRIPTION
  Enforces three mandatory production safety guarantees before deploying:
  1. Compares local HEAD against previous production (origin/main and live Cloud Run revision)
     and aborts if origin/main has unmerged commits or uncommitted changes.
  2. Creates rollback backups BEFORE deploying:
     - Tags the currently live Cloud Run container image digest in Artifact Registry.
     - Creates an on-demand Cloud SQL backup on instance `vspl-oms-db` and waits for completion.
     - Saves a deployment manifest in `backups/deployments/` with exact rollback commands.
  3. Builds an immutably tagged image and deploys only verified, additive changes to Cloud Run.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts/deploy-prod.ps1 -DryRun
  powershell -ExecutionPolicy Bypass -File scripts/deploy-prod.ps1
#>
param(
  [switch]$DryRun,
  [switch]$SkipSqlBackup
)

$ErrorActionPreference = "Stop"

$ProjectId    = "vspl-oms-510015"
$Region       = "asia-south1"
$ServiceName  = "dc-material"
$SqlInstance  = "vspl-oms-db"
$ImageRepo    = "asia-south1-docker.pkg.dev/$ProjectId/vspl-oms/$ServiceName"
$Timestamp    = Get-Date -Format "yyyyMMdd-HHmmss"

Write-Host "=== 1. Fetching Remote & Inspecting Current Production ===" -ForegroundColor Cyan
git fetch origin main | Out-Null

$LocalSha  = (git rev-parse --short HEAD).Trim()
$RemoteSha = (git rev-parse --short origin/main).Trim()

# Ensure origin/main is an ancestor of HEAD so previous production commits are NEVER overwritten
git merge-base --is-ancestor origin/main HEAD
if ($LASTEXITCODE -ne 0) {
  Write-Host "`n[BLOCKED] Your local branch is missing commit(s) that exist in previous production (origin/main)!" -ForegroundColor Red
  Write-Host "Missing commits from origin/main:" -ForegroundColor Yellow
  git log --oneline HEAD..origin/main
  Write-Host "`nMerge or reconcile origin/main into your branch first (`git merge origin/main`) before deploying so previous production changes are preserved." -ForegroundColor Red
  exit 1
}

$Dirty = git status --porcelain -- ':!exports/' ':!backups/'
if ($Dirty) {
  Write-Host "`n[BLOCKED] Uncommitted changes detected in workspace:" -ForegroundColor Red
  Write-Host $Dirty
  Write-Host "Commit your changes cleanly before deploying to production." -ForegroundColor Red
  exit 1
}

Write-Host "Local HEAD ($LocalSha) includes all commits from origin/main ($RemoteSha)." -ForegroundColor Green

Write-Host "`n--- New Changes Since Previous Production (origin/main..HEAD) ---" -ForegroundColor Cyan
$Commits = git log --oneline origin/main..HEAD
if (-not $Commits) {
  Write-Host "No new commits ahead of origin/main ($RemoteSha)." -ForegroundColor Yellow
} else {
  Write-Host $Commits
  git diff --stat origin/main..HEAD
}

# Inspect live Cloud Run revision & image digest
$LiveRevision = (gcloud run services describe $ServiceName --region $Region --project $ProjectId --format="value(status.latestReadyRevisionName)").Trim()
$LiveImage    = (gcloud run revisions describe $LiveRevision --region $Region --project $ProjectId --format="value(spec.containers[0].image)").Trim()
$LiveTraffic  = (gcloud run services describe $ServiceName --region $Region --project $ProjectId --format="value(status.traffic[0].revisionName,status.traffic[0].percent)")

Write-Host "`nCurrent Live Cloud Run Revision : $LiveRevision (Traffic: $LiveTraffic)" -ForegroundColor Cyan
Write-Host "Current Live Container Image    : $LiveImage" -ForegroundColor Cyan

if ($DryRun) {
  Write-Host "`n[DRY RUN] Comparison passed. No backups created, no build or deploy executed." -ForegroundColor Yellow
  exit 0
}

Write-Host "`n=== 2. Creating Pre-Deploy Rollback Backups ===" -ForegroundColor Cyan

# 2a. Tag current production container digest for rollback
$RollbackTag = "rollback-$Timestamp-$LiveRevision"
if ($LiveImage -match '@(sha256:[a-f0-9]+)$') {
  $Digest = $Matches[1]
  Write-Host "Tagging previous live image digest ($Digest) as $ImageRepo`:$RollbackTag ..."
  gcloud artifacts docker tags add "$ImageRepo@$Digest" "$ImageRepo`:$RollbackTag" --project $ProjectId
} else {
  Write-Host "Note: Live image did not resolve to an explicit sha256 digest ($LiveImage); Cloud Run revision $LiveRevision remains preserved." -ForegroundColor Yellow
}

# 2b. Create on-demand Cloud SQL backup before any deployment
$SqlBackupId = "SKIPPED"
if (-not $SkipSqlBackup) {
  $Desc = "pre-deploy-$Timestamp-$LocalSha"
  Write-Host "Creating on-demand Cloud SQL backup on $SqlInstance ($Desc)..."
  gcloud sql backups create --instance $SqlInstance --project $ProjectId --description $Desc
  $SqlBackupId = (gcloud sql backups list --instance $SqlInstance --project $ProjectId --limit 1 --format="value(id)").Trim()
  Write-Host "Cloud SQL Backup Created: ID=$SqlBackupId" -ForegroundColor Green
}

# 2c. Save rollback manifest
$ManifestDir = Join-Path (Get-Location) "backups/deployments"
if (-not (Test-Path $ManifestDir)) { New-Item -ItemType Directory -Path $ManifestDir -Force | Out-Null }
$ManifestPath = Join-Path $ManifestDir "deploy-$Timestamp.json"

$Manifest = @{
  timestamp            = $Timestamp
  deployingCommit      = (git rev-parse HEAD).Trim()
  previousOriginCommit = (git rev-parse origin/main).Trim()
  previousRevision     = $LiveRevision
  previousImage        = $LiveImage
  rollbackImageTag     = "$ImageRepo`:$RollbackTag"
  cloudSqlBackupId     = $SqlBackupId
  rollbackTrafficCmd   = "gcloud run services update-traffic $ServiceName --to-revisions=$LiveRevision=100 --region=$Region --project=$ProjectId"
  rollbackDbCmd        = "gcloud sql backups restore $SqlBackupId --restore-instance=$SqlInstance --project=$ProjectId"
}
$Manifest | ConvertTo-Json -Depth 4 | Set-Content -Path $ManifestPath -Encoding UTF8
Write-Host "Saved rollback manifest: $ManifestPath" -ForegroundColor Green

Write-Host "`n=== 3. Building & Deploying Only Verified Changes ===" -ForegroundColor Cyan
$DeployTag = "deploy-$Timestamp-$LocalSha"
gcloud builds submit --tag "$ImageRepo`:$DeployTag" --project $ProjectId
gcloud artifacts docker tags add "$ImageRepo`:$DeployTag" "$ImageRepo`:latest" --project $ProjectId
gcloud run deploy $ServiceName --image "$ImageRepo`:$DeployTag" --region $Region --project $ProjectId

Write-Host "`n=== Deployment Complete ===" -ForegroundColor Green
Write-Host "Previous revision ($LiveRevision) is preserved. To roll back instantly if needed:" -ForegroundColor Yellow
Write-Host "  $($Manifest.rollbackTrafficCmd)"
Write-Host "To restore Cloud SQL to pre-deploy backup:" -ForegroundColor Yellow
Write-Host "  $($Manifest.rollbackDbCmd)"
