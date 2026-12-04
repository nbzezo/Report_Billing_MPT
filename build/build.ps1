# Đóng gói bản portable vào  dist\MPT Call Dashboard\ : một exe Rust + file giao diện.
#   .\build\build.ps1
# Build lại tại chỗ giữ nguyên config\, data\, .cache\, logs\ của thư mục đó.
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

$appDir = Join-Path $root 'dist\MPT Call Dashboard'
$runtimeDirs = @('config', 'data', '.cache', 'logs')
# Thư mục build của cargo đặt ngoài repo (ADR-015).
if (-not $env:CARGO_TARGET_DIR) { $env:CARGO_TARGET_DIR = Join-Path $env:LOCALAPPDATA 'mpt-dashboard-target' }

cargo build --release --manifest-path (Join-Path $root 'rust\Cargo.toml') -p mpt-dashboard
if ($LASTEXITCODE -ne 0) { throw 'cargo build lỗi' }
$exe = Join-Path $env:CARGO_TARGET_DIR 'release\mpt-dashboard.exe'

# Xóa file chương trình cũ (kể cả _internal\, node.exe của bản Python), giữ dữ liệu runtime.
if (Test-Path $appDir) {
    Get-ChildItem $appDir -Force | Where-Object { $_.Name -notin $runtimeDirs } | Remove-Item -Recurse -Force
} else {
    New-Item -ItemType Directory -Path $appDir | Out-Null
}

# Tên exe giữ như bản cũ: bản Python tự cập nhật kiểm tra đúng tên này trong gói zip.
Copy-Item $exe (Join-Path $appDir 'MPT Call Dashboard.exe')
foreach ($name in 'V2_0_Call_Dashboard_MPT.html', 'dashboard-core.js', 'dashboard.css', 'dashboard-csv-worker.js',
                  'favicon.ico', 'version.json') {
    Copy-Item (Join-Path $root $name) $appDir
}
Copy-Item (Join-Path $PSScriptRoot 'apply-update.ps1') $appDir
Copy-Item (Join-Path $root 'vendor') $appDir -Recurse -Force

Write-Host ''
Write-Host "Bản portable đã sẵn sàng: $appDir"
Write-Host "Copy cả thư mục này sang máy Windows 10/11 khác và chạy 'MPT Call Dashboard.exe'."
Write-Host "Lần chạy đầu sẽ tạo config\, logs\, data\ ngay trong thư mục đó."
