//! Route đợt 3: cấu hình AI, hỏi AI, phân tích rủi ro (= handler cùng tên trong mpt_dashboard_server.py).

use crate::AppState;
use crate::api::{error_response, json_body, json_response};
use crate::gateway::py_dumps;
use crate::llm::{LlmConfig, LlmError, PROVIDER_KEYS, Resolved};
use crate::profiles::{py_str, str_field, truthy};
use crate::users::{User, limited};
use axum::extract::{Request, State};
use axum::http::StatusCode;
use axum::response::Response;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::sync::Arc;
use std::time::{Duration, Instant};

const LLM_ASK_MAX_CHARS: usize = 800_000;
const RISK_CACHE_TTL: Duration = Duration::from_secs(10 * 60);
const RISK_CACHE_MAX: usize = 8;

fn take(s: &str, n: usize) -> String {
    s.chars().take(n).collect()
}
/// str(x) của Python cho giá trị JSON.
fn py_text(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        other => crate::llm::py_repr(other),
    }
}

/// File cấu hình AI người gọi được sửa/xem: người dùng thường (chế độ máy chủ) có file riêng;
/// admin và chế độ ứng dụng dùng config/llm_config.json.
fn own_llm(s: &AppState, user: Option<&User>) -> Option<LlmConfig> {
    limited(user).map(|u| LlmConfig::for_user(&s.root, u.id))
}

/// Cấu hình AI để gọi model. Người dùng thường: khóa của chính họ; chưa nhập khóa nào mà admin
/// chia sẻ AI thì dùng nguyên cấu hình của admin (khóa không bao giờ trả về trình duyệt).
fn resolve_for(
    s: &AppState,
    user: Option<&User>,
    feature: &str,
) -> Result<Option<Resolved>, String> {
    let Some(u) = limited(user) else {
        return s.llm.resolve(feature);
    };
    let own = LlmConfig::for_user(&s.root, u.id);
    if own.has_any_key()? {
        own.resolve(feature)
    } else if u.ai_shared {
        s.llm.resolve(feature)
    } else {
        Ok(None)
    }
}

/// GET /api/llm-config (+ sharedByAdmin: người dùng đang được dùng AI của admin)
pub async fn llm_config_get(State(s): State<Arc<AppState>>, req: Request) -> Response {
    let user = req.extensions().get::<User>();
    let status = match own_llm(&s, user) {
        Some(own) => own.public_status(),
        None => s.llm.public_status(),
    };
    match status {
        Ok(mut v) => {
            if s.users.is_some() {
                v["sharedByAdmin"] = json!(limited(user).is_some_and(|u| u.ai_shared));
            }
            json_response(&v, StatusCode::OK)
        }
        Err(e) => error_response(e, StatusCode::BAD_GATEWAY),
    }
}

/// POST /api/llm-config
pub async fn llm_config_post(State(s): State<Arc<AppState>>, req: Request) -> Response {
    let own = own_llm(&s, req.extensions().get::<User>());
    let payload = match json_body(req, StatusCode::BAD_REQUEST).await {
        Ok(p) => p,
        Err(r) => return r,
    };
    match own.as_ref().unwrap_or(&s.llm).save(&payload) {
        Ok(v) => json_response(&v, StatusCode::OK),
        Err(e) => error_response(e, StatusCode::BAD_REQUEST),
    }
}

/// POST /api/llm-config/test: ô để trống = dùng giá trị đã lưu của đúng provider đó.
/// Người dùng thường chỉ lấy giá trị đã lưu của chính họ: không bao giờ lấy khóa admin chia sẻ,
/// nếu không đặt baseUrl về máy chủ của mình là lấy được khóa đó.
pub async fn llm_config_test(State(s): State<Arc<AppState>>, req: Request) -> Response {
    let own = own_llm(&s, req.extensions().get::<User>());
    let payload = match json_body(req, StatusCode::BAD_REQUEST).await {
        Ok(p) => p,
        Err(r) => return r,
    };
    let cfg = (|| -> Result<Resolved, String> {
        let provider = match payload.get("provider") {
            Some(Value::String(p)) if PROVIDER_KEYS.contains(&p.as_str()) => p.clone(),
            _ => return Err("provider không hợp lệ.".into()),
        };
        let mut api_key = str_field(&payload, "apiKey")?.trim().to_string();
        let mut model = str_field(&payload, "model")?.trim().to_string();
        let mut base_url = payload
            .get("baseUrl")
            .filter(|v| !v.is_null())
            .map(|v| py_str(Some(v)));
        if (api_key.is_empty() || model.is_empty() || base_url.is_none())
            && let Some(saved) = own.as_ref().unwrap_or(&s.llm).resolve_provider(&provider)?
        {
            if api_key.is_empty() {
                api_key = saved.api_key;
            }
            if model.is_empty() {
                model = saved.model;
            }
            if base_url.is_none() {
                base_url = saved.base_url;
            }
        }
        Ok(Resolved {
            provider,
            api_key,
            model,
            base_url,
        })
    })();
    let cfg = match cfg {
        Ok(c) => c,
        Err(e) => return error_response(e, StatusCode::BAD_REQUEST),
    };
    match crate::llm::test_provider(&cfg).await {
        Ok(v) => json_response(&v, StatusCode::OK),
        Err(LlmError::Input(e)) => error_response(e, StatusCode::BAD_REQUEST),
        Err(LlmError::Call(e)) => error_response(e, StatusCode::BAD_GATEWAY),
    }
}

/// (cấu hình, chế độ, tin nhắn [(vai, nội dung)]) cho một lần hỏi AI.
type Ask = (Resolved, String, Vec<(String, String)>);

/// Kiểm tra + dựng tin nhắn của /api/llm-ask (mọi lỗi ở đây trả 400).
fn ask_messages(
    s: &AppState,
    user: Option<&User>,
    payload: &Map<String, Value>,
) -> Result<Ask, String> {
    let mode = match payload.get("mode") {
        Some(Value::String(m))
            if matches!(m.as_str(), "summary" | "explain" | "chat" | "report") =>
        {
            m.clone()
        }
        _ => return Err("mode không hợp lệ (cần summary/explain/chat/report).".into()),
    };
    // Nhận xét báo cáo vận hành dùng chung cấu hình của tính năng Tóm tắt.
    let cfg = resolve_for(s, user, if mode == "report" { "summary" } else { &mode })?
        .ok_or("Tính năng AI này chưa được cấu hình hoặc đang tắt. Mở menu ☰ → Cấu hình LLM.")?;
    let history = match payload.get("history") {
        Some(Value::Array(h)) => h.clone(),
        _ => Vec::new(),
    };
    let mut messages: Vec<(String, String)> = Vec::new();
    for turn in history.iter().skip(history.len().saturating_sub(6)) {
        let role = turn.get("role").and_then(Value::as_str);
        let content = turn.get("content");
        if let Some(role @ ("user" | "assistant")) = role
            && truthy(content)
        {
            messages.push((
                role.into(),
                take(&py_text(content.unwrap_or(&Value::Null)), 4000),
            ));
        }
    }
    let context = payload.get("context").cloned().unwrap_or(Value::Null);
    let scope = payload.get("scope").cloned().unwrap_or(Value::Null);
    if matches!(mode.as_str(), "summary" | "chat" | "report") {
        if !(context.is_object() && context.get("meta").is_some_and(Value::is_object)) {
            return Err("Thiếu ngữ cảnh dữ liệu đã lọc.".into());
        }
        if !(scope.is_object() && truthy(scope.get("appliedFilterKey"))) {
            return Err("Thiếu phạm vi bộ lọc đã áp dụng.".into());
        }
    }
    let question = take(
        &payload.get("question").map_or_else(String::new, py_text),
        2000,
    );
    let mut user_text = format!(
        "FILTER_SCOPE (JSON, ranh giới bắt buộc của câu trả lời):\n{}\n\nFILTERED_DATABASE_CONTEXT (toàn bộ miền phân tích \
        của các bản ghi nằm trong FILTER_SCOPE; không phải chỉ tab đang mở):\n{}",
        py_dumps(&if truthy(Some(&scope)) {
            scope.clone()
        } else {
            json!({})
        }),
        py_dumps(&context)
    );
    if !question.is_empty() {
        user_text += &format!("\n\nCâu hỏi: {question}");
    }
    let chars = user_text.chars().count();
    // Chặn trước khi gọi model: quá lớn thì nhà cung cấp trả lỗi token khó hiểu.
    if chars > LLM_ASK_MAX_CHARS {
        return Err(format!(
            "Dữ liệu gửi kèm quá lớn (~{}K token). Hãy thu hẹp bộ lọc (ít ngày/account hơn) rồi hỏi lại.",
            chars / 3200
        ));
    }
    messages.push(("user".into(), user_text));
    Ok((cfg, mode, messages))
}

/// POST /api/llm-ask {mode, context, scope, question, history}
pub async fn llm_ask(State(s): State<Arc<AppState>>, req: Request) -> Response {
    let user = req.extensions().get::<User>().cloned();
    let payload = match json_body(req, StatusCode::BAD_REQUEST).await {
        Ok(p) => p,
        Err(r) => return r,
    };
    let (cfg, mode, messages) = match ask_messages(&s, user.as_ref(), &payload) {
        Ok(v) => v,
        Err(e) => return error_response(e, StatusCode::BAD_REQUEST),
    };
    match crate::llm::send_for_feature(&cfg, &mode, &messages).await {
        Ok(v) => json_response(&v, StatusCode::OK),
        Err(e) => error_response(e, StatusCode::BAD_GATEWAY),
    }
}

/// POST /api/risk-analysis {profile_id, telco, account_id, from_day, to_day}
pub async fn risk_analysis(State(s): State<Arc<AppState>>, req: Request) -> Response {
    let user = req.extensions().get::<User>().cloned();
    let payload = match json_body(req, StatusCode::BAD_REQUEST).await {
        Ok(p) => p,
        Err(r) => return r,
    };
    let scope = (|| -> Result<(String, String, String, String, String), String> {
        let profile = if truthy(payload.get("profile_id")) {
            py_str(payload.get("profile_id"))
        } else {
            String::new()
        };
        if profile.is_empty() {
            return Err("Thiếu profile_id.".into());
        }
        let telco = match str_field(&payload, "telco")?.trim() {
            "" => "Viettel".to_string(),
            t => t.to_string(),
        };
        let account = if truthy(payload.get("account_id")) {
            py_str(payload.get("account_id"))
        } else {
            "0".into()
        };
        let text = |k: &str| payload.get(k).map_or_else(String::new, |v| py_str(Some(v)));
        Ok((profile, telco, account, text("from_day"), text("to_day")))
    })();
    let (profile, telco, account, from, to) = match scope {
        Ok(v) => v,
        Err(e) => return error_response(e, StatusCode::BAD_REQUEST),
    };
    // Dữ liệu đầu vào: CDR (đồng bộ nếu cũ, như _export_calldata_csv), chỉ mục gateway, sự kiện CID.
    let inputs = async {
        let mut params = Map::new();
        for (k, v) in [
            ("profile_id", &profile),
            ("account_id", &account),
            ("from_day", &from),
            ("to_day", &to),
        ] {
            params.insert(k.into(), json!(v));
        }
        for (k, v) in [
            ("caller_number", ""),
            ("dest_number", ""),
            ("outbound", ""),
            ("hangupcause", "0"),
            ("calltype", ""),
            ("telco", "0"),
        ] {
            params.insert(k.into(), json!(v));
        }
        crate::sync::sync_calldata(&s, &params, "", "auto").await?;
        let st = s.clone();
        let p = params.clone();
        let csv = tokio::task::spawn_blocking(move || st.store.csv(&p))
            .await
            .map_err(|e| e.to_string())?
            .map_err(|e| e.to_string())?;
        let index = crate::gateway::GatewayStore::new(&s.root, &profile, &s.store).read_index()?;
        let index = index
            .get("index")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        let parse = |d: &str| {
            chrono::NaiveDate::parse_from_str(d, "%Y-%m-%d")
                .map_err(|_| format!("Invalid isoformat string: '{d}'"))
        };
        let (end, start) = (parse(&to)?, parse(&from)?);
        let days = ((end - start).num_days() + 1).clamp(1, crate::cid_events::WINDOW_DAYS);
        let (events, meta) =
            crate::cid_events::EventCache::new(&s.root, &profile).load_window(days, end);
        let revision = s
            .store
            .analytics_revision(&profile)
            .map_err(|e| e.to_string())?;
        let digest: String = Sha256::digest(
            json!({ "events": events, "meta": meta })
                .to_string()
                .as_bytes(),
        )
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
        let key = json!([
            profile,
            account,
            from,
            to,
            telco,
            revision,
            digest,
            payload.get("gateway"),
            payload.get("prefix"),
            payload.get("cid_prefixes"),
            payload.get("excluded_cid_prefixes")
        ])
        .to_string();
        Ok::<_, String>((csv, index, events, meta, key))
    }
    .await;
    let (mut csv, mut index, mut events, meta, key) = match inputs {
        Ok(v) => v,
        Err(e) => return error_response(e, StatusCode::BAD_GATEWAY),
    };
    let gateway = payload.get("gateway").and_then(Value::as_str).unwrap_or("");
    let prefix = payload.get("prefix").and_then(Value::as_str).unwrap_or("");
    let cid_prefixes: Vec<&str> = payload
        .get("cid_prefixes")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect();
    let excluded: Vec<&str> = payload
        .get("excluded_cid_prefixes")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect();
    if !gateway.is_empty() || !prefix.is_empty() || !cid_prefixes.is_empty() || !excluded.is_empty()
    {
        let matches = |raw: &str| {
            let cid = crate::cid_events::normalize_cid(raw);
            let gw = index
                .get(&cid)
                .and_then(|v| v.get("gateway"))
                .and_then(Value::as_str)
                .filter(|v| !v.is_empty())
                .unwrap_or("(chưa map)");
            (gateway.is_empty() || gw == gateway)
                && (prefix.is_empty() || cid.starts_with(prefix))
                && (cid_prefixes.is_empty() || cid_prefixes.iter().any(|p| cid.starts_with(p)))
                && !excluded.iter().any(|p| cid.starts_with(p))
        };
        let filtered = (|| -> Result<Vec<u8>, String> {
            let text = String::from_utf8_lossy(&csv);
            let rows = crate::pycsv::read(&text)?;
            let Some(header) = rows.first() else {
                return Ok(Vec::new());
            };
            let column = header
                .iter()
                .position(|v| v.trim_start_matches('\u{feff}').trim() == "caller_id_number")
                .ok_or("CDR thiếu cột caller_id_number")?;
            let mut out = String::new();
            for (i, row) in rows.iter().enumerate() {
                if i == 0 || row.get(column).is_some_and(|cid| matches(cid)) {
                    crate::pycsv::write_row(
                        &mut out,
                        &row.iter().map(String::as_str).collect::<Vec<_>>(),
                    );
                }
            }
            Ok(out.into_bytes())
        })();
        csv = match filtered {
            Ok(v) => v,
            Err(e) => return error_response(e, StatusCode::BAD_REQUEST),
        };
        events.retain(|e| matches(e.get("cid").and_then(Value::as_str).unwrap_or("")));
        let keys: Vec<String> = index.keys().filter(|cid| matches(cid)).cloned().collect();
        index.retain(|cid, _| keys.contains(cid));
    }
    let cached = s.risk_cache.lock().ok().and_then(|mut c| {
        c.retain(|(_, at, _)| at.elapsed() <= RISK_CACHE_TTL);
        let pos = c.iter().position(|(k, _, _)| *k == key)?;
        let item = c.remove(pos);
        let value = item.2.clone();
        c.push(item);
        Some(value)
    });
    let cached = match cached {
        Some(v) => v,
        None => {
            let analysis = match crate::risk::run_analysis(&csv, &index, &events, &telco) {
                Ok(a) => a,
                Err(e) => return error_response(e, StatusCode::BAD_REQUEST),
            };
            let complete = !(truthy(meta.get("missingDays")) || truthy(meta.get("truncatedDays")));
            let value = json!({ "analysis": analysis, "eventsMeta": meta, "eventHistoryComplete": complete });
            if let Ok(mut c) = s.risk_cache.lock() {
                c.push((key, Instant::now(), value.clone()));
                while c.len() > RISK_CACHE_MAX {
                    c.remove(0);
                }
            }
            value
        }
    };
    let mut result = cached.as_object().cloned().unwrap_or_default();
    for k in [
        "narrative",
        "narrativeError",
        "narrativeProvider",
        "narrativeModel",
    ] {
        result.insert(k.into(), Value::Null);
    }
    // shortcut: lỗi đọc cấu hình AI ở đây coi như chưa cấu hình (bản Python thì không trả lời được gì).
    if let Ok(Some(cfg)) = resolve_for(&s, user.as_ref(), "riskReport") {
        let text = format!(
            "Dữ liệu phân tích rủi ro CID/Gateway (JSON):\n{}",
            py_dumps(&crate::risk::redact(&cached))
        );
        match crate::llm::send_for_feature(&cfg, "risk_report", &[("user".into(), text)]).await {
            Ok(n) => {
                result.insert("narrative".into(), n["text"].clone());
                result.insert("narrativeProvider".into(), n["providerLabel"].clone());
                result.insert("narrativeModel".into(), n["model"].clone());
            }
            Err(e) => {
                result.insert("narrativeError".into(), json!(e));
            }
        }
    }
    json_response(&Value::Object(result), StatusCode::OK)
}

/// `mpt-dashboard --risk-json <file>`: chạy phân tích rủi ro trên {csv, index, events, telco} rồi in JSON
/// (bộ so `rust/app-cases/risk_diff.py` dùng để so với risk_engine.py trên dữ liệu ngẫu nhiên).
pub fn risk_cli(path: &str) -> Result<String, String> {
    let input: Value =
        serde_json::from_str(&std::fs::read_to_string(path).map_err(|e| e.to_string())?)
            .map_err(|e| e.to_string())?;
    let out = crate::risk::run_analysis(
        input["csv"].as_str().unwrap_or("").as_bytes(),
        &input["index"].as_object().cloned().unwrap_or_default(),
        input["events"].as_array().map_or(&[][..], Vec::as_slice),
        input["telco"].as_str().unwrap_or("Viettel"),
    );
    Ok(match out {
        Ok(v) => json!({ "result": v }),
        Err(e) => json!({ "error": e }),
    }
    .to_string())
}
