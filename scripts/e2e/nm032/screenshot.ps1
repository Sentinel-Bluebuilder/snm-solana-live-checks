# ─── NM032: screenshot the desktop (runs INSIDE the desktop session via task NM032Shot) ───
# Restores the app window first (so the shot shows it), waits, captures the primary screen to
# C:\nm032\shots\<name>.png, then minimizes the app again. Name comes from C:\nm032\shot-name.txt.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
$sig = '[DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow); [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);'
Add-Type -MemberDefinition $sig -Name WinShot -Namespace NM032 -ErrorAction SilentlyContinue
$name = (Get-Content C:\nm032\shot-name.txt -ErrorAction Stop).Trim()
$app = Get-Process | Where-Object { $_.Path -like '*sentinel-node-manager-solana*' -and $_.MainWindowHandle -ne 0 } | Select-Object -First 1
# Esc closes a Start menu / flyout left open after a power cut, but it also closes the app's own
# dialogs: skip it when C:\nm032\shot-no-esc exists (dialog screenshots).
if (-not (Test-Path C:\nm032\shot-no-esc)) {
  [System.Windows.Forms.SendKeys]::SendWait('{ESC}')
  Start-Sleep -Milliseconds 500
}
if ($app) {
  [NM032.WinShot]::ShowWindowAsync($app.MainWindowHandle, 3) | Out-Null   # 3 = maximize
  [NM032.WinShot]::SetForegroundWindow($app.MainWindowHandle) | Out-Null
  Start-Sleep -Seconds 4
}
New-Item -ItemType Directory -Force C:\nm032\shots | Out-Null
$b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
$bmp = New-Object System.Drawing.Bitmap $b.Width, $b.Height
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen($b.Location, [System.Drawing.Point]::Empty, $b.Size)
$bmp.Save("C:\nm032\shots\$name.png", [System.Drawing.Imaging.ImageFormat]::Png)
$g.Dispose(); $bmp.Dispose()
# Minimize again, unless a visible-window run (Q0582 proof) put C:\nm032\keep-visible in place.
if ($app -and -not (Test-Path C:\nm032\keep-visible)) { [NM032.WinShot]::ShowWindowAsync($app.MainWindowHandle, 6) | Out-Null }
"shot $name $(Get-Date -Format o) app=$([bool]$app)" | Out-File -Encoding ascii -Append C:\nm032\shots\shots.log
