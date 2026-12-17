# ─── NM032 S0 step 5: hard-kill the app, then zero store.json the way a power cut does ───
# Runs ON the box (over ssh). 1) snapshot the live store as the 6-node golden + evidence,
# 2) TerminateProcess every app PID (exact PIDs, no graceful quit = the reporter's unclean exit),
# 3) overwrite store.json with the same number of 0x00 bytes (what S12 saw: all-zero, same size),
# leaving no .bak (0.3.0 keeps none). The app is NOT restarted here.
param([int]$Expect = 6)
$ErrorActionPreference = 'Stop'
$dir = Join-Path $env:APPDATA 'sentinel-node-manager-solana'
$store = Join-Path $dir 'store.json'
$ev = 'C:\nm032\evidence\S0-v0.3.0'
New-Item -ItemType Directory -Force $ev | Out-Null

$check = node C:\nm032\s12-check-store.mjs --expect $Expect
"before kill: $check"
if ($LASTEXITCODE -ne 0) { throw "store does not hold $Expect nodes before the kill; not wiping" }
Copy-Item $store 'C:\nm032\golden-store.json' -Force
Copy-Item $store (Join-Path $ev '01-store-before-kill.json') -Force

$pids = (Get-Process | Where-Object { $_.Path -like '*sentinel-node-manager-solana*' }).Id
foreach ($p in $pids) { Stop-Process -Id $p -Force }
"hard-killed PIDs: $($pids -join ',') at $(Get-Date -Format o)"
Start-Sleep -Seconds 2
if (Get-Process | Where-Object { $_.Path -like '*sentinel-node-manager-solana*' }) { throw 'app still running after kill' }

$size = (Get-Item $store).Length
[System.IO.File]::WriteAllBytes($store, (New-Object byte[] $size))
if (Test-Path "$store.bak") { throw 'unexpected store.json.bak on 0.3.0' }
Copy-Item $store (Join-Path $ev '02-store-zeroed.json') -Force
"zeroed store.json: $size bytes of 0x00"
node C:\nm032\s12-check-store.mjs --expect $Expect
"(expected: intact=false, allZero=true)"
exit 0
