# ─── NM032 S12 box-side steps (called over ssh by s12-crash-loop.sh) ───
#   -Action keep    -Round N : copy the damaged store.json (+ .bak if any) to C:\nm032\lost-rN\
#   -Action restore          : put C:\nm032\golden-store.json back, drop any .bak (app must be stopped)
# Exit 0 = done, 1 = failed (message on stderr). Never relies on $? of a SilentlyContinue call.
param(
  [Parameter(Mandatory = $true)][ValidateSet('keep', 'restore')][string]$Action,
  [int]$Round = 0
)
$ErrorActionPreference = 'Stop'
$dir = Join-Path $env:APPDATA 'sentinel-node-manager-solana'
try {
  if ($Action -eq 'keep') {
    $dst = "C:\nm032\lost-r$Round"
    New-Item -ItemType Directory -Force $dst | Out-Null
    Get-ChildItem $dir -Filter 'store.json*' | ForEach-Object { Copy-Item $_.FullName $dst -Force }
    "kept $((Get-ChildItem $dst).Count) file(s) in $dst"
  } else {
    Copy-Item 'C:\nm032\golden-store.json' (Join-Path $dir 'store.json') -Force
    $bak = Join-Path $dir 'store.json.bak'
    if (Test-Path $bak) { Remove-Item $bak -Force }
    "restored golden ($((Get-Item (Join-Path $dir 'store.json')).Length) bytes)"
  }
  exit 0
} catch {
  [Console]::Error.WriteLine("s12-box $Action failed: $($_.Exception.Message)")
  exit 1
}
