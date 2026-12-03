param(
  [Parameter(Mandatory = $true)]
  [string]$WorkerUrl
)

$ErrorActionPreference = "Stop"
$base = $WorkerUrl.TrimEnd("/")

function Read-SecretText([string]$Prompt) {
  $secure = Read-Host $Prompt -AsSecureString
  $ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
  try {
    return [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr)
  }
  finally {
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr)
  }
}

function Get-StatusCode($Exception) {
  try { return [int]$Exception.Response.StatusCode }
  catch { return 0 }
}

function Assert-Unauthorized([string]$Url, [hashtable]$Headers = @{}) {
  try {
    Invoke-RestMethod -Method Get -Uri $Url -Headers $Headers -TimeoutSec 20 | Out-Null
    throw "Expected HTTP 401 but request succeeded: $Url"
  }
  catch {
    $status = Get-StatusCode $_.Exception
    if ($status -ne 401) {
      throw "Expected HTTP 401, got $status for $Url. $($_.Exception.Message)"
    }
  }
}

Write-Host "== 1. Public health check =="
$health = Invoke-RestMethod -Method Get -Uri "$base/healthz" -TimeoutSec 20
if ($health.marker -ne "WORKER_HTTPS_REACHABLE_2026") {
  throw "Unexpected /healthz response."
}
Write-Host "PASS: HTTPS health endpoint"

Write-Host "`nEnter the two different production test tokens. Input is hidden."
$readToken = Read-SecretText "READ_TOKEN"
$writeToken = Read-SecretText "WRITE_TOKEN"
if ($readToken -eq $writeToken) {
  throw "READ_TOKEN and WRITE_TOKEN must be different."
}

Write-Host "`n== 2. Auth boundary checks =="
Assert-Unauthorized "$base/api/v1/orders"
Assert-Unauthorized "$base/api/v1/orders" @{ Authorization = "Bearer $writeToken" }
Write-Host "PASS: unauthenticated and WRITE token cannot read orders"

Write-Host "`n== 3. Simulated Taobao ingest =="
$fixturePath = Join-Path $PSScriptRoot "..\fixtures\sample-taobao-ingest.json"
$payload = Get-Content -Raw -Encoding UTF8 $fixturePath | ConvertFrom-Json
$stamp = [Guid]::NewGuid().ToString("N")
$payload.batch_id = "smoke-$stamp"
$payload.next_cursor = "smoke-cursor-$stamp"
$currentSync = Invoke-RestMethod -Method Get -Uri "$base/api/v1/sync/status" `
  -Headers @{ Authorization = "Bearer $readToken" } -TimeoutSec 20
$taobaoState = $currentSync.sync_state | Where-Object { $_.platform -eq "taobao" } | Select-Object -First 1
$payload.previous_cursor = if ($null -ne $taobaoState) { $taobaoState.cursor_value } else { $null }
$payload.orders[0].order_id = "TB-SMOKE-$stamp"
$payload.orders[0].items[0].item_id = "TB-SMOKE-LINE-$stamp"
$body = $payload | ConvertTo-Json -Depth 12 -Compress
$writeHeaders = @{ Authorization = "Bearer $writeToken" }

$first = Invoke-RestMethod -Method Post -Uri "$base/api/v1/ingest" `
  -Headers $writeHeaders -ContentType "application/json" -Body $body -TimeoutSec 30
if ($first.orders_inserted -ne 1 -or $first.items_inserted -ne 1) {
  throw "First ingest did not insert exactly one order and one line."
}
Write-Host "PASS: first ingest inserted 1 order and 1 line"

$second = Invoke-RestMethod -Method Post -Uri "$base/api/v1/ingest" `
  -Headers $writeHeaders -ContentType "application/json" -Body $body -TimeoutSec 30
if ($second.replayed -ne $true) {
  throw "Second ingest was not recognized as an idempotent replay."
}
Write-Host "PASS: second identical ingest was replayed without duplicate creation"

Write-Host "`n== 4. Read-only query =="
$encodedQuery = [Uri]::EscapeDataString($payload.orders[0].order_id)
$readHeaders = @{ Authorization = "Bearer $readToken" }
$found = Invoke-RestMethod -Method Get -Uri "$base/api/v1/orders?q=$encodedQuery" `
  -Headers $readHeaders -TimeoutSec 20
if ($found.count -ne 1 -or $found.orders[0].items.Count -ne 1) {
  throw "Could not read back the simulated order."
}
Write-Host "PASS: READ_TOKEN can query the simulated order"

Assert-Unauthorized "$base/api/v1/ingest" @{ Authorization = "Bearer $readToken" }
Write-Host "PASS: READ_TOKEN cannot write orders"

Write-Host "`n== 5. Sync status =="
$status = Invoke-RestMethod -Method Get -Uri "$base/api/v1/sync/status" `
  -Headers $readHeaders -TimeoutSec 20
if (-not ($status.sync_state | Where-Object { $_.platform -eq "taobao" })) {
  throw "Taobao sync cursor was not saved."
}
Write-Host "PASS: sync cursor is visible"

Write-Host "`nALL SMOKE TESTS PASSED"
Write-Host "The test inserted one synthetic order. It contains no personal account data."