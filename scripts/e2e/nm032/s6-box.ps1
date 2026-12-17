# ─── NM032 S6: damaged store.json → restored from .bak, damaged file kept aside ───
# Runs ON the Win11 box over ssh. Stops the app (exact PIDs), keeps an evidence copy of the good store,
# truncates store.json to its first half (mid-JSON), leaves store.json.bak untouched, starts the app via
# NM032App and reports: store parses with -Expect nodes, a damaged copy exists beside it, app.log lines.
param([int]$Expect = 5, [string]$Tag = 'rc8')
$ErrorActionPreference = 'Stop'
$dir = Join-Path $env:APPDATA 'sentinel-node-manager-solana'
$store = Join-Path $dir 'store.json'
$ev = "C:\nm032\evidence\S6-$Tag"
New-Item -ItemType Directory -Force $ev | Out-Null

$pids = (Get-Process | Where-Object { $_.Path -like '*sentinel-node-manager-solana*' }).Id
foreach ($p in $pids) { Stop-Process -Id $p -Force }
"stopped app PIDs: $($pids -join ',')"
Start-Sleep -Seconds 3
"before: $(node C:\nm032\s12-check-store.mjs --expect $Expect)"
Copy-Item $store (Join-Path $ev '01-store-good.json') -Force

$bytes = [System.IO.File]::ReadAllBytes($store)
$half = [int]($bytes.Length / 2)
[System.IO.File]::WriteAllBytes($store, $bytes[0..($half - 1)])
Copy-Item $store (Join-Path $ev '02-store-truncated.json') -Force
"truncated store.json: $($bytes.Length) -> $half bytes"
"after truncate: $(node C:\nm032\s12-check-store.mjs --expect $Expect)"

$log = Join-Path $dir 'logs\app.log'
$n0 = (Get-Content $log).Count
Start-ScheduledTask NM032App
for ($i = 0; $i -lt 40; $i++) { Start-Sleep 5; if ((node C:\nm032\s12-pipe-check.mjs 2>$null) -eq 'ok') { break } }
Start-Sleep -Seconds 10
"after reopen: $(node C:\nm032\s12-check-store.mjs --expect $Expect)"
'damaged copies beside the store:'
Get-ChildItem $dir -Filter 'store.json*' | Select-Object Name, Length | Format-Table -AutoSize | Out-String -Width 120
'new app.log lines:'
Get-Content $log | Select-Object -Skip $n0 | ForEach-Object { $_.Substring(0, [Math]::Min(240, $_.Length)) }
exit 0
