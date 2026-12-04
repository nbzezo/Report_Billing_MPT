# Chạy bởi app khi bấm "Cập nhật": chờ app thoát, chép bản mới đè, mở lại. Có rollback.
# Bản Python cũ cũng gọi file này từ gói mới, nên nó lo luôn việc chuyển từ bản Python sang bản Rust.
param([int]$AppPid, [string]$Root, [string]$New, [string]$Exe)
$ErrorActionPreference = 'Stop'
$keep = 'config', 'data', 'logs', '.cache'
# File của bản Python/Node (trước 2.0.0) mà bản Rust không dùng: xóa sau khi chép thành công.
$obsolete = '_internal', 'node.exe', 'analytics-worker.js'
$bak = Join-Path $Root '.update-backup'
try { Wait-Process -Id $AppPid -Timeout 60 -ErrorAction SilentlyContinue } catch {}
# Bản Python thoát mà không đóng cửa sổ Edge của nó: đóng trình duyệt đang giữ hồ sơ data\edge.
$marker = Join-Path $Root 'data\edge'
Get-CimInstance Win32_Process -Filter "name='msedge.exe' or name='chrome.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -and $_.CommandLine.Contains($marker) } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Remove-Item -Recurse -Force $bak -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Path $bak | Out-Null
$xd = $keep + '.update-backup'
robocopy $Root $bak /E /XD ($xd | ForEach-Object { Join-Path $Root $_ }) /NFL /NDL /NJH /NJS | Out-Null
robocopy $New $Root /E /XD ($keep | ForEach-Object { Join-Path $New $_ }) /NFL /NDL /NJH /NJS | Out-Null
if ($LASTEXITCODE -ge 8) {
    robocopy $bak $Root /E /NFL /NDL /NJH /NJS | Out-Null  # rollback
} else {
    foreach ($name in $obsolete) {
        Remove-Item -LiteralPath (Join-Path $Root $name) -Recurse -Force -ErrorAction SilentlyContinue
    }
}
Remove-Item -Recurse -Force $New -ErrorAction SilentlyContinue
Start-Process -FilePath $Exe -WorkingDirectory $Root
