# Đóng gói zip phát hành (không chứa config/data/logs của máy build) rồi in lệnh đăng GitHub Release.
#   .\build\release.ps1 -Version 2.0.0
param([Parameter(Mandatory)][string]$Version)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root
Set-Content (Join-Path $root 'version.json') (@{ version = $Version } | ConvertTo-Json) -Encoding utf8
& (Join-Path $PSScriptRoot 'build.ps1')

$appDir = Join-Path $root 'dist\MPT Call Dashboard'
$stage = Join-Path $root 'dist\_release\MPT Call Dashboard'
Remove-Item -Recurse -Force (Join-Path $root 'dist\_release') -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Path $stage | Out-Null
Get-ChildItem $appDir -Force | Where-Object { $_.Name -notin 'config','data','.cache','logs' } |
    Copy-Item -Destination $stage -Recurse -Force
$zip = Join-Path $root "dist\MPT-Call-Dashboard-$Version.zip"
Remove-Item $zip -ErrorAction SilentlyContinue
Compress-Archive -Path $stage -DestinationPath $zip
Remove-Item -Recurse -Force (Join-Path $root 'dist\_release')

$hash = (Get-FileHash $zip -Algorithm SHA256).Hash.ToLower()
Set-Content "$zip.sha256" "$hash  $(Split-Path $zip -Leaf)" -Encoding ascii
Write-Host "Đã tạo $zip"
Write-Host "Đăng bản phát hành (tự chạy sau khi kiểm tra zip):"
Write-Host "  gh release create v$Version `"$zip`" `"$zip.sha256`" --title v$Version --generate-notes"
