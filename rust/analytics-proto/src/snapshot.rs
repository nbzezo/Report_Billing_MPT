//! Bản dữ liệu theo cột lưu sẵn (ADR-011): ghi các cột thô của `Table` ra file để lần sau
//! khỏi hỏi SQLite. Khóa = (profile, data_revisions.revision, FORMAT). File chứa khoảng
//! start_stamp [lo, hi] đã nạp; yêu cầu nằm trong khoảng đó đọc đúng đoạn dòng cần dùng
//! (dòng đã sắp theo start_stamp, rowid nên đoạn con giống hệt kết quả SQL hẹp hơn).
//!
//! Định dạng (little-endian): MAGIC, FORMAT u32, profile, revision i64, lo, hi, số dòng u64,
//! bảng chuỗi, cột uuid/text/stamps/reals, uuid_other, stamp_other, rồi FNV-1a 64 của mọi byte trước đó.
//! Đọc tuần tự và kiểm tra checksum; file hỏng/khác phiên bản thì bỏ qua (nạp lại từ SQLite).

use crate::table::{Strings, Table};
use std::fs::File;
use std::io::{BufReader, BufWriter, Read, Write};
use std::path::{Path, PathBuf};

const MAGIC: &[u8; 8] = b"MPTSNAP\x01";
const FORMAT: u32 = 1;
/// Tổng dung lượng tối đa của thư mục snapshots (ADR-011).
const LIMIT_BYTES: u64 = 2 * 1024 * 1024 * 1024;

struct Hashing<W> {
    inner: W,
    hash: u64,
}
impl<W> Hashing<W> {
    fn new(inner: W) -> Self {
        Hashing {
            inner,
            hash: 0xcbf2_9ce4_8422_2325,
        }
    }
    fn feed(&mut self, bytes: &[u8]) {
        for &b in bytes {
            self.hash = (self.hash ^ u64::from(b)).wrapping_mul(0x0100_0000_01b3);
        }
    }
}
impl<W: Write> Hashing<W> {
    fn put(&mut self, bytes: &[u8]) -> std::io::Result<()> {
        self.feed(bytes);
        self.inner.write_all(bytes)
    }
    fn put_u32(&mut self, v: u32) -> std::io::Result<()> {
        self.put(&v.to_le_bytes())
    }
    fn put_u64(&mut self, v: u64) -> std::io::Result<()> {
        self.put(&v.to_le_bytes())
    }
    fn put_text(&mut self, s: &str) -> std::io::Result<()> {
        self.put_u32(s.len() as u32)?;
        self.put(s.as_bytes())
    }
}
impl<R: Read> Hashing<R> {
    fn take(&mut self, n: usize) -> std::io::Result<Vec<u8>> {
        let mut buf = vec![0; n];
        self.inner.read_exact(&mut buf)?;
        self.feed(&buf);
        Ok(buf)
    }
    fn u32(&mut self) -> std::io::Result<u32> {
        Ok(u32::from_le_bytes(
            self.take(4)?.try_into().unwrap_or_default(),
        ))
    }
    fn u64(&mut self) -> std::io::Result<u64> {
        Ok(u64::from_le_bytes(
            self.take(8)?.try_into().unwrap_or_default(),
        ))
    }
    fn text(&mut self) -> std::io::Result<String> {
        let n = self.u32()? as usize;
        String::from_utf8(self.take(n)?)
            .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))
    }
    /// Đọc một cột `n` phần tử rộng `W` byte, giải mã thẳng vào Vec (không giữ bản byte).
    fn column<T, const W: usize>(
        &mut self,
        n: usize,
        decode: impl Fn([u8; W]) -> T,
    ) -> std::io::Result<Vec<T>> {
        let mut out = Vec::with_capacity(n);
        let mut chunk = vec![0u8; (1 << 20) / W * W];
        let mut done = 0;
        while done < n {
            let count = ((n - done) * W).min(chunk.len()) / W;
            let bytes = &mut chunk[..count * W];
            self.inner.read_exact(bytes)?;
            for &x in bytes.iter() {
                self.hash = (self.hash ^ u64::from(x)).wrapping_mul(0x0100_0000_01b3);
            }
            let (chunks, _) = bytes.as_chunks::<W>();
            out.extend(chunks.iter().map(|c| decode(*c)));
            done += count;
        }
        Ok(out)
    }
}

fn file_for(dir: &Path, profile: &str) -> PathBuf {
    let safe: String = profile
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect();
    dir.join(format!("{safe}.snap"))
}

/// Đuôi file tạm riêng cho từng lần ghi ("{prefix}{pid}.{số thứ tự}.tmp"): nhiều luồng có thể
/// cùng ghi lại một file cache (ADR-025) mà không ghi chồng lên file tạm của nhau.
pub(crate) fn tmp_suffix(prefix: &str) -> String {
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let n = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    format!("{prefix}{}.{n}.tmp", std::process::id())
}

/// Xóa bản lưu sẵn của một profile (khi profile bị xóa, ADR-011).
pub fn remove(dir: &Path, profile: &str) {
    let _ = std::fs::remove_file(file_for(dir, profile));
}

/// Xóa bản lưu sẵn của profile không còn tồn tại (vd profile xóa bằng bản Python), lúc khởi động.
pub fn retain(dir: &Path, profiles: &[&str]) {
    let keep: Vec<PathBuf> = profiles.iter().map(|p| file_for(dir, p)).collect();
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for path in entries.flatten().map(|e| e.path()) {
        if path.extension().is_some_and(|x| x == "snap") && !keep.contains(&path) {
            let _ = std::fs::remove_file(path);
        }
    }
}

/// Ghi bản lưu sẵn của `t` (chỉ các cột thô); lỗi thì bỏ qua (chỉ là bộ đệm).
pub fn save(dir: &Path, profile: &str, revision: i64, lo: &str, hi: &str, t: &Table) {
    let _ = (|| -> std::io::Result<()> {
        std::fs::create_dir_all(dir)?;
        let path = file_for(dir, profile);
        let tmp = path.with_extension(tmp_suffix("snap."));
        {
            let mut w = Hashing::new(BufWriter::with_capacity(1 << 20, File::create(&tmp)?));
            w.put(MAGIC)?;
            w.put_u32(FORMAT)?;
            w.put_text(profile)?;
            w.put_u64(revision as u64)?;
            w.put_text(lo)?;
            w.put_text(hi)?;
            w.put_u64(t.len() as u64)?;
            w.put_u64(t.s.len() as u64)?;
            for s in &t.s.0 {
                w.put_text(s)?;
            }
            for v in &t.uuid {
                w.put(&v.to_le_bytes())?;
            }
            for col in &t.text {
                for v in col {
                    w.put_u32(*v)?;
                }
            }
            for col in &t.stamps {
                for v in col {
                    w.put(&v.to_le_bytes())?;
                }
            }
            for col in &t.reals {
                for v in col {
                    w.put_u64(v.to_bits())?;
                }
            }
            let mut uo: Vec<_> = t.uuid_other.iter().collect();
            uo.sort();
            w.put_u64(uo.len() as u64)?;
            for (r, id) in uo {
                w.put_u32(*r)?;
                w.put_u32(*id)?;
            }
            let mut so: Vec<_> = t.stamp_other.iter().collect();
            so.sort();
            w.put_u64(so.len() as u64)?;
            for ((r, k), id) in so {
                w.put_u32(*r)?;
                w.put(&[*k])?;
                w.put_u32(*id)?;
            }
            let hash = w.hash;
            w.inner.write_all(&hash.to_le_bytes())?;
            w.inner.flush()?;
        }
        std::fs::rename(&tmp, &path)?;
        prune(dir);
        Ok(())
    })();
}

/// Giữ tổng dung lượng thư mục dưới LIMIT_BYTES: xóa bản dùng lâu nhất trước.
fn prune(dir: &Path) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let mut files: Vec<(std::time::SystemTime, u64, PathBuf)> = entries
        .flatten()
        .filter(|e| e.path().extension().is_some_and(|x| x == "snap"))
        .filter_map(|e| {
            let m = e.metadata().ok()?;
            Some((m.modified().ok()?, m.len(), e.path()))
        })
        .collect();
    files.sort_by_key(|f| std::cmp::Reverse(f.0));
    let mut total = 0;
    for (_, len, path) in files {
        total += len;
        if total > LIMIT_BYTES {
            let _ = std::fs::remove_file(path);
        }
    }
}

/// Đọc đoạn [lo, hi] từ bản lưu sẵn nếu khớp profile + revision và bao trọn khoảng; không thì None.
pub fn load(dir: &Path, profile: &str, revision: i64, lo: &str, hi: &str) -> Option<Table> {
    let path = file_for(dir, profile);
    let file = File::open(&path).ok()?;
    let mut r = Hashing::new(BufReader::with_capacity(1 << 20, file));
    (|| -> std::io::Result<Option<Table>> {
        if r.take(8)? != MAGIC
            || r.u32()? != FORMAT
            || r.text()? != profile
            || r.u64()? as i64 != revision
        {
            return Ok(None);
        }
        let (snap_lo, snap_hi) = (r.text()?, r.text()?);
        if crate::js::utf16_cmp(lo, &snap_lo).is_lt() || crate::js::utf16_cmp(hi, &snap_hi).is_gt()
        {
            return Ok(None);
        }
        let n = r.u64()? as usize;
        let mut s = Strings::default();
        for _ in 0..r.u64()? {
            let text = r.text()?;
            s.id(&text);
        }
        let mut t = Table::default();
        t.s = s;
        t.uuid = r.column(n, u128::from_le_bytes)?;
        for col in &mut t.text {
            *col = r.column(n, u32::from_le_bytes)?;
        }
        for col in &mut t.stamps {
            *col = r.column(n, i64::from_le_bytes)?;
        }
        for col in &mut t.reals {
            *col = r.column(n, |b: [u8; 8]| f64::from_bits(u64::from_le_bytes(b)))?;
        }
        let mut uuid_other = Vec::new();
        for _ in 0..r.u64()? {
            uuid_other.push((r.u32()?, r.u32()?));
        }
        let mut stamp_other = Vec::new();
        for _ in 0..r.u64()? {
            let (row, k, id) = (r.u32()?, r.take(1)?[0], r.u32()?);
            stamp_other.push(((row, k), id));
        }
        let expected = r.hash;
        let mut tail = [0u8; 8];
        r.inner.read_exact(&mut tail)?;
        if u64::from_le_bytes(tail) != expected {
            return Ok(None);
        }
        t.uuid_other = uuid_other.into_iter().collect();
        t.stamp_other = stamp_other.into_iter().collect();
        // Đoạn [lo, hi] (start_stamp so theo chuỗi như SQL; bảng đã sắp nên đoạn liền nhau).
        let idx: Vec<usize> = (0..n).collect();
        let a = idx.partition_point(|&i| crate::js::utf16_cmp(&t.start_str(i), lo).is_lt());
        let b = idx
            .partition_point(|&i| !crate::js::utf16_cmp(&t.start_str(i), hi).is_gt())
            .max(a);
        Ok(Some(if a == 0 && b == n {
            t
        } else {
            t.keep_range(a..b)
        }))
    })()
    .ok()
    .flatten()
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::Connection;

    fn sample() -> Table {
        let db = Connection::open_in_memory().unwrap_or_else(|e| panic!("{e}"));
        db.execute_batch("CREATE TABLE call_records (profile_id TEXT, uuid TEXT, account_id TEXT, account_name TEXT, caller_id_number TEXT,
            destination_number TEXT, ani TEXT, direction TEXT, calltype TEXT, start_stamp TEXT, answer_stamp TEXT, end_stamp TEXT,
            duration REAL, billsec REAL, hangup_cause TEXT, status_code REAL, telco TEXT, mos REAL, quality_pct REAL, jitter_min REAL,
            jitter_max REAL, jitter_loss_rate REAL, packet_count REAL, skip_packet_count REAL, rtcp_packet_count REAL, rtcp_rtt REAL);
            INSERT INTO call_records VALUES
             ('p','0f8fad5b-d9cb-469f-a165-70867728950e','101','Tên','0912','0988',NULL,'Outbound','External','2026-11-01 08:00:00',NULL,'2026-11-01 08:01:00',60,55,'NORMAL_CLEARING',200,'VT',4.2,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL),
             ('p','khong-phai-uuid','102',NULL,'0913','0977',NULL,'Inbound',NULL,'2026-11-02 09:00:00','1970-01-01 08:00:00','',0,0,'CALL_REJECTED',NULL,'',NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL),
             ('p','7c9e6679-7425-40de-944b-e07fc1f90ae7','101','Tên','0912','0966',NULL,'Outbound',NULL,'2026-11-03 10:00:00x',NULL,NULL,12.5,0,'',NULL,'Mobi',NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL),
             ('p','16fd2706-8baf-433b-82eb-8c7fada847da','103','Khác','0914','0955',NULL,'Outbound',NULL,'2026-11-04 11:00:00',NULL,NULL,5,5,'NO_ANSWER',NULL,'Vina',NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL);").unwrap_or_else(|e| panic!("{e}"));
        Table::query(&db, "profile_id=?", &["p".to_string()]).unwrap_or_else(|e| panic!("{e}"))
    }
    fn same(a: &Table, b: &Table) {
        assert_eq!(a.len(), b.len());
        for i in 0..a.len() {
            assert_eq!(a.row_json(i), b.row_json(i), "dòng {i}");
        }
    }

    #[test]
    fn retain_removes_only_unknown_profiles() {
        let dir = std::env::temp_dir().join(format!("snap-retain-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap_or_else(|e| panic!("{e}"));
        for name in ["giu.snap", "xoa.snap", "khac.txt"] {
            std::fs::write(dir.join(name), b"x").unwrap_or_else(|e| panic!("{e}"));
        }
        retain(&dir, &["giu"]);
        let mut left: Vec<String> = std::fs::read_dir(&dir)
            .unwrap_or_else(|e| panic!("{e}"))
            .flatten()
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        left.sort();
        assert_eq!(left, ["giu.snap", "khac.txt"]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn round_trip_whole_and_sub_range() {
        let dir = std::env::temp_dir().join(format!("snap-test-{}", std::process::id()));
        let t = sample();
        save(
            &dir,
            "p",
            7,
            "2026-11-01 00:00:00",
            "2026-11-30 23:59:59",
            &t,
        );
        let gateways = Vec::new();
        let mut whole = load(&dir, "p", 7, "2026-11-01 00:00:00", "2026-11-30 23:59:59")
            .unwrap_or_else(|| panic!("không đọc được"));
        let mut expected = sample();
        whole.enrich(&gateways);
        expected.enrich(&gateways);
        same(&whole, &expected);
        let mut part = load(&dir, "p", 7, "2026-11-02 00:00:00", "2026-11-03 23:59:59")
            .unwrap_or_else(|| panic!("không đọc được khoảng con"));
        part.enrich(&gateways);
        assert_eq!(part.len(), 2);
        assert_eq!(part.row_json(0), expected.row_json(1));
        assert_eq!(part.row_json(1), expected.row_json(2));
        // Khác revision hoặc vượt khoảng -> không dùng.
        assert!(load(&dir, "p", 8, "2026-11-01 00:00:00", "2026-11-30 23:59:59").is_none());
        assert!(load(&dir, "p", 7, "2026-10-31 00:00:00", "2026-11-30 23:59:59").is_none());
        // Hỏng một byte -> checksum sai -> không dùng.
        let path = file_for(&dir, "p");
        let mut bytes = std::fs::read(&path).unwrap_or_default();
        let mid = bytes.len() / 2;
        bytes[mid] ^= 0xff;
        std::fs::write(&path, bytes).unwrap_or_else(|e| panic!("{e}"));
        assert!(load(&dir, "p", 7, "2026-11-01 00:00:00", "2026-11-30 23:59:59").is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
