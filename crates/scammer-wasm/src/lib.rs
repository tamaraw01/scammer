use std::alloc::Layout;
use std::cell::RefCell;
use std::sync::atomic::{AtomicU32, AtomicUsize, Ordering};

use scammer_core::filters::{apply_adjustments_in_place, apply_preset_in_place};
use scammer_core::geometry::detect_document_corners;
use scammer_core::pdf::export_pages_to_pdf_from_pack;
use scammer_core::{Adjustments, DetectionConfidence, FilterPreset, Point};

thread_local! {
    static LAST_RESULT: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
}

static RESULT_PTR: AtomicUsize = AtomicUsize::new(0);
static RESULT_LEN: AtomicUsize = AtomicUsize::new(0);
static RESULT_W: AtomicU32 = AtomicU32::new(0);
static RESULT_H: AtomicU32 = AtomicU32::new(0);

fn set_result(mut data: Vec<u8>, width: u32, height: u32) {
    data.shrink_to_fit();
    LAST_RESULT.with(|cell| {
        let mut slot = cell.borrow_mut();
        *slot = data;
        RESULT_PTR.store(slot.as_ptr() as usize, Ordering::Relaxed);
        RESULT_LEN.store(slot.len(), Ordering::Relaxed);
    });
    RESULT_W.store(width, Ordering::Relaxed);
    RESULT_H.store(height, Ordering::Relaxed);
}

#[no_mangle]
pub extern "C" fn alloc(len: usize) -> *mut u8 {
    if len == 0 {
        return std::ptr::null_mut();
    }
    let Ok(layout) = Layout::from_size_align(len, 8) else {
        return std::ptr::null_mut();
    };
    unsafe { std::alloc::alloc(layout) }
}

#[no_mangle]
pub extern "C" fn dealloc(ptr: *mut u8, len: usize) {
    if ptr.is_null() || len == 0 {
        return;
    }
    if let Ok(layout) = Layout::from_size_align(len, 8) {
        unsafe { std::alloc::dealloc(ptr, layout) };
    }
}

#[no_mangle]
pub extern "C" fn result_ptr() -> *const u8 {
    RESULT_PTR.load(Ordering::Relaxed) as *const u8
}

#[no_mangle]
pub extern "C" fn result_len() -> usize {
    RESULT_LEN.load(Ordering::Relaxed)
}

#[no_mangle]
pub extern "C" fn result_width() -> u32 {
    RESULT_W.load(Ordering::Relaxed)
}

#[no_mangle]
pub extern "C" fn result_height() -> u32 {
    RESULT_H.load(Ordering::Relaxed)
}

#[no_mangle]
pub extern "C" fn free_result() {
    LAST_RESULT.with(|cell| {
        let mut slot = cell.borrow_mut();
        *slot = Vec::new();
    });
    RESULT_PTR.store(0, Ordering::Relaxed);
    RESULT_LEN.store(0, Ordering::Relaxed);
    RESULT_W.store(0, Ordering::Relaxed);
    RESULT_H.store(0, Ordering::Relaxed);
}

/// Detects 4 corners and writes 8 little-endian f32 coordinates into result buffer.
/// Returns 1 for detected, 0 for fallback, -1 for invalid input.
#[no_mangle]
pub extern "C" fn detect_corners_rgba(ptr: *const u8, width: u32, height: u32) -> i32 {
    if ptr.is_null() || width == 0 || height == 0 {
        return -1;
    }
    let Some(byte_len) = (width as usize).checked_mul(height as usize).and_then(|p| p.checked_mul(4)) else {
        return -1;
    };
    let rgba = unsafe { std::slice::from_raw_parts(ptr, byte_len) };
    let (corners, conf) = detect_document_corners(rgba, width, height);

    let mut out = Vec::with_capacity(32);
    for p in corners {
        out.extend_from_slice(&p.x.to_le_bytes());
        out.extend_from_slice(&p.y.to_le_bytes());
    }
    set_result(out, 4, 1);

    match conf {
        DetectionConfidence::Detected => 1,
        DetectionConfidence::Fallback => 0,
    }
}

#[allow(clippy::too_many_arguments)]
#[no_mangle]
pub extern "C" fn process_page_rgba(
    ptr: *const u8,
    src_w: u32,
    src_h: u32,
    tl_x: f32,
    tl_y: f32,
    tr_x: f32,
    tr_y: f32,
    br_x: f32,
    br_y: f32,
    bl_x: f32,
    bl_y: f32,
    max_dim: u32,
    preset: u32,
    brightness: f32,
    contrast: f32,
    sharpness: f32,
    rotation: u32,
) -> i32 {
    if ptr.is_null() || src_w == 0 || src_h == 0 || max_dim == 0 {
        return 0;
    }
    let Some(byte_len) = (src_w as usize).checked_mul(src_h as usize).and_then(|p| p.checked_mul(4)) else {
        return 0;
    };
    let Some(filter_preset) = u8::try_from(preset).ok().and_then(FilterPreset::from_u8) else {
        return 0;
    };
    let Ok(rot_u16) = u16::try_from(rotation) else {
        return 0;
    };

    let rgba = unsafe { std::slice::from_raw_parts(ptr, byte_len) };
    let quad = [
        Point::new(tl_x, tl_y),
        Point::new(tr_x, tr_y),
        Point::new(br_x, br_y),
        Point::new(bl_x, bl_y),
    ];
    let adj = Adjustments {
        brightness,
        contrast,
        sharpness,
    };

    match scammer_core::process_page_rgba(rgba, src_w, src_h, quad, max_dim, filter_preset, adj, rot_u16) {
        Ok(res) => {
            set_result(res.data, res.width, res.height);
            1
        }
        Err(_) => 0,
    }
}

#[allow(clippy::too_many_arguments)]
#[no_mangle]
pub extern "C" fn warp_rotate_rgba(
    ptr: *const u8,
    src_w: u32,
    src_h: u32,
    tl_x: f32,
    tl_y: f32,
    tr_x: f32,
    tr_y: f32,
    br_x: f32,
    br_y: f32,
    bl_x: f32,
    bl_y: f32,
    max_dim: u32,
    rotation: u32,
) -> i32 {
    if ptr.is_null() || src_w == 0 || src_h == 0 || max_dim == 0 {
        return 0;
    }
    let Some(byte_len) = (src_w as usize).checked_mul(src_h as usize).and_then(|p| p.checked_mul(4)) else {
        return 0;
    };
    let Ok(rot_u16) = u16::try_from(rotation) else {
        return 0;
    };
    let rgba = unsafe { std::slice::from_raw_parts(ptr, byte_len) };
    let quad = [
        Point::new(tl_x, tl_y),
        Point::new(tr_x, tr_y),
        Point::new(br_x, br_y),
        Point::new(bl_x, bl_y),
    ];

    match scammer_core::warp_and_rotate_rgba(rgba, src_w, src_h, quad, max_dim, rot_u16) {
        Ok(res) => {
            set_result(res.data, res.width, res.height);
            1
        }
        Err(_) => 0,
    }
}

/// Applies one preset filter pass strictly in-place inside `ptr` to avoid extra WASM allocations.
#[no_mangle]
pub extern "C" fn apply_preset_rgba(ptr: *mut u8, width: u32, height: u32, preset: u32) -> i32 {
    if ptr.is_null() || width == 0 || height == 0 {
        return 0;
    }
    let Some(byte_len) = (width as usize).checked_mul(height as usize).and_then(|p| p.checked_mul(4)) else {
        return 0;
    };
    let Some(filter_preset) = u8::try_from(preset).ok().and_then(FilterPreset::from_u8) else {
        return 0;
    };
    let rgba = unsafe { std::slice::from_raw_parts_mut(ptr, byte_len) };
    if apply_preset_in_place(rgba, width, height, filter_preset).is_ok() {
        1
    } else {
        0
    }
}

/// Applies brightness/contrast/sharpness strictly in-place inside `ptr` to avoid extra WASM allocations.
#[no_mangle]
pub extern "C" fn apply_adjustments_rgba(
    ptr: *mut u8,
    width: u32,
    height: u32,
    brightness: f32,
    contrast: f32,
    sharpness: f32,
) -> i32 {
    if ptr.is_null() || width == 0 || height == 0 {
        return 0;
    }
    let Some(byte_len) = (width as usize).checked_mul(height as usize).and_then(|p| p.checked_mul(4)) else {
        return 0;
    };
    let rgba = unsafe { std::slice::from_raw_parts_mut(ptr, byte_len) };
    let adj = Adjustments {
        brightness,
        contrast,
        sharpness,
    };
    if apply_adjustments_in_place(rgba, width, height, adj).is_ok() {
        1
    } else {
        0
    }
}

#[no_mangle]
pub extern "C" fn export_pdf_pack(ptr: *const u8, len: usize) -> i32 {
    if ptr.is_null() || len < 8 {
        return 0;
    }
    let pack = unsafe { std::slice::from_raw_parts(ptr, len) };
    match export_pages_to_pdf_from_pack(pack) {
        Ok(pdf_bytes) => {
            let byte_len = pdf_bytes.len() as u32;
            set_result(pdf_bytes, byte_len, 1);
            1
        }
        Err(_) => 0,
    }
}
