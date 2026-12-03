# Chạy bởi app khi bấm "Cập nhật": chờ app thoát, chép bản mới đè, mở lại. Có rollback.
param([int]$AppPid, [string]$Root, [string]$New, [string]$Exe)
$ErrorActionPreference = 'Stop'
$keep = 'config', 'data', 'logs', '.cache'
$bak = Join-Path $Root '.update-backup'
try { Wait-Process -Id $AppPid -Timeout 60 -ErrorAction SilentlyContinue } catch {}
Remove-Item -Recurse -Force $bak -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Path $bak | Out-Null
$xd = $keep + '.update-backup'
robocopy $Root $bak /E /XD ($xd | ForEach-Object { Join-Path $Root $_ }) /NFL /NDL /NJH /NJS | Out-Null
robocopy $New $Root /E /XD ($keep | ForEach-Object { Join-Path $New $_ }) /NFL /NDL /NJH /NJS | Out-Null
if ($LASTEXITCODE -ge 8) {
    robocopy $bak $Root /E /NFL /NDL /NJH /NJS | Out-Null  # rollback
}
Remove-Item -Recurse -Force $New -ErrorAction SilentlyContinue
Start-Process -FilePath $Exe -WorkingDirectory $Root
