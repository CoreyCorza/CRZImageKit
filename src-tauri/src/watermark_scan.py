"""Bundled watermark detector. Uses DirectML GPU with a CPU fallback."""

import json
import sys

import numpy as np
import onnxruntime as ort
from PIL import Image, ImageOps


INPUT_SIZE = 1024


def prepare(image):
    width, height = image.size
    scale = min(INPUT_SIZE / width, INPUT_SIZE / height)
    scaled_width = round(width * scale)
    scaled_height = round(height * scale)
    resized = image.resize((scaled_width, scaled_height), Image.Resampling.BILINEAR)
    canvas = Image.new("RGB", (INPUT_SIZE, INPUT_SIZE), (114, 114, 114))
    pad_x = (INPUT_SIZE - scaled_width) // 2
    pad_y = (INPUT_SIZE - scaled_height) // 2
    canvas.paste(resized, (pad_x, pad_y))
    pixels = np.asarray(canvas, dtype=np.float32) / 255.0
    return np.ascontiguousarray(pixels.transpose(2, 0, 1)[None]), (width, height, scale, pad_x, pad_y)


def extract_boxes(detections, threshold, meta):
    width, height, scale, pad_x, pad_y = meta
    boxes = []
    for row in detections:
        if float(row[4]) < threshold:
            continue
        x1 = max(0, min(width, int(round((float(row[0]) - pad_x) / scale))))
        y1 = max(0, min(height, int(round((float(row[1]) - pad_y) / scale))))
        x2 = max(0, min(width, int(round((float(row[2]) - pad_x) / scale))))
        y2 = max(0, min(height, int(round((float(row[3]) - pad_y) / scale))))
        if x2 > x1 + 1 and y2 > y1 + 1:
            boxes.append([x1, y1, x2, y2])
    return boxes


def main():
    options = ort.SessionOptions()
    options.log_severity_level = 3
    options.enable_mem_pattern = False
    options.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
    providers = (["DmlExecutionProvider", "CPUExecutionProvider"]
                 if "DmlExecutionProvider" in ort.get_available_providers()
                 else ["CPUExecutionProvider"])
    try:
        session = ort.InferenceSession(sys.argv[1], options, providers=providers)
    except Exception:
        session = ort.InferenceSession(sys.argv[1], options,
                                       providers=["CPUExecutionProvider"])
    input_name = session.get_inputs()[0].name
    threshold = float(sys.argv[2])
    for path in json.load(sys.stdin):
        try:
            with Image.open(path) as source:
                image = ImageOps.exif_transpose(source).convert("RGB")
                tensor, meta = prepare(image)
            try:
                detections = session.run(None, {input_name: tensor})[0][0]
            except Exception:
                if "DmlExecutionProvider" not in session.get_providers():
                    raise
                session = ort.InferenceSession(sys.argv[1], options,
                                               providers=["CPUExecutionProvider"])
                detections = session.run(None, {input_name: tensor})[0][0]
            boxes = extract_boxes(detections, threshold, meta)
            count = len(boxes)
            backend = ("GPU" if "DmlExecutionProvider" in session.get_providers()
                       else "CPU")
            print(json.dumps({
                "path": path,
                "count": count,
                "boxes": boxes,
                "width": meta[0],
                "height": meta[1],
                "backend": backend,
            }), flush=True)
        except Exception as exc:
            print(json.dumps({"path": path, "error": str(exc)}), flush=True)


if __name__ == "__main__":
    main()
