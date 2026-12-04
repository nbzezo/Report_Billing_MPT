//! Cửa sổ ứng dụng (= legacy/scripts/mpt_dashboard_app.py): chống mở hai lần, mở Edge/Chrome ở chế độ
//! `--app` với hồ sơ riêng `data/edge`, chờ tới khi cửa sổ đóng.
//!
//! Khác bản Python: trình duyệt chạy trong một Job Object "đóng là kill", nên biết cửa sổ còn mở
//! bằng số tiến trình trong job (không gọi PowerShell mỗi 8 giây), và khi ứng dụng thoát vì bất
//! kỳ lý do gì Windows đóng luôn trình duyệt. PowerShell chỉ còn dùng khi hồ sơ đang bị một trình
//! duyệt cũ giữ (vd bản Python vừa thoát lúc cập nhật).

use std::path::{Path, PathBuf};

pub const APP_TITLE: &str = "MPT Call Dashboard";

/// Hộp thoại báo lỗi/thông tin (ứng dụng không có cửa sổ console).
pub fn message(text: &str, error: bool) {
    #[cfg(windows)]
    {
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            MB_ICONERROR, MB_ICONINFORMATION, MessageBoxW,
        };
        let wide = |s: &str| s.encode_utf16().chain([0]).collect::<Vec<u16>>();
        let (text, title) = (wide(text), wide(APP_TITLE));
        let flags = if error {
            MB_ICONERROR
        } else {
            MB_ICONINFORMATION
        };
        // SAFETY: hai chuỗi UTF-16 kết thúc bằng 0 sống tới hết lời gọi; cửa sổ cha null là hợp lệ.
        unsafe { MessageBoxW(std::ptr::null_mut(), text.as_ptr(), title.as_ptr(), flags) };
    }
    #[cfg(not(windows))]
    eprintln!("{text}{}", if error { " (lỗi)" } else { "" });
}

/// Mutex toàn hệ thống (cùng tên với bản Python): false nếu ứng dụng đang chạy rồi.
/// Handle cố ý không đóng: mutex sống tới khi tiến trình thoát.
pub fn single_instance() -> bool {
    #[cfg(windows)]
    {
        use windows_sys::Win32::Foundation::{ERROR_ALREADY_EXISTS, GetLastError};
        use windows_sys::Win32::System::Threading::CreateMutexW;
        let name: Vec<u16> = "Global\\MPTCallDashboard.SingleInstance"
            .encode_utf16()
            .chain([0])
            .collect();
        // SAFETY: tên UTF-16 kết thúc bằng 0; thuộc tính bảo mật null = mặc định.
        let exists = unsafe {
            CreateMutexW(std::ptr::null(), 0, name.as_ptr());
            GetLastError() == ERROR_ALREADY_EXISTS
        };
        !exists
    }
    #[cfg(not(windows))]
    true
}

/// msedge.exe (ưu tiên) hoặc chrome.exe.
pub fn find_browser() -> Option<PathBuf> {
    let bases: Vec<PathBuf> = ["ProgramFiles(x86)", "ProgramFiles", "LOCALAPPDATA"]
        .iter()
        .filter_map(std::env::var_os)
        .map(PathBuf::from)
        .collect();
    let rel = [
        ["Microsoft", "Edge", "Application", "msedge.exe"],
        ["Google", "Chrome", "Application", "chrome.exe"],
    ];
    for parts in rel {
        for base in &bases {
            let cand = parts.iter().fold(base.clone(), |p, s| p.join(s));
            if cand.exists() {
                return Some(cand);
            }
        }
    }
    let path = std::env::var_os("PATH")?;
    ["msedge.exe", "chrome.exe", "msedge", "chrome"]
        .iter()
        .flat_map(|name| std::env::split_paths(&path).map(move |d| d.join(name)))
        .find(|p| p.is_file())
}

pub fn browser_args(url: &str, profile: &Path, debug: bool) -> Vec<String> {
    let mut args = vec![
        format!("--app={url}"),
        format!("--user-data-dir={}", profile.display()),
        "--no-first-run".into(),
        "--no-default-browser-check".into(),
        "--disable-background-mode".into(),
        // Không nạp tiện ích mở rộng / thành phần thừa của Edge: chúng hay chèn lớp phủ hoặc
        // bắt sự kiện chuột làm hỏng nút bấm của dashboard.
        "--disable-extensions".into(),
        "--disable-component-extensions-with-background-pages".into(),
        "--disable-features=Translate,msEdgeSplitScreen,MSShopping,EdgeCollections,\
         EdgeSidebarUI,msWebOOUI,msEdgeSidebarV2,EdgeDiscoverFeatureSettings"
            .into(),
        "--window-size=1440,920".into(),
    ];
    if debug {
        args.push("--auto-open-devtools-for-tabs".into());
    }
    args
}

#[cfg(windows)]
mod win {
    use std::os::windows::io::AsRawHandle;
    use std::os::windows::process::CommandExt;
    use std::path::Path;
    use std::process::{Child, Command};
    use std::time::{Duration, Instant};
    use windows_sys::Win32::Foundation::HANDLE;
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        JOBOBJECT_BASIC_ACCOUNTING_INFORMATION, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JobObjectBasicAccountingInformation, JobObjectExtendedLimitInformation,
        QueryInformationJobObject, SetInformationJobObject,
    };

    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    /// Job "đóng là kill" chứa trình duyệt. Handle không đóng: Windows đóng khi tiến trình thoát.
    pub struct Job(HANDLE);

    impl Job {
        pub fn new() -> Option<Job> {
            // SAFETY: con trỏ null hợp lệ cho CreateJobObjectW; `info` là struct POD khởi tạo 0
            // rồi gán cờ, truyền đúng kích thước.
            unsafe {
                let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
                if job.is_null() {
                    return None;
                }
                let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
                info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                SetInformationJobObject(
                    job,
                    JobObjectExtendedLimitInformation,
                    (&raw const info).cast(),
                    std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                );
                Some(Job(job))
            }
        }

        pub fn assign(&self, child: &Child) {
            // SAFETY: handle job còn sống (self), handle tiến trình con do `child` giữ.
            unsafe { AssignProcessToJobObject(self.0, child.as_raw_handle() as _) };
        }

        /// Số tiến trình còn sống trong job (trình duyệt và các tiến trình con của nó).
        pub fn active(&self) -> u32 {
            // SAFETY: `info` là struct POD khởi tạo 0, truyền đúng kích thước; handle job còn sống.
            unsafe {
                let mut info: JOBOBJECT_BASIC_ACCOUNTING_INFORMATION = std::mem::zeroed();
                let ok = QueryInformationJobObject(
                    self.0,
                    JobObjectBasicAccountingInformation,
                    (&raw mut info).cast(),
                    std::mem::size_of::<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>() as u32,
                    std::ptr::null_mut(),
                );
                // Lỗi hỏi job: coi như còn mở, không tắt máy chủ nhầm (như bản Python).
                if ok == 0 { 1 } else { info.ActiveProcesses }
            }
        }
    }

    /// Đóng mọi trình duyệt đang mở hồ sơ này (= _kill_stale_windows của bản Python).
    pub fn kill_profile_windows(marker: &Path) {
        let ps = "Get-CimInstance Win32_Process -Filter \"name='msedge.exe' or name='chrome.exe'\" \
                  -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -and \
                  $_.CommandLine.Contains($env:MPT_EDGE_MARKER) } | ForEach-Object { \
                  Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }";
        let Ok(mut child) = Command::new("powershell")
            .args(["-NoProfile", "-NonInteractive", "-Command", ps])
            .env("MPT_EDGE_MARKER", marker)
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
        else {
            return;
        };
        let end = Instant::now() + Duration::from_secs(15);
        while Instant::now() < end {
            if !matches!(child.try_wait(), Ok(None)) {
                std::thread::sleep(Duration::from_secs(1));
                return;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        let _ = child.kill();
    }
}

/// Mở cửa sổ ứng dụng rồi chờ tới khi người dùng đóng nó.
#[cfg(windows)]
pub fn open_and_wait(browser: &Path, url: &str, profile: &Path, debug: bool) -> Result<(), String> {
    use std::time::Duration;
    let job = win::Job::new().ok_or("Không tạo được Job Object")?;
    for attempt in 0..2 {
        let child = std::process::Command::new(browser)
            .args(browser_args(url, profile, debug))
            .spawn()
            .map_err(|e| format!("Không mở được cửa sổ ứng dụng:\n{e}"))?;
        job.assign(&child);
        // Trình duyệt chạy hồ sơ này từ trước (ngoài job) nhận URL rồi tiến trình mới thoát ngay:
        // đóng nó và mở lại một lần.
        std::thread::sleep(Duration::from_secs(3));
        if job.active() > 0 {
            while job.active() > 0 {
                std::thread::sleep(Duration::from_secs(1));
            }
            return Ok(());
        }
        if attempt == 0 {
            win::kill_profile_windows(profile);
        }
    }
    Err(
        "Hồ sơ trình duyệt data\\edge đang bị một trình duyệt khác giữ. Hãy đóng nó rồi chạy lại."
            .into(),
    )
}

/// Ngoài Windows (chỉ để build/test trên máy Linux): không mở cửa sổ, chạy tới khi bị dừng.
#[cfg(not(windows))]
pub fn open_and_wait(_: &Path, url: &str, _: &Path, _: bool) -> Result<(), String> {
    println!("{url}");
    loop {
        std::thread::park();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn args_scope_profile_and_debug() {
        let a = browser_args("http://127.0.0.1:5/", Path::new("C:/x/data/edge"), false);
        assert_eq!(a[0], "--app=http://127.0.0.1:5/");
        assert_eq!(a[1], "--user-data-dir=C:/x/data/edge");
        assert!(!a.iter().any(|x| x.contains("devtools")));
        assert!(
            browser_args("u", Path::new("p"), true)
                .last()
                .is_some_and(|x| x.contains("devtools"))
        );
    }
}
