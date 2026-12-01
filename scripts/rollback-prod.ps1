<#
.SYNOPSIS
  Instant rollback helper for dc-material Cloud Run service and Cloud SQL guidance.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts/rollback-prod.ps1
  powershell -ExecutionPolicy Bypass -File scripts/rollback-prod.ps1 -Revision dc-material-00013-jvh
#>
param(
  [string]$Revision
)

$ErrorActionPreference = "Stop"

$ProjectId   = "vspl-oms-510015"
$Region      = "asia-south1"
$ServiceName = "dc-material"
$SqlInstance = "vspl-oms-db"

Write-Host "=== Recent Cloud Run Revisions ===" -ForegroundColor Cyan
gcloud run revisions list --service $ServiceName --region $Region --project $ProjectId --limit 8 --format="table(metadata.name,status.conditions[0].status,metadata.creationTimestamp)"

if (-not $Revision) {
  $ManifestDir = Join-Path (Get-Location) "backups/deployments"
  if (Test-Path $ManifestDir) {
    $Latest = Get-ChildItem -Path $ManifestDir -Filter "deploy-*.json" | Sort-Object LastWriteTime -Descending | Select-Object -First 1
    if ($Latest) {
      $Data = Get-Content $Latest.FullName | ConvertFrom-Json
      Write-Host "`nLatest deployment manifest ($($Latest.Name)):" -ForegroundColor Yellow
      Write-Host "  Previous Revision : $($Data.previousRevision)"
      Write-Host "  Cloud SQL Backup  : $($Data.cloudSqlBackupId)"
      Write-Host "  Traffic Rollback  : $($Data.rollbackTrafficCmd)"
      Write-Host "  Database Restore  : $($Data.rollbackDbCmd)"
    }
  }
  Write-Host "`nRe-run with -Revision <revision-name> to shift 100% traffic immediately." -ForegroundColor Yellow
  exit 0
}

Write-Host "`nShifting 100% traffic of $ServiceName to revision $Revision..." -ForegroundColor Yellow
gcloud run services update-traffic $ServiceName --to-revisions="$Revision=100" --region $Region --project $ProjectId
Write-Host "Rollback complete! Traffic is now served 100% by $Revision." -ForegroundColor Green

Write-Host "`nRecent Cloud SQL Backups (for reference, not modified):" -ForegroundColor Cyan
gcloud sql backups list --instance $SqlInstance --project $ProjectId --limit 5
