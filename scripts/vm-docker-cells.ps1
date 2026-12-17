# Docker Desktop cells for #28b on a Windows VM (run as an interactive user, Docker Desktop installed).
# Drives the packaged app through its CLI server; prints one `PASS|FAIL docker.<cell> <detail>` line per cell.
# Usage: powershell -File vm-docker-cells.ps1 -AppDir C:\ddv\nm\win-unpacked -Cli C:\ddv\dl\snm-cli.js -Out C:\ddv\dl\docker-cells.out
param([string]$AppDir, [string]$Cli, [string]$Out)
$ErrorActionPreference = 'Continue'
$dk = 'C:\Program Files\Docker\Docker\resources\bin\docker.exe'
$exe = Join-Path $AppDir 'snm.exe'
"" | Set-Content $Out

# ─── helpers ───
function Say($s) { Add-Content $Out $s; Write-Host $s }
function Dk { & $dk @args 2>&1 | Out-String }
function DockerUp { $null = & $dk info --format '{{.ServerVersion}}' 2>$null; return ($LASTEXITCODE -eq 0) }
function DdProc { @(Get-Process 'Docker Desktop', 'com.docker.backend' -ErrorAction SilentlyContinue).Count }
function WaitFor($sb, $sec) { $t = [DateTime]::Now.AddSeconds($sec); while ([DateTime]::Now -lt $t) { if (& $sb) { return $true }; Start-Sleep 3 }; return $false }
function Nm($cmd) { (& node $Cli -e $cmd 2>$null | Out-String).Trim() }

# ─── app up with CLI server ───
$env:SNM_AUTO_START_CLI = '1'
$env:SNM_AUTO_START_CLI_TOKEN = 'i-understand-this-opens-a-local-control-channel'
Get-Process 'snm' -ErrorAction SilentlyContinue | Stop-Process -Force
Start-Process $exe
$ep = Join-Path $env:APPDATA 'sentinel-node-manager-solana\cli-endpoint.json'
if (-not (WaitFor { (Test-Path $ep) -and ((Nm 'docker.overview') -match 'reachable|containers') } 120)) { Say 'FAIL docker.* app CLI never came up'; exit 1 }

if (-not (DockerUp)) {
  Start-Process 'C:\Program Files\Docker\Docker\Docker Desktop.exe'
  $null = WaitFor { DockerUp } 420
}
if (-not (DockerUp)) { Say 'FAIL docker.* docker not up at begin'; exit 1 }
$null = Dk pull alpine
$null = Dk rm -f ddvtest-ctl ddvtest-other sentinel-sol-ddvtest

# ─── docker.overview (+ control: an extra container must move the count) ───
$o1 = Nm 'docker.overview'
$t1 = [regex]::Match($o1, '"total"\s*:\s*(\d+)').Groups[1].Value
$null = Dk create --name ddvtest-ctl alpine true
$o2 = Nm 'docker.overview'
$t2 = [regex]::Match($o2, '"total"\s*:\s*(\d+)').Groups[1].Value
$real = (Dk ps -a -q | Measure-Object -Line).Lines
if ($o1 -match '"reachable"\s*:\s*true' -and $t1 -ne '' -and $t2 -ne '' -and ([int]$t2 -eq [int]$t1 + 1) -and ([int]$t2 -eq $real)) { Say "PASS docker.overview total $t1 -> $t2 (+1 after control create; docker ps -a=$real)" } else { Say "FAIL docker.overview t1=$t1 t2=$t2 real=$real" }
$null = Dk rm -f ddvtest-ctl

# ─── docker.stopAllSentinel (control: non-sentinel container must stay running) ───
$null = Dk run -d --name sentinel-sol-ddvtest alpine sleep 600
$null = Dk run -d --name ddvtest-other alpine sleep 600
$b1 = (Dk inspect -f '{{.State.Running}}' sentinel-sol-ddvtest).Trim()
$b2 = (Dk inspect -f '{{.State.Running}}' ddvtest-other).Trim()
$r = Nm 'docker.stopAllSentinel'
$a1 = (Dk inspect -f '{{.State.Running}}' sentinel-sol-ddvtest).Trim()
$a2 = (Dk inspect -f '{{.State.Running}}' ddvtest-other).Trim()
if ($b1 -eq 'true' -and $b2 -eq 'true' -and $a1 -eq 'false' -and $a2 -eq 'true' -and $r -match '"stopped"\s*:\s*[1-9]') { Say "PASS docker.stopAllSentinel sentinel running $b1 -> $a1, non-sentinel $b2 -> $a2 ($r)" } else { Say "FAIL docker.stopAllSentinel before=$b1/$b2 after=$a1/$a2 out=$r" }
$null = Dk rm -f sentinel-sol-ddvtest ddvtest-other

# ─── docker.prune (control: dangling image exists before, none after) ───
$pc = (Dk run -d alpine true).Trim()
$null = Dk wait $pc
$null = Dk commit $pc
$null = Dk tag alpine:latest ddvprune:t
$null = Dk rm $pc
$d1 = (Dk images -f dangling=true -q | Measure-Object -Line).Lines
$r = Nm 'docker.prune'
$d2 = (Dk images -f dangling=true -q | Measure-Object -Line).Lines
$kept = (Dk images -q ddvprune:t).Trim()
if ($d1 -ge 1 -and $d2 -eq 0 -and $kept -ne '' -and $r -match '"removed"\s*:\s*[1-9]') { Say "PASS docker.prune dangling $d1 -> $d2, tagged image kept ($r)" } else { Say "FAIL docker.prune d1=$d1 d2=$d2 kept=$kept out=$r" }
$null = Dk rmi -f ddvprune:t

# ─── docker.quit (control: running before, gone after) ───
$p0 = DdProc
$r = Nm 'docker.quit'
$gone = WaitFor { (DdProc) -eq 0 -and -not (DockerUp) } 240
if ($p0 -gt 0 -and $gone -and $r -match '"quit"\s*:\s*true') { Say "PASS docker.quit processes $p0 -> $(DdProc), engine down ($r)" } else { Say "FAIL docker.quit before=$p0 gone=$gone procs=$(DdProc) up=$(DockerUp) names=$((Get-Process 'Docker Desktop', 'com.docker.backend' -ErrorAction SilentlyContinue).Name -join ',') out=$r" }

# ─── docker.start (control: absent before, engine back after) ───
# Precondition by OS kill, so this cell does not depend on docker.quit working.
for ($k = 0; $k -lt 4 -and ((DdProc) -gt 0 -or (DockerUp)); $k++) {
  Get-Process 'Docker Desktop', 'com.docker.backend', 'com.docker.build', 'docker-desktop', 'docker-agent' -ErrorAction SilentlyContinue | Stop-Process -Force
  & wsl.exe --shutdown 2>$null
  Start-Sleep 8
}
$null = WaitFor { (DdProc) -eq 0 -and -not (DockerUp) } 120
$p0 = DdProc; $u0 = DockerUp
$r = Nm 'docker.start'
$up = WaitFor { DockerUp } 420
if ($p0 -eq 0 -and -not $u0 -and $up -and $r -match '"started"\s*:\s*true') { Say "PASS docker.start absent (procs $p0, engine $u0) -> engine up ($r)" } else { Say "FAIL docker.start before=$p0/$u0 up=$up out=$r" }

# ─── docker.forceQuit (control: running before, gone after) ───
$p0 = DdProc
$r = Nm 'docker.forceQuit'
$gone = WaitFor { (DdProc) -eq 0 -and -not (DockerUp) } 120
if ($p0 -gt 0 -and $gone -and $r -match '"quit"\s*:\s*true') { Say "PASS docker.forceQuit processes $p0 -> $(DdProc), engine down" } else { Say "FAIL docker.forceQuit before=$p0 gone=$gone out=$($r.Substring(0,[Math]::Min(300,$r.Length)))" }

# ─── leave the VM with Docker running ───
$null = Nm 'docker.start'
Say 'DONE'
