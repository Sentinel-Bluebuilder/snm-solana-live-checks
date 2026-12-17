# ─── NM032: install a given Node Manager build on the Windows test box ───
# Runs ON ddv3-acwin-w11 (over ssh) as the test user. Downloads the x64 setup, checks it
# against the release SHA256SUMS, installs silently over whatever is there (upgrade path,
# no uninstall), and (re)creates the interactive "NM032App" task used by S12 / S0.
#
# Usage: powershell -NoProfile -File C:\nm032\box-install.ps1 -Tag v0.3.0 [-Repo owner/name] [-Url <setup.exe url> -Sums <SHA256SUMS url>]
#   v0.3.0 / v0.3.1 come from the public repo; an RC passes -Url/-Sums (private draft assets
#   are fetched by Lane B to C:\nm032\rc\ and passed as file:// paths or local paths).
param(
  [Parameter(Mandatory = $true)][string]$Tag,
  [string]$Repo = 'Sentinel-Bluebuilder/sentinel-solana-node-manager',
  [string]$Url = '',
  [string]$Sums = ''
)
$ErrorActionPreference = 'Stop'
$work = 'C:\nm032\dl'
New-Item -ItemType Directory -Force $work | Out-Null

$names = @{
  'v0.3.0' = 'Sentinel-Node-Manager-0.3.0-win-x64-setup.exe'
  'v0.3.1' = 'Sentinel-Node-Manager-0.3.1-rc.1-win-x64-setup.exe'
}
if (-not $Url) {
  if (-not $names.ContainsKey($Tag)) { throw "No known asset for $Tag; pass -Url and -Sums" }
  $Url = "https://github.com/$Repo/releases/download/$Tag/$($names[$Tag])"
  $Sums = "https://github.com/$Repo/releases/download/$Tag/SHA256SUMS"
}
$exeName = Split-Path $Url -Leaf
$exe = Join-Path $work "$Tag-$exeName"
$sumsFile = Join-Path $work "$Tag-SHA256SUMS"

function Get-Asset([string]$src, [string]$dst) {
  if (Test-Path $src) { Copy-Item $src $dst -Force } else { Invoke-WebRequest -UseBasicParsing -Uri $src -OutFile $dst }
}
Get-Asset $Url $exe
Get-Asset $Sums $sumsFile

$want = (Get-Content $sumsFile | Where-Object { $_ -match [regex]::Escape($exeName) } | Select-Object -First 1)
if (-not $want) { throw "$exeName not listed in SHA256SUMS" }
$wantHash = ($want -split '\s+')[0].ToLower()
$gotHash = (Get-FileHash -Algorithm SHA256 $exe).Hash.ToLower()
if ($wantHash -ne $gotHash) { throw "SHA256 mismatch for ${exeName}: want $wantHash got $gotHash" }
Write-Output "[install] $Tag sha256 ok $gotHash"

# Close the running app by exact PID (never by image name for node.exe; this is the app exe).
Get-Process | Where-Object { $_.Path -like '*\Programs\sentinel-node-manager-solana\*' } | ForEach-Object {
  Write-Output "[install] stopping app pid $($_.Id)"
  Stop-Process -Id $_.Id -Force
}
$p = Start-Process -FilePath $exe -ArgumentList '/S' -Wait -PassThru
if ($p.ExitCode -ne 0) { throw "installer exit code $($p.ExitCode)" }

$appExe = Join-Path $env:LOCALAPPDATA 'Programs\sentinel-node-manager-solana\Sentinel Node Manager Solana.exe'
if (-not (Test-Path $appExe)) { throw "app exe not found after install: $appExe" }
$ver = (Get-Item $appExe).VersionInfo.ProductVersion
Write-Output "[install] installed $Tag -> $appExe (ProductVersion $ver)"

# Interactive task: runs in the logged-on desktop session, so the app has a window and its CLI pipe.
# (schtasks /tr mangles the quoted path with spaces → 0x80070002; use the ScheduledTasks module.)
$action = New-ScheduledTaskAction -Execute $appExe
$principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive
Register-ScheduledTask -TaskName NM032App -Action $action -Principal $principal -Force | Out-Null
Write-Output '[install] task NM032App ready (schtasks /run /tn NM032App)'
