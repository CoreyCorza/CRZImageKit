"""Bundled crop-native Big-LaMa ONNX inpainting worker. Uses DirectML GPU with CPU fallback.

Persistent JSONL worker protocol over stdin/stdout:
  Startup prints: {"ready": true, "backend": "GPU"|"CPU"}
  Request line:   {"id": 1, "path": "...", "boxes": [[x1,y1,x2,y2], ...], "mask_png_b64": "...", "pad_px": 10}
  Quit request:   {"cmd": "quit"}
  Response line:  {"id": 1, "ok": true, "changed": true, "regions": 1, "elapsed_ms": 98.4, "backend": "GPU"}
"""

import base64
import io
import json
import math
import os
import sys
import time

import numpy as np
import onnxruntime as ort
from PIL import Image, ImageDraw, ImageFilter, ImageOps


MODEL_SIZE = 512


def create_session(model_path, force_cpu=False):
    options = ort.SessionOptions()
    options.log_severity_level = 3
    options.enable_mem_pattern = False
    options.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
    if not force_cpu and "DmlExecutionProvider" in ort.get_available_providers():
        providers = ["DmlExecutionProvider", "CPUExecutionProvider"]
    else:
        providers = ["CPUExecutionProvider"]
    try:
        return ort.InferenceSession(model_path, options, providers=providers)
    except Exception:
        return ort.InferenceSession(model_path, options, providers=["CPUExecutionProvider"])


def find_mask_clusters(mask_arr):
    """Find connected mask components and return merged bounding boxes [(x1,y1,x2,y2), ...]."""
    h, w = mask_arr.shape
    ys, xs = np.nonzero(mask_arr > 0)
    if ys.size == 0:
        return []

    # Fast downsampled connected components (<= 128px on longest side)
    scale = min(1.0, 128.0 / max(w, h))
    sw = max(1, int(round(w * scale)))
    sh = max(1, int(round(h * scale)))
    small_img = Image.fromarray(mask_arr, mode="L").resize((sw, sh), Image.Resampling.BILINEAR)
    grid = (np.asarray(small_img) > 0)

    visited = np.zeros_like(grid, dtype=bool)
    raw_boxes = []
    for gy in range(sh):
        for gx in range(sw):
            if not grid[gy, gx] or visited[gy, gx]:
                continue
            stack = [(gy, gx)]
            visited[gy, gx] = True
            min_x = max_x = gx
            min_y = max_y = gy
            while stack:
                cy, cx = stack.pop()
                if cx < min_x: min_x = cx
                if cx > max_x: max_x = cx
                if cy < min_y: min_y = cy
                if cy > max_y: max_y = cy
                for ny in range(max(0, cy - 1), min(sh, cy + 2)):
                    for nx in range(max(0, cx - 1), min(sw, cx + 2)):
                        if grid[ny, nx] and not visited[ny, nx]:
                            visited[ny, nx] = True
                            stack.append((ny, nx))
            # Map back to original image pixels with small safety margin
            pad_back = max(2, int(math.ceil(1.0 / scale)))
            bx1 = max(0, int(math.floor(min_x / scale)) - pad_back)
            by1 = max(0, int(math.floor(min_y / scale)) - pad_back)
            bx2 = min(w, int(math.ceil((max_x + 1) / scale)) + pad_back)
            by2 = min(h, int(math.ceil((max_y + 1) / scale)) + pad_back)
            # Tighten to exact nonzero pixels inside this candidate box
            sub = mask_arr[by1:by2, bx1:bx2]
            sy, sx = np.nonzero(sub > 0)
            if sy.size > 0:
                raw_boxes.append([
                    bx1 + int(sx.min()),
                    by1 + int(sy.min()),
                    bx1 + int(sx.max()) + 1,
                    by1 + int(sy.max()) + 1,
                ])

    if not raw_boxes:
        return [[int(xs.min()), int(ys.min()), int(xs.max()) + 1, int(ys.max()) + 1]]

    # Merge nearby boxes if they stay comfortably inside a single native 512px crop (<= 320px)
    merged = True
    while merged and len(raw_boxes) > 1:
        merged = False
        for i in range(len(raw_boxes)):
            for j in range(i + 1, len(raw_boxes)):
                a, b = raw_boxes[i], raw_boxes[j]
                gap_x = max(0, max(a[0], b[0]) - min(a[2], b[2]))
                gap_y = max(0, max(a[1], b[1]) - min(a[3], b[3]))
                if gap_x <= 96 and gap_y <= 96:
                    ux1 = min(a[0], b[0])
                    uy1 = min(a[1], b[1])
                    ux2 = max(a[2], b[2])
                    uy2 = max(a[3], b[3])
                    if (ux2 - ux1) <= 320 and (uy2 - uy1) <= 320:
                        raw_boxes[i] = [ux1, uy1, ux2, uy2]
                        raw_boxes.pop(j)
                        merged = True
                        break
            if merged:
                break

    return raw_boxes


def extract_square_crop(rgb_arr, mask_arr, box):
    """Extract a square context crop around box at 1:1 native res when box <= ~240px."""
    h, w, _ = rgb_arr.shape
    bx1, by1, bx2, by2 = box
    bw = bx2 - bx1
    bh = by2 - by1
    side = max(MODEL_SIZE, int(math.ceil(max(bw, bh) * 2.15 / 8.0)) * 8)

    cx = (bx1 + bx2) // 2
    cy = (by1 + by2) // 2
    x0 = cx - side // 2
    y0 = cy - side // 2

    # Shift inside image bounds when possible to maximize real visual context
    if w >= side:
        x0 = max(0, min(w - side, x0))
    else:
        x0 = (w - side) // 2
    if h >= side:
        y0 = max(0, min(h - side, y0))
    else:
        y0 = (h - side) // 2

    x1 = x0 + side
    y1 = y0 + side

    # Overlap with original image
    ox0 = max(0, x0)
    oy0 = max(0, y0)
    ox1 = min(w, x1)
    oy1 = min(h, y1)

    pad_left = ox0 - x0
    pad_top = oy0 - y0
    pad_right = x1 - ox1
    pad_bottom = y1 - oy1

    rgb_slice = rgb_arr[oy0:oy1, ox0:ox1]
    mask_slice = mask_arr[oy0:oy1, ox0:ox1]

    if pad_left or pad_top or pad_right or pad_bottom:
        pad_mode = "reflect" if (rgb_slice.shape[0] > 2 and rgb_slice.shape[1] > 2) else "edge"
        rgb_crop = np.pad(
            rgb_slice,
            ((pad_top, pad_bottom), (pad_left, pad_right), (0, 0)),
            mode=pad_mode,
        )
        mask_crop = np.pad(
            mask_slice,
            ((pad_top, pad_bottom), (pad_left, pad_right)),
            mode="constant",
            constant_values=0,
        )
    else:
        rgb_crop = rgb_slice.copy()
        mask_crop = mask_slice.copy()

    return rgb_crop, mask_crop, (ox0, oy0, ox1, oy1, pad_left, pad_top, side)


def run_lama_crop(session, rgb_crop, mask_crop):
    """Run Big-LaMa ONNX on a square crop and return uint8 RGB crop of identical size."""
    side = rgb_crop.shape[0]
    if side != MODEL_SIZE:
        img_in = Image.fromarray(rgb_crop, mode="RGB").resize(
            (MODEL_SIZE, MODEL_SIZE), Image.Resampling.BICUBIC
        )
        mask_in = Image.fromarray(mask_crop, mode="L").resize(
            (MODEL_SIZE, MODEL_SIZE), Image.Resampling.NEAREST
        )
        img_np = np.asarray(img_in, dtype=np.float32) / 255.0
        mask_np = (np.asarray(mask_in, dtype=np.float32) > 127.0).astype(np.float32)
    else:
        img_np = rgb_crop.astype(np.float32) / 255.0
        mask_np = (mask_crop > 127).astype(np.float32)

    # Slightly dilate mask fed to LaMa so generated pixels extend cleanly past the feather border
    dilated_pil = Image.fromarray((mask_np * 255).astype(np.uint8), mode="L").filter(
        ImageFilter.MaxFilter(5)
    )
    mask_dil = (np.asarray(dilated_pil, dtype=np.float32) > 127.0).astype(np.float32)

    img_t = np.ascontiguousarray(img_np.transpose(2, 0, 1)[None])
    mask_t = np.ascontiguousarray(mask_dil[None, None])

    out = session.run(None, {"image": img_t, "mask": mask_t})[0][0]
    # Carve/LaMa-ONNX outputs [0, 255]; guard in case a [0, 1] export is ever swapped in.
    if float(out.max()) <= 1.5 and float(out.min()) >= -0.5:
        out = out * 255.0
    out_u8 = np.clip(np.rint(out.transpose(1, 2, 0)), 0, 255).astype(np.uint8)

    if side != MODEL_SIZE:
        out_u8 = np.asarray(
            Image.fromarray(out_u8, mode="RGB").resize((side, side), Image.Resampling.BICUBIC),
            dtype=np.uint8,
        )
    return out_u8


def build_combined_mask(w, h, boxes=None, mask_png_b64=None, pad_px=None):
    mask_img = Image.new("L", (w, h), 0)
    draw = ImageDraw.Draw(mask_img)

    if boxes:
        for b in boxes:
            if not isinstance(b, (list, tuple)) or len(b) < 4:
                continue
            x1, y1, x2, y2 = float(b[0]), float(b[1]), float(b[2]), float(b[3])
            bw = max(1.0, x2 - x1)
            bh = max(1.0, y2 - y1)
            pad = int(pad_px) if pad_px is not None else max(6, min(18, int(round(min(bw, bh) * 0.14))))
            rx1 = max(0, int(math.floor(x1)) - pad)
            ry1 = max(0, int(math.floor(y1)) - pad)
            rx2 = min(w - 1, int(math.ceil(x2)) + pad)
            ry2 = min(h - 1, int(math.ceil(y2)) + pad)
            if rx2 > rx1 and ry2 > ry1:
                draw.rectangle([rx1, ry1, rx2, ry2], fill=255)

    mask_arr = np.asarray(mask_img, dtype=np.uint8).copy()

    if mask_png_b64:
        raw = base64.b64decode(mask_png_b64)
        with Image.open(io.BytesIO(raw)) as m_src:
            if m_src.mode == "RGBA":
                m_ch = m_src.getchannel("A")
            else:
                m_ch = m_src.convert("L")
            if m_ch.size != (w, h):
                m_ch = m_ch.resize((w, h), Image.Resampling.BILINEAR)
            m_dil = m_ch.filter(ImageFilter.MaxFilter(3))
            brush_arr = np.where(np.asarray(m_dil, dtype=np.uint8) > 48, 255, 0).astype(np.uint8)
            mask_arr = np.maximum(mask_arr, brush_arr)

    return mask_arr


def save_image_atomic(out_img, path, orig_format):
    ext = os.path.splitext(path)[1].lower()
    fmt = orig_format
    if ext in (".jpg", ".jpeg"):
        fmt = "JPEG"
    elif ext == ".png":
        fmt = "PNG"
    elif ext == ".webp":
        fmt = "WEBP"
    elif ext == ".bmp":
        fmt = "BMP"
    elif ext in (".tif", ".tiff"):
        fmt = "TIFF"
    elif not fmt:
        fmt = "PNG"

    directory = os.path.dirname(path) or "."
    base = os.path.basename(path)
    tmp_path = os.path.join(directory, f".{base}.lama.tmp")

    save_img = out_img
    kwargs = {}
    if fmt == "JPEG":
        if save_img.mode != "RGB":
            save_img = save_img.convert("RGB")
        kwargs = {"quality": 95, "subsampling": 0, "optimize": True}
    elif fmt == "WEBP":
        kwargs = {"quality": 95}

    try:
        save_img.save(tmp_path, format=fmt, **kwargs)
        os.replace(tmp_path, path)
    finally:
        if os.path.exists(tmp_path):
            try:
                os.remove(tmp_path)
            except OSError:
                pass


def process_request(session_box, model_path, req):
    t0 = time.perf_counter()
    path = req.get("path")
    output_path = req.get("output_path") or path
    if not path or not os.path.isfile(path):
        raise FileNotFoundError(f"Image not found: {path}")

    with Image.open(path) as src:
        orig_format = src.format
        oriented = ImageOps.exif_transpose(src)
        alpha_channel = oriented.getchannel("A") if oriented.mode == "RGBA" else None
        rgb_img = oriented.convert("RGB")
        w, h = rgb_img.size
        rgb_arr = np.asarray(rgb_img, dtype=np.uint8).copy()

    mask_arr = build_combined_mask(
        w,
        h,
        boxes=req.get("boxes"),
        mask_png_b64=req.get("mask_png_b64"),
        pad_px=req.get("pad_px"),
    )
    clusters = find_mask_clusters(mask_arr)
    if not clusters:
        return {
            "id": req.get("id"),
            "ok": True,
            "changed": False,
            "regions": 0,
            "elapsed_ms": round((time.perf_counter() - t0) * 1000.0, 1),
            "backend": session_box["backend"],
        }

    result_arr = rgb_arr.copy()
    for box in clusters:
        # Isolate only this cluster's mask pixels so neighboring clusters don't bleed in
        cluster_mask = np.zeros_like(mask_arr)
        cluster_mask[box[1]:box[3], box[0]:box[2]] = mask_arr[box[1]:box[3], box[0]:box[2]]

        rgb_crop, mask_crop, meta = extract_square_crop(result_arr, cluster_mask, box)
        ox0, oy0, ox1, oy1, pad_l, pad_t, _ = meta

        try:
            pred_crop = run_lama_crop(session_box["session"], rgb_crop, mask_crop)
        except Exception:
            if session_box["backend"] == "GPU":
                session_box["session"] = create_session(model_path, force_cpu=True)
                session_box["backend"] = "CPU"
                pred_crop = run_lama_crop(session_box["session"], rgb_crop, mask_crop)
            else:
                raise

        ch = oy1 - oy0
        cw = ox1 - ox0
        pred_region = pred_crop[pad_t:pad_t + ch, pad_l:pad_l + cw]
        orig_region = result_arr[oy0:oy1, ox0:ox1]
        local_mask = cluster_mask[oy0:oy1, ox0:ox1]

        # Soft 2.5px feather on the mask boundary for invisible seamless compositing
        feather = Image.fromarray(local_mask, mode="L").filter(ImageFilter.MaxFilter(3))
        feather = feather.filter(ImageFilter.GaussianBlur(radius=2.5))
        alpha = (np.asarray(feather, dtype=np.float32) / 255.0)[:, :, None]
        blended = orig_region.astype(np.float32) * (1.0 - alpha) + pred_region.astype(np.float32) * alpha
        result_arr[oy0:oy1, ox0:ox1] = np.clip(np.rint(blended), 0, 255).astype(np.uint8)

    out_img = Image.fromarray(result_arr, mode="RGB")
    if alpha_channel is not None:
        out_img = out_img.convert("RGBA")
        out_img.putalpha(alpha_channel)

    save_image_atomic(out_img, output_path, orig_format)

    return {
        "id": req.get("id"),
        "ok": True,
        "changed": True,
        "output_path": output_path,
        "regions": len(clusters),
        "elapsed_ms": round((time.perf_counter() - t0) * 1000.0, 1),
        "backend": session_box["backend"],
    }


def main():
    model_path = sys.argv[1]
    session = create_session(model_path, force_cpu=False)
    backend = "GPU" if "DmlExecutionProvider" in session.get_providers() else "CPU"
    session_box = {"session": session, "backend": backend}
    print(json.dumps({"ready": True, "backend": backend}), flush=True)

    for raw_line in sys.stdin:
        line = raw_line.strip()
        if not line:
            continue
        req = {}
        try:
            req = json.loads(line)
            if req.get("cmd") == "quit":
                break
            resp = process_request(session_box, model_path, req)
            print(json.dumps(resp), flush=True)
        except Exception as exc:
            print(json.dumps({
                "id": req.get("id"),
                "ok": False,
                "error": str(exc),
                "backend": session_box["backend"],
            }), flush=True)


if __name__ == "__main__":
    main()
