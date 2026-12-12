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
    canvas.paste(resized, ((INPUT_SIZE - scaled_width) // 2,
                           (INPUT_SIZE - scaled_height) // 2))
    pixels = np.asarray(canvas, dtype=np.float32) / 255.0
    return np.ascontiguousarray(pixels.transpose(2, 0, 1)[None])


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
                tensor = prepare(image)
            try:
                detections = session.run(None, {input_name: tensor})[0][0]
            except Exception:
                if "DmlExecutionProvider" not in session.get_providers():
                    raise
                session = ort.InferenceSession(sys.argv[1], options,
                                               providers=["CPUExecutionProvider"])
                detections = session.run(None, {input_name: tensor})[0][0]
            count = int(np.count_nonzero(detections[:, 4] >= threshold))
            backend = ("GPU" if "DmlExecutionProvider" in session.get_providers()
                       else "CPU")
            print(json.dumps({"path": path, "count": count,
                              "backend": backend}), flush=True)
        except Exception as exc:
            print(json.dumps({"path": path, "error": str(exc)}), flush=True)


if __name__ == "__main__":
    main()
