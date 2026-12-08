use std::fmt::Write as _;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum PdfPageSize {
    Auto = 0,
    A4 = 1,
    Letter = 2,
    Legal = 3,
    F4 = 4,
    A5 = 5,
    A3 = 6,
    B5 = 7,
    Executive = 8,
    A6 = 9,
    Photo4x6 = 10,
    Square = 11,
}

impl PdfPageSize {
    pub fn from_u8(val: u8) -> Option<Self> {
        match val {
            0 => Some(Self::Auto),
            1 => Some(Self::A4),
            2 => Some(Self::Letter),
            3 => Some(Self::Legal),
            4 => Some(Self::F4),
            5 => Some(Self::A5),
            6 => Some(Self::A3),
            7 => Some(Self::B5),
            8 => Some(Self::Executive),
            9 => Some(Self::A6),
            10 => Some(Self::Photo4x6),
            11 => Some(Self::Square),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum PdfOrientation {
    Auto = 0,
    Portrait = 1,
    Landscape = 2,
}

impl PdfOrientation {
    pub fn from_u8(val: u8) -> Option<Self> {
        match val {
            0 => Some(Self::Auto),
            1 => Some(Self::Portrait),
            2 => Some(Self::Landscape),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PdfOptions {
    pub page_size: PdfPageSize,
    pub orientation: PdfOrientation,
    pub margin_pt: u16,
}

pub struct PdfPageInput<'a> {
    pub jpeg_bytes: &'a [u8],
    pub pixel_width: u32,
    pub pixel_height: u32,
}

pub fn resolve_pdf_page_dimensions(pixel_width: u32, pixel_height: u32, options: PdfOptions) -> (u32, u32) {
    let safe_w = pixel_width.max(1);
    let safe_h = pixel_height.max(1);
    let is_image_landscape = safe_w > safe_h;

    if options.page_size == PdfPageSize::Auto {
        let px_to_pt = 72.0_f64 / 150.0_f64;
        let base_w = ((safe_w as f64 * px_to_pt).round() as u32).max(144);
        let base_h = ((safe_h as f64 * px_to_pt).round() as u32).max(144);
        if options.orientation == PdfOrientation::Portrait && base_w > base_h {
            return (base_h, base_w);
        }
        if options.orientation == PdfOrientation::Landscape && base_h > base_w {
            return (base_h, base_w);
        }
        return (base_w, base_h);
    }

    let (base_w, base_h) = match options.page_size {
        PdfPageSize::A4 => (595u32, 842u32),
        PdfPageSize::Letter => (612u32, 792u32),
        PdfPageSize::Legal => (612u32, 1008u32),
        PdfPageSize::F4 => (610u32, 935u32),
        PdfPageSize::A5 => (420u32, 595u32),
        PdfPageSize::A3 => (842u32, 1191u32),
        PdfPageSize::B5 => (499u32, 709u32),
        PdfPageSize::Executive => (522u32, 756u32),
        PdfPageSize::A6 => (298u32, 420u32),
        PdfPageSize::Photo4x6 => (288u32, 432u32),
        PdfPageSize::Square => (600u32, 600u32),
        PdfPageSize::Auto => unreachable!(),
    };
    let use_landscape =
        options.orientation == PdfOrientation::Landscape || (options.orientation == PdfOrientation::Auto && is_image_landscape);
    if use_landscape {
        (base_h, base_w)
    } else {
        (base_w, base_h)
    }
}

/// Builds a PDF 1.4 binary with JPEG DCTDecode image XObjects and bottom-up page coordinates.
pub fn export_pages_to_pdf(pages: &[PdfPageInput<'_>], options: PdfOptions) -> Result<Vec<u8>, &'static str> {
    if pages.is_empty() {
        return Err("No pages provided for PDF export");
    }

    let page_count = pages.len();
    let est_jpeg: usize = pages.iter().map(|p| p.jpeg_bytes.len()).sum();
    let mut out = Vec::with_capacity(est_jpeg + page_count * 384 + 512);
    let total_objects = 2 + page_count * 3;
    let mut offsets = vec![0usize; total_objects + 1];

    out.extend_from_slice(b"%PDF-1.4\n%\xE2\xE3\xCF\xD3\n");

    offsets[1] = out.len();
    out.extend_from_slice(b"1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n");

    offsets[2] = out.len();
    let mut kids = String::with_capacity(page_count * 8);
    for i in 0..page_count {
        if i > 0 {
            kids.push(' ');
        }
        let _ = write!(&mut kids, "{} 0 R", 3 + i * 3);
    }
    let pages_obj = format!("2 0 obj\n<< /Type /Pages /Kids [{kids}] /Count {page_count} >>\nendobj\n");
    out.extend_from_slice(pages_obj.as_bytes());

    let margin = options.margin_pt as f64;
    let mut scratch = String::with_capacity(256);

    for (i, page) in pages.iter().enumerate() {
        if page.pixel_width == 0 || page.pixel_height == 0 || page.jpeg_bytes.is_empty() {
            return Err("Invalid PDF page image input");
        }
        let page_obj_id = 3 + i * 3;
        let content_obj_id = page_obj_id + 1;
        let image_obj_id = page_obj_id + 2;
        let img_idx = i + 1;

        let (page_w, page_h) = resolve_pdf_page_dimensions(page.pixel_width, page.pixel_height, options);
        let avail_w = (page_w as f64 - margin * 2.0).max(36.0);
        let avail_h = (page_h as f64 - margin * 2.0).max(36.0);
        let pw = page.pixel_width as f64;
        let ph = page.pixel_height as f64;
        let scale = (avail_w / pw).min(avail_h / ph);
        let draw_w = pw * scale;
        let draw_h = ph * scale;
        let draw_x = margin + (avail_w - draw_w) * 0.5;
        // PDF coordinate origin is at the bottom-left corner of the MediaBox.
        let draw_y = margin + (avail_h - draw_h) * 0.5;

        scratch.clear();
        let _ = write!(
            &mut scratch,
            "q\n{draw_w:.2} 0 0 {draw_h:.2} {draw_x:.2} {draw_y:.2} cm\n/Im{img_idx} Do\nQ\n"
        );
        let content_len = scratch.len();

        offsets[page_obj_id] = out.len();
        let page_header = format!(
            "{page_obj_id} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 {page_w} {page_h}] /Resources << /XObject << /Im{img_idx} {image_obj_id} 0 R >> >> /Contents {content_obj_id} 0 R >>\nendobj\n"
        );
        out.extend_from_slice(page_header.as_bytes());

        offsets[content_obj_id] = out.len();
        let content_header = format!("{content_obj_id} 0 obj\n<< /Length {content_len} >>\nstream\n");
        out.extend_from_slice(content_header.as_bytes());
        out.extend_from_slice(scratch.as_bytes());
        out.extend_from_slice(b"endstream\nendobj\n");

        offsets[image_obj_id] = out.len();
        let img_header = format!(
            "{image_obj_id} 0 obj\n<< /Type /XObject /Subtype /Image /Width {} /Height {} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length {} >>\nstream\n",
            page.pixel_width,
            page.pixel_height,
            page.jpeg_bytes.len()
        );
        out.extend_from_slice(img_header.as_bytes());
        out.extend_from_slice(page.jpeg_bytes);
        out.extend_from_slice(b"\nendstream\nendobj\n");
    }

    let xref_pos = out.len();
    scratch.clear();
    let _ = writeln!(&mut scratch, "xref\n0 {}", total_objects + 1);
    scratch.push_str("0000000000 65535 f \n");
    for offset in offsets.iter().skip(1) {
        let _ = writeln!(&mut scratch, "{offset:010} 00000 n ");
    }
    let _ = writeln!(
        &mut scratch,
        "trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{xref_pos}\n%%EOF",
        total_objects + 1
    );
    out.extend_from_slice(scratch.as_bytes());

    Ok(out)
}

fn read_u32_le(bytes: &[u8], cursor: &mut usize) -> Result<u32, &'static str> {
    let end = cursor.checked_add(4).ok_or("Pack offset overflow")?;
    let slice = bytes.get(*cursor..end).ok_or("Unexpected EOF reading u32")?;
    *cursor = end;
    Ok(u32::from_le_bytes([slice[0], slice[1], slice[2], slice[3]]))
}

fn read_u16_le(bytes: &[u8], cursor: &mut usize) -> Result<u16, &'static str> {
    let end = cursor.checked_add(2).ok_or("Pack offset overflow")?;
    let slice = bytes.get(*cursor..end).ok_or("Unexpected EOF reading u16")?;
    *cursor = end;
    Ok(u16::from_le_bytes([slice[0], slice[1]]))
}

/// Decodes the compact little-endian page pack and builds the PDF bytes.
pub fn export_pages_to_pdf_from_pack(pack: &[u8]) -> Result<Vec<u8>, &'static str> {
    if pack.len() < 8 {
        return Err("PDF binary pack header too short");
    }
    let mut cursor = 0usize;
    let page_count = read_u32_le(pack, &mut cursor)? as usize;
    let page_size = PdfPageSize::from_u8(*pack.get(cursor).ok_or("Missing page_size")?)
        .ok_or("Invalid page_size byte")?;
    let orientation = PdfOrientation::from_u8(*pack.get(cursor + 1).ok_or("Missing orientation")?)
        .ok_or("Invalid orientation byte")?;
    cursor += 2;
    let margin_pt = read_u16_le(pack, &mut cursor)?;

    if page_count == 0 || page_count > 5000 {
        return Err("Invalid PDF page count");
    }

    let mut pages = Vec::with_capacity(page_count);
    for _ in 0..page_count {
        let pixel_width = read_u32_le(pack, &mut cursor)?;
        let pixel_height = read_u32_le(pack, &mut cursor)?;
        let jpeg_len = read_u32_le(pack, &mut cursor)? as usize;
        let end = cursor.checked_add(jpeg_len).ok_or("JPEG slice overflow")?;
        let jpeg_bytes = pack.get(cursor..end).ok_or("Truncated JPEG bytes in pack")?;
        cursor = end;
        pages.push(PdfPageInput {
            jpeg_bytes,
            pixel_width,
            pixel_height,
        });
    }

    export_pages_to_pdf(
        &pages,
        PdfOptions {
            page_size,
            orientation,
            margin_pt,
        },
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn generates_multipage_pdf_with_valid_xref_offsets() {
        let fake_jpeg_1 = [0xffu8, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9];
        let fake_jpeg_2 = [0xffu8, 0xd8, 0xff, 0xd9];
        let pages = [
            PdfPageInput {
                jpeg_bytes: &fake_jpeg_1,
                pixel_width: 800,
                pixel_height: 1100,
            },
            PdfPageInput {
                jpeg_bytes: &fake_jpeg_2,
                pixel_width: 1200,
                pixel_height: 800,
            },
        ];
        let pdf = export_pages_to_pdf(
            &pages,
            PdfOptions {
                page_size: PdfPageSize::A4,
                orientation: PdfOrientation::Auto,
                margin_pt: 18,
            },
        )
        .expect("pdf generated");

        let text = String::from_utf8_lossy(&pdf);
        assert!(text.starts_with("%PDF-1.4"));
        assert!(text.contains("/Count 2"));
        assert!(text.contains("/MediaBox [0 0 595 842]"));
        assert!(text.contains("/MediaBox [0 0 842 595]"));

        for id in 1..=8 {
            let needle = format!("{id} 0 obj");
            let actual_pos = pdf
                .windows(needle.len())
                .position(|w| w == needle.as_bytes())
                .unwrap_or_else(|| panic!("missing {needle}"));
            let xref_line = format!("{actual_pos:010} 00000 n ");
            assert!(text.contains(&xref_line), "missing xref entry {xref_line}");
        }
    }

    #[test]
    fn decodes_binary_pack_and_builds_pdf() {
        let jpeg = [0xffu8, 0xd8, 0xff, 0xd9];
        let mut pack = Vec::new();
        pack.extend_from_slice(&1u32.to_le_bytes());
        pack.push(PdfPageSize::Letter as u8);
        pack.push(PdfOrientation::Portrait as u8);
        pack.extend_from_slice(&0u16.to_le_bytes());
        pack.extend_from_slice(&600u32.to_le_bytes());
        pack.extend_from_slice(&900u32.to_le_bytes());
        pack.extend_from_slice(&(jpeg.len() as u32).to_le_bytes());
        pack.extend_from_slice(&jpeg);

        let pdf = export_pages_to_pdf_from_pack(&pack).expect("pack valid");
        let text = String::from_utf8_lossy(&pdf);
        assert!(text.contains("/MediaBox [0 0 612 792]"));
    }

    #[test]
    fn resolves_all_expanded_page_sizes_and_zero_or_wide_margins() {
        let cases = [
            (PdfPageSize::F4, 610, 935),
            (PdfPageSize::Legal, 612, 1008),
            (PdfPageSize::A5, 420, 595),
            (PdfPageSize::A3, 842, 1191),
            (PdfPageSize::B5, 499, 709),
            (PdfPageSize::Executive, 522, 756),
            (PdfPageSize::A6, 298, 420),
            (PdfPageSize::Photo4x6, 288, 432),
            (PdfPageSize::Square, 600, 600),
        ];

        for (size, expected_w, expected_h) in cases {
            let dims_portrait = resolve_pdf_page_dimensions(
                800,
                1200,
                PdfOptions {
                    page_size: size,
                    orientation: PdfOrientation::Auto,
                    margin_pt: 0,
                },
            );
            assert_eq!(dims_portrait, (expected_w, expected_h));

            let dims_landscape = resolve_pdf_page_dimensions(
                800,
                1200,
                PdfOptions {
                    page_size: size,
                    orientation: PdfOrientation::Landscape,
                    margin_pt: 72,
                },
            );
            assert_eq!(dims_landscape, (expected_h, expected_w));
        }

        let auto_dims = resolve_pdf_page_dimensions(
            1500,
            1000,
            PdfOptions {
                page_size: PdfPageSize::Auto,
                orientation: PdfOrientation::Auto,
                margin_pt: 0,
            },
        );
        assert_eq!(auto_dims, (720, 480));

        let fake_jpeg = [0xffu8, 0xd8, 0xff, 0xd9];
        let mut pack = Vec::new();
        pack.extend_from_slice(&1u32.to_le_bytes());
        pack.push(PdfPageSize::F4 as u8);
        pack.push(PdfOrientation::Auto as u8);
        pack.extend_from_slice(&72u16.to_le_bytes());
        pack.extend_from_slice(&800u32.to_le_bytes());
        pack.extend_from_slice(&1200u32.to_le_bytes());
        pack.extend_from_slice(&(fake_jpeg.len() as u32).to_le_bytes());
        pack.extend_from_slice(&fake_jpeg);

        let f4_pdf = export_pages_to_pdf_from_pack(&pack).expect("f4 pack valid");
        let f4_text = String::from_utf8_lossy(&f4_pdf);
        assert!(f4_text.contains("/MediaBox [0 0 610 935]"));
    }
}
