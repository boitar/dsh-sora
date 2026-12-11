#!/usr/bin/env python3
"""
Cross-platform native brand icon generator for DSH Sora (zero CGO).

From a single vector SVG (`assets/brand/dsh-sora-logo.svg` or overlay override):
  1. Renders a crisp 1024x1024 RGBA PNG using macOS Quick Look (`qlmanage`) with
     explicit 1024x1024 SVG root dimensions (or `rsvg-convert` / `magick` when
     running on Linux).
  2. Builds a standard macOS `AppIcon.icns` via `.iconset` + `iconutil`.
  3. Builds a multi-resolution Windows `.ico` (16, 32, 48, 64, 128, 256 px).
  4. Emits a pure-Python Windows amd64 COFF `.syso` resource object embedding
     `RT_GROUP_ICON` + `RT_ICON` for `CGO_ENABLED=0 GOOS=windows GOARCH=amd64 go build`.
"""

from __future__ import annotations

import hashlib
import io
import json
import re
import shutil
import struct
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Iterable

DEFAULT_SVG_REL = Path("assets") / "brand" / "dsh-sora-logo.svg"
ICONSET_SIZES: tuple[tuple[str, int], ...] = (
    ("icon_16x16.png", 16),
    ("icon_16x16@2x.png", 32),
    ("icon_32x32.png", 32),
    ("icon_32x32@2x.png", 64),
    ("icon_128x128.png", 128),
    ("icon_128x128@2x.png", 256),
    ("icon_256x256.png", 256),
    ("icon_256x256@2x.png", 512),
    ("icon_512x512.png", 512),
    ("icon_512x512@2x.png", 1024),
)
ICO_SIZES: tuple[int, ...] = (16, 32, 48, 64, 128, 256)

# PE/COFF & Win32 resource constants
IMAGE_FILE_MACHINE_AMD64 = 0x8664
IMAGE_SCN_CNT_INITIALIZED_DATA = 0x00000040
IMAGE_SCN_MEM_READ = 0x40000000
IMAGE_REL_AMD64_ADDR32NB = 0x0003
IMAGE_SYM_CLASS_STATIC = 3
RT_ICON = 3
RT_GROUP_ICON = 14
LANG_EN_US = 0x0409


def resolve_contained_overlay_path(overlay_root: Path, raw_rel: str, *, field_name: str = "brand.brandLogoPath") -> Path:
    """
    Resolve a relative path strictly inside `overlay_root`, rejecting absolute paths,
    `..` traversal, and symlinks pointing outside `overlay_root`.
    """
    ov_root = overlay_root.resolve()
    rel_text = raw_rel.strip()
    if not rel_text or "\x00" in rel_text:
        raise ValueError(f"Invalid empty or NUL {field_name} in overlay")
    candidate_rel = Path(rel_text)
    if candidate_rel.is_absolute() or (len(rel_text) >= 2 and rel_text[1] == ":"):
        raise ValueError(f"Overlay {field_name} must be a relative path inside the overlay directory: {raw_rel!r}")
    resolved = (ov_root / candidate_rel).resolve()
    try:
        resolved.relative_to(ov_root)
    except ValueError as exc:
        raise ValueError(
            f"Overlay {field_name} escapes overlay directory ({ov_root}): {raw_rel!r} -> {resolved}"
        ) from exc
    if not resolved.is_file():
        raise FileNotFoundError(f"Overlay {field_name} does not exist: {resolved}")
    return resolved


def resolve_brand_svg(repo_dir: Path, overlay_dir: Path | None = None) -> Path:
    """
    Resolve brand SVG with priority:
      1. `brand.brandLogoPath` inside `<overlay>/overlay.json` (must be relative & contained inside overlay_dir)
      2. `<overlay>/icon.svg` (must be contained inside overlay_dir)
      3. Open-source default `assets/brand/dsh-sora-logo.svg`
    """
    if overlay_dir is not None:
        ov_root = overlay_dir.resolve()
        ov_json = ov_root / "overlay.json"
        if ov_json.is_file():
            try:
                data = json.loads(ov_json.read_text(encoding="utf-8"))
            except json.JSONDecodeError:
                data = {}
            logo_raw = (data.get("brand") or {}).get("brandLogoPath")
            if isinstance(logo_raw, str) and logo_raw.strip():
                return resolve_contained_overlay_path(ov_root, logo_raw, field_name="brand.brandLogoPath")
        cand = ov_root / "icon.svg"
        if cand.exists():
            return resolve_contained_overlay_path(ov_root, "icon.svg", field_name="icon.svg")
    default_svg = repo_dir.resolve() / DEFAULT_SVG_REL
    if not default_svg.is_file():
        raise FileNotFoundError(f"Default brand SVG not found: {default_svg}")
    return default_svg


def _scale_svg_dimensions(svg_text: str, size: int) -> str:
    """Ensure root <svg> carries explicit width/height=size so qlmanage fills the canvas."""
    def _patch_open_tag(match: re.Match[str]) -> str:
        tag = match.group(0)
        if re.search(r'\bwidth\s*=', tag):
            tag = re.sub(r'\bwidth\s*=\s*"[^"]*"', f'width="{size}"', tag, count=1)
        else:
            tag = tag[:-1] + f' width="{size}">'
        if re.search(r'\bheight\s*=', tag):
            tag = re.sub(r'\bheight\s*=\s*"[^"]*"', f'height="{size}"', tag, count=1)
        else:
            tag = tag[:-1] + f' height="{size}">'
        return tag

    return re.sub(r"<svg\b[^>]*>", _patch_open_tag, svg_text, count=1)


def render_svg_to_png(svg_path: Path, out_png: Path, size: int = 1024) -> Path:
    """Render an SVG vector file into a crisp `size x size` RGBA PNG."""
    svg_text = svg_path.read_text(encoding="utf-8")
    scaled_svg = _scale_svg_dimensions(svg_text, size)
    out_png.parent.mkdir(parents=True, exist_ok=True)

    with tempfile.TemporaryDirectory(prefix="dsh-sora-svg-") as tmp:
        tmp_dir = Path(tmp)
        tmp_svg = tmp_dir / "logo.svg"
        tmp_svg.write_text(scaled_svg, encoding="utf-8")

        if rsvg := shutil.which("rsvg-convert"):
            subprocess.run(
                [rsvg, "-w", str(size), "-h", str(size), "-o", str(out_png), str(tmp_svg)],
                check=True,
                capture_output=True,
                text=True,
            )
            return out_png

        if sys.platform == "darwin" and shutil.which("qlmanage"):
            subprocess.run(
                ["qlmanage", "-t", "-s", str(size), "-o", str(tmp_dir), str(tmp_svg)],
                check=True,
                capture_output=True,
                text=True,
            )
            generated = tmp_dir / "logo.svg.png"
            if not generated.is_file():
                raise RuntimeError(f"qlmanage did not produce expected PNG for {svg_path}")
            shutil.copy2(generated, out_png)
            return out_png

        if magick := (shutil.which("magick") or shutil.which("convert")):
            subprocess.run(
                [magick, "-background", "none", "-density", "384", str(tmp_svg), "-resize", f"{size}x{size}", str(out_png)],
                check=True,
                capture_output=True,
                text=True,
            )
            return out_png

    raise RuntimeError("No SVG renderer available (need rsvg-convert, macOS qlmanage, or ImageMagick)")


def _resize_png(master_png: Path, out_png: Path, size: int) -> None:
    try:
        from PIL import Image
    except ImportError:
        Image = None  # type: ignore[assignment]

    if Image is not None:
        with Image.open(master_png) as img:
            rgba = img.convert("RGBA")
            resized = rgba.resize((size, size), Image.Resampling.LANCZOS)
            resized.save(out_png, format="PNG")
        return

    if sys.platform == "darwin" and shutil.which("sips"):
        subprocess.run(
            ["sips", "-z", str(size), str(size), str(master_png), "--out", str(out_png)],
            check=True,
            capture_output=True,
            text=True,
        )
        return

    raise RuntimeError("Need Pillow or macOS sips to resize PNG icon frames")


def build_macos_icns(svg_path: Path, out_icns: Path, cache_dir: Path | None = None) -> Path:
    """Build a standard macOS `AppIcon.icns` from `svg_path`."""
    if sys.platform != "darwin" or not shutil.which("iconutil"):
        raise RuntimeError("macOS iconutil is required to build .icns")

    svg_hash = hashlib.sha256(svg_path.read_bytes()).hexdigest()[:16]
    cached_icns = (cache_dir / "brand" / f"AppIcon-{svg_hash}.icns") if cache_dir else None
    if cached_icns is not None and cached_icns.is_file():
        out_icns.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(cached_icns, out_icns)
        return out_icns

    with tempfile.TemporaryDirectory(prefix="dsh-sora-icns-") as tmp:
        tmp_dir = Path(tmp)
        master_png = render_svg_to_png(svg_path, tmp_dir / "master-1024.png", size=1024)
        iconset_dir = tmp_dir / "AppIcon.iconset"
        iconset_dir.mkdir()
        for fname, px in ICONSET_SIZES:
            _resize_png(master_png, iconset_dir / fname, px)

        out_icns.parent.mkdir(parents=True, exist_ok=True)
        subprocess.run(
            ["iconutil", "-c", "icns", str(iconset_dir), "-o", str(out_icns)],
            check=True,
            capture_output=True,
            text=True,
        )

    if cached_icns is not None:
        cached_icns.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(out_icns, cached_icns)
    return out_icns


def _encode_png_frame(master_png: Path, size: int) -> bytes:
    from PIL import Image

    with Image.open(master_png) as img:
        rgba = img.convert("RGBA").resize((size, size), Image.Resampling.LANCZOS)
        buf = io.BytesIO()
        rgba.save(buf, format="PNG")
        return buf.getvalue()


def _encode_bmp_ico_frame(master_png: Path, size: int) -> bytes:
    """Encode a 32-bit BGRA DIB (BITMAPINFOHEADER + XOR + AND mask) for maximum Windows compat."""
    from PIL import Image

    with Image.open(master_png) as img:
        rgba = img.convert("RGBA").resize((size, size), Image.Resampling.LANCZOS)
        raw = rgba.tobytes()

    # BMP DIB stores rows bottom-up in BGRA order
    xor_rows = bytearray()
    and_stride = ((size + 31) // 32) * 4
    and_rows = bytearray()

    for y in range(size - 1, -1, -1):
        row_and = bytearray(and_stride)
        for x in range(size):
            off = (y * size + x) * 4
            r, g, b, a = raw[off], raw[off + 1], raw[off + 2], raw[off + 3]
            xor_rows.extend((b, g, r, a))
            if a == 0:
                row_and[x >> 3] |= 0x80 >> (x & 7)
        and_rows.extend(row_and)

    # BITMAPINFOHEADER (40 bytes): biHeight is 2 * height (XOR + AND)
    header = struct.pack(
        "<IiiHHIIiiII",
        40,              # biSize
        size,            # biWidth
        size * 2,        # biHeight
        1,               # biPlanes
        32,              # biBitCount
        0,               # biCompression (BI_RGB)
        len(xor_rows) + len(and_rows),  # biSizeImage
        0,               # biXPelsPerMeter
        0,               # biYPelsPerMeter
        0,               # biClrUsed
        0,               # biClrImportant
    )
    return header + bytes(xor_rows) + bytes(and_rows)


def build_windows_ico(
    svg_path: Path,
    out_ico: Path,
    sizes: Iterable[int] = ICO_SIZES,
    cache_dir: Path | None = None,
) -> Path:
    """Build a multi-size Windows `.ico` (16/32/48/64/128 DIB + 256 PNG)."""
    size_list = tuple(sizes)
    svg_hash = hashlib.sha256(svg_path.read_bytes()).hexdigest()[:16]
    cached_ico = (cache_dir / "brand" / f"AppIcon-{svg_hash}.ico") if cache_dir else None
    if cached_ico is not None and cached_ico.is_file() and size_list == ICO_SIZES:
        out_ico.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(cached_ico, out_ico)
        return out_ico

    with tempfile.TemporaryDirectory(prefix="dsh-sora-ico-") as tmp:
        master_png = render_svg_to_png(svg_path, Path(tmp) / "master-1024.png", size=1024)
        frames: list[tuple[int, bytes]] = []
        for sz in size_list:
            # 256x256 uses PNG per Vista+ ICO standard; smaller frames use 32-bit DIB for universal Explorer compat
            payload = _encode_png_frame(master_png, sz) if sz >= 256 else _encode_bmp_ico_frame(master_png, sz)
            frames.append((sz, payload))

    header = struct.pack("<HHH", 0, 1, len(frames))
    dir_entries = bytearray()
    data_offset = 6 + 16 * len(frames)
    blob = bytearray()
    for sz, payload in frames:
        w = 0 if sz >= 256 else sz
        h = 0 if sz >= 256 else sz
        dir_entries.extend(struct.pack("<BBBBHHII", w, h, 0, 0, 1, 32, len(payload), data_offset))
        blob.extend(payload)
        data_offset += len(payload)

    out_ico.parent.mkdir(parents=True, exist_ok=True)
    out_ico.write_bytes(header + bytes(dir_entries) + bytes(blob))
    if cached_ico is not None and size_list == ICO_SIZES:
        cached_ico.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(out_ico, cached_ico)
    return out_ico


def parse_ico_images(ico_bytes: bytes) -> list[dict[str, int | bytes]]:
    """Parse an `.ico` payload into directory metadata and image frames."""
    if len(ico_bytes) < 6:
        raise ValueError("ICO data too short")
    reserved, ico_type, count = struct.unpack_from("<HHH", ico_bytes, 0)
    if reserved != 0 or ico_type != 1 or count == 0:
        raise ValueError(f"Invalid ICO header: reserved={reserved}, type={ico_type}, count={count}")

    entries: list[dict[str, int | bytes]] = []
    for idx in range(count):
        off = 6 + idx * 16
        w, h, colors, res, planes, bit_count, size, img_off = struct.unpack_from("<BBBBHHII", ico_bytes, off)
        if img_off + size > len(ico_bytes):
            raise ValueError(f"ICO entry {idx} out of bounds")
        entries.append(
            {
                "width": w,
                "height": h,
                "colorCount": colors,
                "reserved": res,
                "planes": planes or 1,
                "bitCount": bit_count or 32,
                "data": ico_bytes[img_off : img_off + size],
            }
        )
    return entries


def build_windows_icon_syso(ico_path: Path, out_syso: Path) -> Path:
    """
    Generate a standard Windows amd64 COFF `.syso` file containing a `.rsrc`
    section with `RT_ICON` (3) and `RT_GROUP_ICON` (14) for `go build`.
    """
    ico_entries = parse_ico_images(ico_path.read_bytes())
    n_icons = len(ico_entries)

    # Build RT_GROUP_ICON payload (ICONDIR + GRPICONDIRENTRY[])
    group_payload = bytearray(struct.pack("<HHH", 0, 1, n_icons))
    for i, entry in enumerate(ico_entries, start=1):
        data = entry["data"]
        assert isinstance(data, bytes)
        group_payload.extend(
            struct.pack(
                "<BBBBHHIH",
                int(entry["width"]),
                int(entry["height"]),
                int(entry["colorCount"]),
                int(entry["reserved"]),
                int(entry["planes"]),
                int(entry["bitCount"]),
                len(data),
                i,
            )
        )

    # Resource directory layout:
    #   Root dir (2 entries: RT_ICON=3, RT_GROUP_ICON=14)
    #   Level-2 RT_ICON dir (n_icons entries: IDs 1..n_icons)
    #   Level-2 RT_GROUP_ICON dir (1 entry: ID=1)
    #   Level-3 lang dirs (n_icons + 1 dirs, each 1 entry: LANG_EN_US)
    #   IMAGE_RESOURCE_DATA_ENTRY array (n_icons + 1 entries, 16 bytes each)
    #   4-byte aligned raw resource payloads
    def _dir_size(n_entries: int) -> int:
        return 16 + 8 * n_entries

    off_root = 0
    off_l2_icon = off_root + _dir_size(2)
    off_l2_group = off_l2_icon + _dir_size(n_icons)
    off_l3_base = off_l2_group + _dir_size(1)
    off_data_entries = off_l3_base + (n_icons + 1) * _dir_size(1)
    off_payloads_start = off_data_entries + (n_icons + 1) * 16

    rsrc = bytearray()

    def _pack_dir_header(n_id: int) -> bytes:
        return struct.pack("<IIHHHH", 0, 0, 0, 0, 0, n_id)

    def _pack_dir_entry(res_id: int, offset: int, is_dir: bool) -> bytes:
        return struct.pack("<II", res_id, offset | (0x80000000 if is_dir else 0))

    # Root directory
    rsrc.extend(_pack_dir_header(2))
    rsrc.extend(_pack_dir_entry(RT_ICON, off_l2_icon, True))
    rsrc.extend(_pack_dir_entry(RT_GROUP_ICON, off_l2_group, True))

    # Level-2 RT_ICON directory
    rsrc.extend(_pack_dir_header(n_icons))
    for i in range(n_icons):
        rsrc.extend(_pack_dir_entry(i + 1, off_l3_base + i * _dir_size(1), True))

    # Level-2 RT_GROUP_ICON directory
    rsrc.extend(_pack_dir_header(1))
    rsrc.extend(_pack_dir_entry(1, off_l3_base + n_icons * _dir_size(1), True))

    # Level-3 language directories (0..n_icons-1 for icons, n_icons for group icon)
    for i in range(n_icons + 1):
        rsrc.extend(_pack_dir_header(1))
        rsrc.extend(_pack_dir_entry(LANG_EN_US, off_data_entries + i * 16, False))

    assert len(rsrc) == off_data_entries

    # Assemble payloads and IMAGE_RESOURCE_DATA_ENTRY records + COFF relocations
    payload_blobs: list[bytes] = [bytes(e["data"]) for e in ico_entries] + [bytes(group_payload)]
    payload_bytes = bytearray()
    relocations = bytearray()

    for i, blob in enumerate(payload_blobs):
        while len(payload_bytes) % 4 != 0:
            payload_bytes.append(0)
        data_rsrc_off = off_payloads_start + len(payload_bytes)
        entry_off = len(rsrc)
        # Relocate OffsetToData (at entry_off + 0) via IMAGE_REL_AMD64_ADDR32NB against symbol 0 (.rsrc)
        relocations.extend(struct.pack("<IIH", entry_off, 0, IMAGE_REL_AMD64_ADDR32NB))
        rsrc.extend(struct.pack("<IIII", data_rsrc_off, len(blob), 0, 0))
        payload_bytes.extend(blob)

    while len(payload_bytes) % 4 != 0:
        payload_bytes.append(0)
    rsrc.extend(payload_bytes)

    # Assemble COFF object file: FileHeader(20) + SectionHeader(40) + .rsrc + Relocs + SymbolTable + StringTable
    ptr_raw_data = 20 + 40
    ptr_relocs = ptr_raw_data + len(rsrc)
    n_relocs = len(payload_blobs)
    ptr_symtab = ptr_relocs + len(relocations)

    coff_header = struct.pack(
        "<HHIIIHH",
        IMAGE_FILE_MACHINE_AMD64,
        1,            # NumberOfSections
        0,            # TimeDateStamp
        ptr_symtab,   # PointerToSymbolTable
        1,            # NumberOfSymbols
        0,            # SizeOfOptionalHeader
        0,            # Characteristics
    )
    sec_header = struct.pack(
        "<8sIIIIIIHHI",
        b".rsrc\x00\x00\x00",
        0,            # VirtualSize
        0,            # VirtualAddress
        len(rsrc),    # SizeOfRawData
        ptr_raw_data, # PointerToRawData
        ptr_relocs,   # PointerToRelocations
        0,            # PointerToLinenumbers
        n_relocs,     # NumberOfRelocations
        0,            # NumberOfLinenumbers
        IMAGE_SCN_CNT_INITIALIZED_DATA | IMAGE_SCN_MEM_READ,
    )
    # Single static section symbol ".rsrc" (18 bytes)
    sym_table = struct.pack("<8sIhHBB", b".rsrc\x00\x00\x00", 0, 1, 0, IMAGE_SYM_CLASS_STATIC, 0)
    str_table = struct.pack("<I", 4)

    out_syso.parent.mkdir(parents=True, exist_ok=True)
    out_syso.write_bytes(coff_header + sec_header + bytes(rsrc) + bytes(relocations) + sym_table + str_table)
    return out_syso


def build_windows_syso_from_svg(svg_path: Path, out_syso: Path, cache_dir: Path | None = None) -> Path:
    """Convenience helper: SVG -> multi-size ICO -> Windows amd64 COFF `.syso`."""
    with tempfile.TemporaryDirectory(prefix="dsh-sora-syso-") as tmp:
        ico_path = build_windows_ico(svg_path, Path(tmp) / "AppIcon.ico", cache_dir=cache_dir)
        return build_windows_icon_syso(ico_path, out_syso)
