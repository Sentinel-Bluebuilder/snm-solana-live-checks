# ─── NM032: minimize the Node Manager window (runs INSIDE the desktop session via task NM032Min) ───
# A 2-vCPU box with no GPU spends most of its CPU painting the deploy UI; a minimized window stops that.
$sig = '[DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow);'
Add-Type -MemberDefinition $sig -Name Win -Namespace NM032 -ErrorAction Stop
$n = 0
Get-Process | Where-Object { $_.Path -like '*sentinel-node-manager-solana*' -and $_.MainWindowHandle -ne 0 } | ForEach-Object {
  [NM032.Win]::ShowWindowAsync($_.MainWindowHandle, 6) | Out-Null   # 6 = SW_MINIMIZE
  $n++
}
"minimized $n window(s) at $(Get-Date -Format o)" | Out-File -Encoding ascii C:\nm032\minimize.log
