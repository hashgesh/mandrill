# Installs, updates and uninstalls the Windows installer in release/ as a user's computer would, over an older release too.
# For a throwaway machine (.github/workflows/desktop.yml): it replaces and removes an installed Mandrill.
param([string]$Old)
$ErrorActionPreference = "Stop"
$home_ = "$env:LOCALAPPDATA\Programs\Mandrill"
$new = (Get-ChildItem "$PSScriptRoot\release\Mandrill-Setup-*.exe" | Select-Object -First 1).FullName
$version = (Get-Content "$PSScriptRoot\..\package.json" | ConvertFrom-Json).version

function Entry { Get-ItemProperty HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\* | Where-Object DisplayName -like "Mandrill*" }
function Check($what, $ok) { if (!$ok) { throw "failed: $what" }; Write-Host "ok: $what" }
function Finish($file, $arguments, $what) {
  $watch = [Diagnostics.Stopwatch]::StartNew()
  $p = Start-Process $file $arguments -PassThru
  if (!$p.WaitForExit(180000)) { $p.Kill(); throw "failed: $what did not end" }
  Write-Host "$what ended with $($p.ExitCode) after $([int]$watch.Elapsed.TotalSeconds)s"
  return $p.ExitCode
}
function StartApp { Start-Process "$home_\Mandrill.exe"; Start-Sleep 6; Check "the app runs" (Get-Process Mandrill -ErrorAction SilentlyContinue) }

if ($Old) {
  Check "the older release installs" ((Finish $Old "/S" "older install") -eq 0)
  $home_ = Split-Path ((Entry).UninstallString -split '"')[1]
  StartApp
}
Check "it installs, over what is there" ((Finish $new "--updated /S" "install") -eq 0)
$home_ = Split-Path ((Entry).UninstallString -split '"')[1]
Check "one entry in the list of apps, with this version" (@(Entry).Count -eq 1 -and (Entry).DisplayVersion -eq $version)
Check "nothing of the older version is left" ((Test-Path "$home_\resources\app.asar") -and !(Test-Path "$home_\resources\app"))
$env:ELECTRON_RUN_AS_NODE = "1"
$said = & "$home_\Mandrill.exe" "$home_\resources\app.asar\node_modules\mandrill-cli\dist\cli.js" --version | Out-String
Remove-Item Env:ELECTRON_RUN_AS_NODE
Check "its CLI runs" ($said.Trim() -eq $version)

StartApp
Check "it installs over itself while it runs" ((Finish $new "--updated /S" "second install") -eq 0)
StartApp
# _?= keeps the uninstaller in place, so that it can be waited for; it then cannot remove itself.
Check "it uninstalls while the app runs" ((Finish "$home_\Uninstall Mandrill.exe" "/currentuser /S _?=$home_" "uninstall") -eq 0)
Check "the program is gone" (!(Test-Path "$home_\Mandrill.exe") -and !(Test-Path "$home_\resources"))
Check "its entry is gone" (!(Entry))
Check "its data is gone" (!(Test-Path "$env:APPDATA\Mandrill") -and !(Test-Path "$env:LOCALAPPDATA\mandrill-updater"))
Check "its shortcuts are gone" (!(Test-Path "$env:APPDATA\Microsoft\Windows\Start Menu\Programs\Mandrill.lnk"))
