//! Đọc/ghi CSV đúng như module `csv` của Python (dialect excel), để dữ liệu MPT đi qua bản Rust
//! cho ra y hệt bản Python: cùng cách tách dòng, cùng lỗi, cùng chỗ đặt ngoặc khi ghi.

/// Văn bản của bytes.decode("utf-8-sig", errors="replace").
pub fn decode_sig(bytes: &[u8]) -> String {
    let bytes = bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(bytes);
    String::from_utf8_lossy(bytes).into_owned()
}

#[derive(Clone, Copy, PartialEq)]
enum State {
    StartRecord,
    StartField,
    InField,
    InQuoted,
    QuoteInQuoted,
    EatCrnl,
}

/// = list(csv.reader(io.StringIO(text))): dòng trống thành [], "\r" lẻ giữa dòng là lỗi như Python.
pub fn read(text: &str) -> Result<Vec<Vec<String>>, String> {
    read_limit(text, usize::MAX)
}

/// Như `read` nhưng dừng sau `limit` bản ghi (next(csv.reader(...)) chỉ đọc tới bản ghi đầu).
pub fn read_limit(text: &str, limit: usize) -> Result<Vec<Vec<String>>, String> {
    const NEWLINE_ERR: &str =
        "new-line character seen in unquoted field - do you need to open the file with newline=''?";
    let mut records = Vec::new();
    let mut fields: Vec<String> = Vec::new();
    let mut field = String::new();
    let mut state = State::StartRecord;
    // StringIO chỉ tách dòng ở "\n" (giữ lại ký tự đó); reader xử lý từng dòng rồi một dấu "hết dòng".
    for line in text.split_inclusive('\n') {
        for c in line.chars().map(Some).chain([None]) {
            let eol = c.is_none();
            let ch = c.unwrap_or('\0');
            let crlf = ch == '\n' || ch == '\r';
            match state {
                State::StartRecord | State::StartField => {
                    if state == State::StartRecord {
                        if eol {
                            break;
                        }
                        if crlf {
                            state = State::EatCrnl;
                            continue;
                        }
                    }
                    if crlf || eol {
                        fields.push(std::mem::take(&mut field));
                        state = if eol {
                            State::StartRecord
                        } else {
                            State::EatCrnl
                        };
                    } else if ch == '"' {
                        state = State::InQuoted;
                    } else if ch == ',' {
                        fields.push(std::mem::take(&mut field));
                        state = State::StartField;
                    } else {
                        field.push(ch);
                        state = State::InField;
                    }
                }
                State::InField => {
                    if crlf || eol {
                        fields.push(std::mem::take(&mut field));
                        state = if eol {
                            State::StartRecord
                        } else {
                            State::EatCrnl
                        };
                    } else if ch == ',' {
                        fields.push(std::mem::take(&mut field));
                        state = State::StartField;
                    } else {
                        field.push(ch);
                    }
                }
                State::InQuoted => {
                    if eol {
                    } else if ch == '"' {
                        state = State::QuoteInQuoted;
                    } else {
                        field.push(ch);
                    }
                }
                State::QuoteInQuoted => {
                    if ch == '"' && !eol {
                        field.push('"');
                        state = State::InQuoted;
                    } else if ch == ',' && !eol {
                        fields.push(std::mem::take(&mut field));
                        state = State::StartField;
                    } else if crlf || eol {
                        fields.push(std::mem::take(&mut field));
                        state = if eol {
                            State::StartRecord
                        } else {
                            State::EatCrnl
                        };
                    } else {
                        field.push(ch);
                        state = State::InField;
                    }
                }
                State::EatCrnl => {
                    if eol {
                        state = State::StartRecord;
                    } else if !crlf {
                        return Err(NEWLINE_ERR.into());
                    }
                }
            }
        }
        if state == State::StartRecord {
            records.push(std::mem::take(&mut fields));
            if records.len() >= limit {
                return Ok(records);
            }
        }
    }
    // Hết dữ liệu giữa chừng (ngoặc chưa đóng): strict=False -> vẫn lưu trường đang dở.
    if !field.is_empty() || state == State::InQuoted {
        fields.push(field);
        records.push(fields);
    }
    Ok(records)
}

/// Một dòng của csv.writer(lineterminator="\n") (QUOTE_MINIMAL).
pub fn write_row(out: &mut String, row: &[&str]) {
    if row.len() == 1 && row[0].is_empty() {
        out.push_str("\"\"\n");
        return;
    }
    for (i, f) in row.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        if f.contains([',', '"', '\r', '\n']) {
            out.push('"');
            out.push_str(&f.replace('"', "\"\""));
            out.push('"');
        } else {
            out.push_str(f);
        }
    }
    out.push('\n');
}

/// Một dòng của csv.DictReader: khóa theo thứ tự dict của Python (khóa trùng giữ vị trí đầu, giá trị
/// sau). `None` = ô thiếu (restval). Ô thừa nằm ở `rest` (restkey None).
pub struct DictRow {
    pub pairs: Vec<(String, Option<String>)>,
    pub rest: Option<Vec<String>>,
}
impl DictRow {
    pub fn get(&self, key: &str) -> Option<&str> {
        self.pairs
            .iter()
            .find(|(k, _)| k == key)
            .and_then(|(_, v)| v.as_deref())
    }
    fn set(&mut self, key: &str, value: Option<String>) {
        match self.pairs.iter_mut().find(|(k, _)| k == key) {
            Some(slot) => slot.1 = value,
            None => self.pairs.push((key.to_string(), value)),
        }
    }
    pub fn set_value(&mut self, key: &str, value: &str) {
        self.set(key, Some(value.to_string()));
    }
}

/// = csv.DictReader(io.StringIO(text)): (fieldnames, rows). fieldnames None khi không có dòng nào.
pub fn dict_read(text: &str) -> Result<(Option<Vec<String>>, Vec<DictRow>), String> {
    let mut records = read(text)?.into_iter();
    let Some(header) = records.next() else {
        return Ok((None, Vec::new()));
    };
    let mut rows = Vec::new();
    for record in records {
        if record.is_empty() {
            continue;
        }
        let mut row = DictRow {
            pairs: Vec::new(),
            rest: None,
        };
        for (k, v) in header.iter().zip(record.iter()) {
            row.set(k, Some(v.clone()));
        }
        if header.len() < record.len() {
            row.rest = Some(record[header.len()..].to_vec());
        } else {
            for k in &header[record.len()..] {
                row.set(k, None);
            }
        }
        rows.push(row);
    }
    Ok((Some(header), rows))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn r(t: &str) -> Vec<Vec<String>> {
        read(t).unwrap()
    }
    #[test]
    fn reader_like_python() {
        // Kết quả lấy từ Python 3.11: list(csv.reader(io.StringIO(...))).
        assert_eq!(
            r("a,\"b\"c,d\"e\n\n,,\n\"x\ny\",z\n"),
            vec![
                vec!["a", "bc", "d\"e"],
                vec![],
                vec!["", "", ""],
                vec!["x\ny", "z"]
            ]
        );
        assert_eq!(r("a,b\r\nc,d\r\n"), vec![vec!["a", "b"], vec!["c", "d"]]);
        assert_eq!(r("a,\"b\0\"\n"), vec![vec!["a", "b\0"]]);
        assert_eq!(r("a,"), vec![vec!["a", ""]]);
        assert_eq!(r("\"open\nmore"), vec![vec!["open\nmore"]]);
        assert!(read("a,b\rc,d\n").is_err());
    }
    #[test]
    fn writer_like_python() {
        let mut o = String::new();
        write_row(&mut o, &["a\rb", "c d", " x", "", "", "q\"q"]);
        write_row(&mut o, &[""]);
        write_row(&mut o, &[]);
        assert_eq!(o, "\"a\rb\",c d, x,,,\"q\"\"q\"\n\"\"\n\n");
    }
    #[test]
    fn dict_reader_short_long_rows() {
        let (h, rows) = dict_read("a,b,a\n1,2,3\n1\n\n1,2,3,4,5\n").unwrap();
        assert_eq!(h.unwrap(), vec!["a", "b", "a"]);
        assert_eq!(rows.len(), 3);
        assert_eq!(
            rows[0].pairs,
            vec![
                ("a".into(), Some("3".into())),
                ("b".into(), Some("2".into()))
            ]
        );
        assert_eq!(rows[1].pairs, vec![("a".into(), None), ("b".into(), None)]);
        assert_eq!(rows[2].rest, Some(vec!["4".into(), "5".into()]));
    }
}
