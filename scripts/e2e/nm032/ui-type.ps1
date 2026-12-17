# ─── NM032: type into an app field (runs INSIDE the desktop session via task NM032Type) ───
# Reads C:\nm032\type.json: [{ "x":316, "y":251, "text":"nmadmin" } | { "x":..,"y":..,"fixture":"hosts.h1.password" }, ...]
# For each entry: click (x,y), select all, paste the value through the clipboard, clear the clipboard.
# Values named by "fixture" are read from C:\nm032\fixture.json here, so secrets never travel on a command line.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
$sig = @'
[DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
[DllImport("user32.dll")] public static extern void mouse_event(uint f, uint dx, uint dy, uint d, IntPtr e);
'@
Add-Type -MemberDefinition $sig -Name WinType -Namespace NM032 -ErrorAction SilentlyContinue
$fixture = Get-Content C:\nm032\fixture.json -Raw | ConvertFrom-Json
$entries = Get-Content C:\nm032\type.json -Raw | ConvertFrom-Json
foreach ($e in $entries) {
  $value = $e.text
  if ($e.fixture) {
    $value = $fixture
    foreach ($part in $e.fixture.Split('.')) { $value = $value.$part }
  }
  if ($null -eq $value) { throw "no value for entry at $($e.x),$($e.y)" }
  # x = 0 types into whatever has focus (e.g. the file name box of a native Open dialog).
  if ([int]$e.x -gt 0) {
    [NM032.WinType]::SetCursorPos([int]$e.x, [int]$e.y) | Out-Null
    [NM032.WinType]::mouse_event(0x0002, 0, 0, 0, [IntPtr]::Zero)
    [NM032.WinType]::mouse_event(0x0004, 0, 0, 0, [IntPtr]::Zero)
    Start-Sleep -Milliseconds 400
  }
  [System.Windows.Forms.SendKeys]::SendWait('^a')
  [System.Windows.Forms.Clipboard]::SetText([string]$value)
  [System.Windows.Forms.SendKeys]::SendWait('^v')
  Start-Sleep -Milliseconds 300
  [System.Windows.Forms.Clipboard]::Clear()
  if ($e.enter) { [System.Windows.Forms.SendKeys]::SendWait('{ENTER}'); Start-Sleep -Milliseconds 800 }
  $label = if ($e.fixture) { "<$($e.fixture)>" } else { $e.text }
  "typed $label at $($e.x),$($e.y) $(Get-Date -Format o)" | Out-File -Encoding ascii -Append C:\nm032\shots\shots.log
}
