# ─── NM032: sample app CPU per process (Q0582 proof) ───
# Every 2 s for -Seconds, prints one JSON line: total app CPU % of the whole box and the top process
# (main / gpu / renderer by command line). 100 % = both vCPUs pegged.
param([int]$Seconds = 60, [string]$Out = 'C:\nm032\cpu-sample.ndjson')
$ErrorActionPreference = 'Stop'
$cores = [Environment]::ProcessorCount
$kind = @{}
foreach ($p in Get-CimInstance Win32_Process -Filter "Name like 'Sentinel Node Manager%'") {
  $k = 'main'
  if ($p.CommandLine -match '--type=gpu-process') { $k = 'gpu' }
  elseif ($p.CommandLine -match '--type=renderer') { $k = 'renderer' }
  elseif ($p.CommandLine -match '--type=') { $k = 'helper' }
  $kind[[int]$p.ProcessId] = $k
}
$prev = @{}
foreach ($p in Get-Process | Where-Object { $kind.ContainsKey($_.Id) }) { $prev[$p.Id] = $p.TotalProcessorTime.TotalMilliseconds }
Remove-Item $Out -ErrorAction Ignore
$end = (Get-Date).AddSeconds($Seconds)
while ((Get-Date) -lt $end) {
  Start-Sleep -Seconds 2
  $row = [ordered]@{ at = (Get-Date).ToUniversalTime().ToString('o') }
  $total = 0
  foreach ($p in Get-Process | Where-Object { $kind.ContainsKey($_.Id) }) {
    $ms = $p.TotalProcessorTime.TotalMilliseconds
    $pct = [math]::Round(($ms - $prev[$p.Id]) / (2000 * $cores) * 100, 1)
    $prev[$p.Id] = $ms
    $k = $kind[$p.Id]
    $row[$k] = [math]::Round(($row[$k] + $pct), 1)
    $total += $pct
  }
  $row.total = [math]::Round($total, 1)
  ($row | ConvertTo-Json -Compress) | Out-File -Encoding ascii -Append $Out
}
