# Registers the native messaging host for Chrome (current user only).
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$python = (Get-Command python).Source
$extId = "iomaalmokfognibgagomcbigphedgdfn"
$name = "com.tabshazam.host"

$bat = Join-Path $root "host.bat"
Set-Content -Path $bat -Encoding ascii -Value "@echo off`r`n`"$python`" `"$root\host.py`""

$manifest = [ordered]@{
    name            = $name
    description     = "Tab Shazam recognition host"
    path            = $bat
    type            = "stdio"
    allowed_origins = @("chrome-extension://$extId/")
}
$manifestPath = Join-Path $root "host-manifest.json"
$manifest | ConvertTo-Json | Set-Content -Path $manifestPath -Encoding ascii

$key = "HKCU:\Software\Google\Chrome\NativeMessagingHosts\$name"
New-Item -Path $key -Force | Out-Null
Set-ItemProperty -Path $key -Name "(default)" -Value $manifestPath
Write-Host "Registered $name -> $manifestPath"
