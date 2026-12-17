# ─── NM032: click screen points (runs INSIDE the desktop session via task NM032Click) ───
# Reads "x,y" lines from C:\nm032\click.txt (screen pixels of the maximized app) and left-clicks
# each, 1 s apart. Used to dismiss UI that has no CLI path (first-run tour, dialogs).
$ErrorActionPreference = 'Stop'
$sig = @'
[DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
[DllImport("user32.dll")] public static extern void mouse_event(uint f, uint dx, uint dy, uint d, IntPtr e);
[DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow);
[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
'@
Add-Type -MemberDefinition $sig -Name WinClick -Namespace NM032 -ErrorAction SilentlyContinue
$app = Get-Process | Where-Object { $_.Path -like '*sentinel-node-manager-solana*' -and $_.MainWindowHandle -ne 0 } | Select-Object -First 1
if ($app) {
  [NM032.WinClick]::ShowWindowAsync($app.MainWindowHandle, 3) | Out-Null
  [NM032.WinClick]::SetForegroundWindow($app.MainWindowHandle) | Out-Null
  Start-Sleep -Seconds 3
}
foreach ($line in Get-Content C:\nm032\click.txt) {
  if ($line -notmatch '^\s*(\d+)\s*,\s*(\d+)') { continue }
  [NM032.WinClick]::SetCursorPos([int]$Matches[1], [int]$Matches[2]) | Out-Null
  [NM032.WinClick]::mouse_event(0x0002, 0, 0, 0, [IntPtr]::Zero)   # left down
  [NM032.WinClick]::mouse_event(0x0004, 0, 0, 0, [IntPtr]::Zero)   # left up
  Start-Sleep -Seconds 1
}
"clicked $((Get-Content C:\nm032\click.txt) -join ' ') at $(Get-Date -Format o)" | Out-File -Encoding ascii -Append C:\nm032\shots\shots.log
