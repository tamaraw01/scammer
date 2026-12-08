use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use tauri::ipc::{InvokeBody, Request, Response};
use tauri::Manager;
use tauri_plugin_dialog::{DialogExt, FilePath};
use tauri_plugin_opener::OpenerExt;

use scammer_core::geometry::detect_document_corners;
use scammer_core::pdf::export_pages_to_pdf_from_pack;
use scammer_core::{Adjustments, DetectionConfidence, FilterPreset, Point};

#[derive(Debug, Clone, Serialize, Deserialize)]
struct PointDto {
    x: f32,
    y: f32,
}

#[derive(Debug, Serialize)]
struct DetectCornersDto {
    corners: [PointDto; 4],
    confidence: &'static str,
}

#[derive(Debug, Serialize)]
struct SaveExportResult {
    status: &'static str,
    location: String,
}

#[derive(Debug, Deserialize)]
struct AdjustmentsDto {
    brightness: f32,
    contrast: f32,
    sharpness: f32,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProcessPageParamsDto {
    src_w: u32,
    src_h: u32,
    quad: [PointDto; 4],
    max_dim: u32,
    preset: String,
    adj: AdjustmentsDto,
    rotation: u16,
}

fn b64_val(byte: u8) -> Option<u32> {
    match byte {
        b'A'..=b'Z' => Some((byte - b'A') as u32),
        b'a'..=b'z' => Some((byte - b'a' + 26) as u32),
        b'0'..=b'9' => Some((byte - b'0' + 52) as u32),
        b'+' => Some(62),
        b'/' => Some(63),
        _ => None,
    }
}

fn decode_base64(input: &str) -> Result<Vec<u8>, String> {
    let clean: Vec<u8> = input
        .bytes()
        .filter(|b| !b.is_ascii_whitespace() && *b != b'=')
        .collect();
    let mut out = Vec::with_capacity((clean.len() * 3) / 4);
    let mut i = 0usize;
    while i < clean.len() {
        let c0 = b64_val(clean[i]).ok_or_else(|| "Invalid base64 character".to_string())?;
        let c1 = if i + 1 < clean.len() {
            b64_val(clean[i + 1]).ok_or_else(|| "Invalid base64 character".to_string())?
        } else {
            return Err("Truncated base64 input".to_string());
        };
        let c2 = if i + 2 < clean.len() {
            Some(b64_val(clean[i + 2]).ok_or_else(|| "Invalid base64 character".to_string())?)
        } else {
            None
        };
        let c3 = if i + 3 < clean.len() {
            Some(b64_val(clean[i + 3]).ok_or_else(|| "Invalid base64 character".to_string())?)
        } else {
            None
        };

        let triple = (c0 << 18) | (c1 << 12) | (c2.unwrap_or(0) << 6) | c3.unwrap_or(0);
        out.push(((triple >> 16) & 0xff) as u8);
        if c2.is_some() {
            out.push(((triple >> 8) & 0xff) as u8);
        }
        if c3.is_some() {
            out.push((triple & 0xff) as u8);
        }
        i += 4;
    }
    Ok(out)
}

fn header_str<'a>(request: &'a Request<'_>, key: &str) -> Result<&'a str, String> {
    request
        .headers()
        .get(key)
        .ok_or_else(|| format!("Missing header {key}"))?
        .to_str()
        .map_err(|_| format!("Invalid UTF-8 in header {key}"))
}

fn sanitize_filename(raw: &str) -> String {
    let base = raw
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or("scanned-document.pdf");
    let cleaned: String = base
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '.' || c == '-' || c == '_' {
                c
            } else {
                '-'
            }
        })
        .collect();
    let trimmed = cleaned.trim_matches(|c| c == '.' || c == '-');
    if trimmed.is_empty() {
        "scanned-document.pdf".to_string()
    } else {
        trimmed.to_string()
    }
}

fn unique_path_in_dir(target_dir: &Path, safe_name: &str) -> PathBuf {
    let mut dest = target_dir.join(safe_name);
    if dest.exists() {
        let stem = dest
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("scanned-document")
            .to_string();
        let ext = dest
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("")
            .to_string();
        for idx in 1..=999 {
            let candidate_name = if ext.is_empty() {
                format!("{stem}-{idx}")
            } else {
                format!("{stem}-{idx}.{ext}")
            };
            let candidate = target_dir.join(candidate_name);
            if !candidate.exists() {
                dest = candidate;
                break;
            }
        }
    }
    dest
}

#[allow(dead_code)]
fn file_filter_for_name(name: &str) -> Option<(&'static str, &'static str, &'static str)> {
    let ext = Path::new(name)
        .extension()
        .and_then(|e| e.to_str())?
        .to_ascii_lowercase();
    match ext.as_str() {
        "pdf" => Some(("PDF Document", "pdf", "application/pdf")),
        "jpg" | "jpeg" => Some(("JPEG Image", "jpg", "image/jpeg")),
        "png" => Some(("PNG Image", "png", "image/png")),
        "webp" => Some(("WebP Image", "webp", "image/webp")),
        "zip" => Some(("ZIP Archive", "zip", "application/zip")),
        _ => None,
    }
}

#[allow(dead_code)]
fn is_same_file_path(a: &Path, b: &Path) -> bool {
    if a == b {
        return true;
    }
    match (std::fs::canonicalize(a), std::fs::canonicalize(b)) {
        (Ok(ca), Ok(cb)) => ca == cb,
        _ => false,
    }
}

fn hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn percent_decode_lossy(input: &str) -> String {
    let raw = input.as_bytes();
    let mut out = Vec::with_capacity(raw.len());
    let mut i = 0;
    while i < raw.len() {
        if raw[i] == b'%' && i + 2 < raw.len() {
            if let (Some(hi), Some(lo)) = (hex_nibble(raw[i + 1]), hex_nibble(raw[i + 2])) {
                out.push((hi << 4) | lo);
                i += 3;
                continue;
            }
        }
        out.push(raw[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn format_content_uri_location(uri: &str, fallback_name: &str) -> String {
    let decoded = percent_decode_lossy(uri);
    if let Some((_, rel)) = decoded.rsplit_once("primary:") {
        let trimmed = rel.trim_start_matches('/');
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }
    if let Some((_, tail)) = decoded.rsplit_once("/document/") {
        if let Some((_, rel)) = tail.split_once(':') {
            let trimmed = rel.trim_start_matches('/');
            if trimmed.contains('/') && !trimmed.is_empty() {
                return trimmed.to_string();
            }
        }
    }
    fallback_name.to_string()
}

fn format_saved_location(file_path: &FilePath, fallback_name: &str) -> String {
    match file_path {
        FilePath::Path(p) => p.display().to_string(),
        FilePath::Url(url) => {
            if url.scheme() == "file" {
                if let Ok(path) = url.to_file_path() {
                    if let Some(name) = path.file_name().and_then(|n| n.to_str()) {
                        return name.to_string();
                    }
                    return path.display().to_string();
                }
            }
            if url.scheme() == "content" {
                return format_content_uri_location(url.as_str(), fallback_name);
            }
            fallback_name.to_string()
        }
    }
}

#[tauri::command]
async fn detect_corners_native(request: Request<'_>) -> Result<DetectCornersDto, String> {
    let (rgba, width, height): (Vec<u8>, u32, u32) = match request.body() {
        InvokeBody::Raw(bytes) => {
            let w: u32 = header_str(&request, "x-width")?
                .parse()
                .map_err(|_| "Invalid x-width header".to_string())?;
            let h: u32 = header_str(&request, "x-height")?
                .parse()
                .map_err(|_| "Invalid x-height header".to_string())?;
            (bytes.clone(), w, h)
        }
        InvokeBody::Json(val) => {
            let b64 = val
                .get("payloadB64")
                .and_then(|v| v.as_str())
                .ok_or_else(|| "Missing payloadB64".to_string())?;
            let w = val
                .get("width")
                .and_then(|v| v.as_u64())
                .and_then(|n| u32::try_from(n).ok())
                .ok_or_else(|| "Missing width".to_string())?;
            let h = val
                .get("height")
                .and_then(|v| v.as_u64())
                .and_then(|n| u32::try_from(n).ok())
                .ok_or_else(|| "Missing height".to_string())?;
            (decode_base64(b64)?, w, h)
        }
    };

    tauri::async_runtime::spawn_blocking(move || {
        let (corners, confidence) = detect_document_corners(&rgba, width, height);
        DetectCornersDto {
            corners: corners.map(|p| PointDto { x: p.x, y: p.y }),
            confidence: match confidence {
                DetectionConfidence::Detected => "detected",
                DetectionConfidence::Fallback => "fallback",
            },
        }
    })
    .await
    .map_err(|e| format!("Corner detection task failed: {e}"))
}

#[tauri::command]
async fn process_page_native(request: Request<'_>) -> Result<Response, String> {
    let (rgba, params): (Vec<u8>, ProcessPageParamsDto) = match request.body() {
        InvokeBody::Raw(bytes) => {
            let raw_params = header_str(&request, "x-params")?;
            let parsed: ProcessPageParamsDto =
                serde_json::from_str(raw_params).map_err(|e| format!("Invalid x-params: {e}"))?;
            (bytes.clone(), parsed)
        }
        InvokeBody::Json(val) => {
            let b64 = val
                .get("payloadB64")
                .and_then(|v| v.as_str())
                .ok_or_else(|| "Missing payloadB64".to_string())?;
            let params_val = val
                .get("params")
                .ok_or_else(|| "Missing params".to_string())?
                .clone();
            let parsed: ProcessPageParamsDto =
                serde_json::from_value(params_val).map_err(|e| format!("Invalid params: {e}"))?;
            (decode_base64(b64)?, parsed)
        }
    };

    let out = tauri::async_runtime::spawn_blocking(move || {
        let preset = FilterPreset::from_str_id(&params.preset)
            .ok_or_else(|| format!("Unsupported filter preset: {}", params.preset))?;
        let quad = [
            Point::new(params.quad[0].x, params.quad[0].y),
            Point::new(params.quad[1].x, params.quad[1].y),
            Point::new(params.quad[2].x, params.quad[2].y),
            Point::new(params.quad[3].x, params.quad[3].y),
        ];
        let adj = Adjustments {
            brightness: params.adj.brightness,
            contrast: params.adj.contrast,
            sharpness: params.adj.sharpness,
        };

        let res = scammer_core::process_page_rgba(
            &rgba,
            params.src_w,
            params.src_h,
            quad,
            params.max_dim,
            preset,
            adj,
            params.rotation,
        )
        .map_err(|e| e.to_string())?;

        let mut buf = Vec::with_capacity(8 + res.data.len());
        buf.extend_from_slice(&res.width.to_le_bytes());
        buf.extend_from_slice(&res.height.to_le_bytes());
        buf.extend_from_slice(&res.data);
        Ok::<Vec<u8>, String>(buf)
    })
    .await
    .map_err(|e| format!("Process task failed: {e}"))??;

    Ok(Response::new(out))
}

#[tauri::command]
async fn export_pdf_native(request: Request<'_>) -> Result<Response, String> {
    let pack = match request.body() {
        InvokeBody::Raw(bytes) => bytes.clone(),
        InvokeBody::Json(val) => {
            let b64 = val
                .get("payloadB64")
                .and_then(|v| v.as_str())
                .ok_or_else(|| "Missing payloadB64".to_string())?;
            decode_base64(b64)?
        }
    };

    let pdf_bytes = tauri::async_runtime::spawn_blocking(move || {
        export_pages_to_pdf_from_pack(&pack).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("PDF export task failed: {e}"))??;

    Ok(Response::new(pdf_bytes))
}

fn save_export_blocking(
    app: &tauri::AppHandle,
    bytes: Vec<u8>,
    raw_name: &str,
    mode: &str,
) -> Result<SaveExportResult, String> {
    let safe_name = sanitize_filename(raw_name);

    if mode == "quick" {
        #[cfg(target_os = "ios")]
        {
            let target_dir = app
                .path()
                .document_dir()
                .or_else(|_| app.path().app_data_dir())
                .map_err(|e| format!("Failed to resolve output directory: {e}"))?;
            std::fs::create_dir_all(&target_dir)
                .map_err(|e| format!("Failed to create output directory: {e}"))?;
            let dest = unique_path_in_dir(&target_dir, &safe_name);
            std::fs::write(&dest, bytes).map_err(|e| format!("Failed to write file: {e}"))?;
            let final_name = dest
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or(&safe_name);
            return Ok(SaveExportResult {
                status: "saved",
                location: format!("Files > On My iPhone > Scammer/{final_name}"),
            });
        }

        #[cfg(not(target_os = "ios"))]
        {
            let target_dir = app
                .path()
                .download_dir()
                .or_else(|_| app.path().app_data_dir())
                .map_err(|e| format!("Failed to resolve output directory: {e}"))?;
            std::fs::create_dir_all(&target_dir)
                .map_err(|e| format!("Failed to create output directory: {e}"))?;
            let dest = unique_path_in_dir(&target_dir, &safe_name);
            std::fs::write(&dest, bytes).map_err(|e| format!("Failed to write file: {e}"))?;
            return Ok(SaveExportResult {
                status: "saved",
                location: dest.display().to_string(),
            });
        }
    }

    #[cfg(target_os = "ios")]
    {
        let doc_dir = app
            .path()
            .document_dir()
            .or_else(|_| app.path().app_data_dir())
            .map_err(|e| format!("Failed to resolve staging directory: {e}"))?;
        std::fs::create_dir_all(&doc_dir)
            .map_err(|e| format!("Failed to create staging directory: {e}"))?;
        let stage_path = unique_path_in_dir(&doc_dir, &safe_name);
        let stage_name = stage_path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or(&safe_name)
            .to_string();
        std::fs::write(&stage_path, &bytes)
            .map_err(|e| format!("Failed to prepare file for export: {e}"))?;

        let picked = app
            .dialog()
            .file()
            .set_file_name(&stage_name)
            .blocking_save_file();

        match picked {
            None => {
                let _ = std::fs::remove_file(&stage_path);
                Ok(SaveExportResult {
                    status: "cancelled",
                    location: String::new(),
                })
            }
            Some(fp) => {
                let same_as_stage = match &fp {
                    FilePath::Path(p) => is_same_file_path(p, &stage_path),
                    FilePath::Url(u) => u
                        .to_file_path()
                        .map(|p| is_same_file_path(&p, &stage_path))
                        .unwrap_or(false),
                };
                if !same_as_stage {
                    let _ = std::fs::remove_file(&stage_path);
                }
                Ok(SaveExportResult {
                    status: "saved",
                    location: format_saved_location(&fp, &safe_name),
                })
            }
        }
    }

    #[cfg(not(target_os = "ios"))]
    {
        use std::io::Write;
        use tauri_plugin_fs::FsExt;

        let mut builder = app.dialog().file().set_file_name(&safe_name);
        if let Some((label, _ext, _mime)) = file_filter_for_name(&safe_name) {
            #[cfg(target_os = "android")]
            {
                builder = builder.add_filter(label, &[_mime]);
            }
            #[cfg(not(target_os = "android"))]
            {
                builder = builder.add_filter(label, &[_ext]);
            }
        }

        let Some(fp) = builder.blocking_save_file() else {
            return Ok(SaveExportResult {
                status: "cancelled",
                location: String::new(),
            });
        };

        let mut opts = tauri_plugin_fs::OpenOptions::new();
        opts.read(false).write(true).create(true).truncate(true);
        let mut file = match app.fs().open(fp.clone(), opts) {
            Ok(f) => f,
            Err(first_err) => {
                let mut fallback = tauri_plugin_fs::OpenOptions::new();
                fallback.read(false).write(true).create(true);
                app.fs()
                    .open(fp.clone(), fallback)
                    .map_err(|_| format!("Failed to open chosen location: {first_err}"))?
            }
        };

        file.write_all(&bytes)
            .map_err(|e| format!("Failed to write file: {e}"))?;
        file.flush()
            .map_err(|e| format!("Failed to flush file: {e}"))?;
        let _ = file.sync_all();

        Ok(SaveExportResult {
            status: "saved",
            location: format_saved_location(&fp, &safe_name),
        })
    }
}

#[tauri::command]
async fn save_export_file_native(
    app: tauri::AppHandle,
    request: Request<'_>,
) -> Result<SaveExportResult, String> {
    let (bytes, raw_name, mode): (Vec<u8>, String, String) = match request.body() {
        InvokeBody::Raw(raw) => {
            let name = header_str(&request, "x-filename")?.to_string();
            let mode = request
                .headers()
                .get("x-save-mode")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("pick")
                .to_string();
            (raw.clone(), name, mode)
        }
        InvokeBody::Json(val) => {
            let b64 = val
                .get("payloadB64")
                .and_then(|v| v.as_str())
                .ok_or_else(|| "Missing payloadB64".to_string())?;
            let name = val
                .get("filename")
                .and_then(|v| v.as_str())
                .unwrap_or("scanned-document.pdf")
                .to_string();
            let mode = val
                .get("mode")
                .and_then(|v| v.as_str())
                .unwrap_or("pick")
                .to_string();
            (decode_base64(b64)?, name, mode)
        }
    };

    tauri::async_runtime::spawn_blocking(move || save_export_blocking(&app, bytes, &raw_name, &mode))
        .await
        .map_err(|e| format!("Save task failed: {e}"))?
}

#[tauri::command]
fn open_external_url_native(app: tauri::AppHandle, url: String) -> Result<(), String> {
    if !url.starts_with("https://github.com/tamaraw01/scammer/") {
        return Err("URL is not allowed".to_string());
    }
    app.opener()
        .open_url(&url, None::<&str>)
        .map_err(|e| format!("Failed to open link: {e}"))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .invoke_handler(tauri::generate_handler![
            detect_corners_native,
            process_page_native,
            export_pdf_native,
            save_export_file_native,
            open_external_url_native
        ])
        .run(tauri::generate_context!())
        .expect("error while running Scammer Tauri application");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitizes_filenames_and_rejects_traversal() {
        assert_eq!(sanitize_filename("../my scan 01.pdf"), "my-scan-01.pdf");
        assert_eq!(sanitize_filename("   "), "scanned-document.pdf");
        assert_eq!(sanitize_filename("folder/receipt_2026.jpg"), "receipt_2026.jpg");
    }

    #[test]
    fn resolves_filters_for_supported_extensions() {
        assert_eq!(
            file_filter_for_name("doc.PDF"),
            Some(("PDF Document", "pdf", "application/pdf"))
        );
        assert_eq!(
            file_filter_for_name("img.webp"),
            Some(("WebP Image", "webp", "image/webp"))
        );
        assert_eq!(
            file_filter_for_name("pages.zip"),
            Some(("ZIP Archive", "zip", "application/zip"))
        );
        assert_eq!(file_filter_for_name("unknown.bin"), None);
    }

    #[test]
    fn formats_android_saf_content_uris_for_display() {
        assert_eq!(
            format_content_uri_location(
                "content://com.android.externalstorage.documents/document/primary%3ADownload%2Ftax-receipt.pdf",
                "tax-receipt.pdf"
            ),
            "Download/tax-receipt.pdf"
        );
        assert_eq!(
            format_content_uri_location(
                "content://com.android.providers.downloads.documents/document/msf%3A1042",
                "tax-receipt.pdf"
            ),
            "tax-receipt.pdf"
        );
    }
}
