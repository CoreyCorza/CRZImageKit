#!/usr/bin/env python3
"""
Flatten a LoRA dataset directory.

Takes a directory containing subfolders of image+caption (.txt) pairs and copies
every pair into a single flat output folder. Because different subfolders often
reuse the same filenames (1.png, 1.txt, ...), each copied pair is renamed with a
prefix derived from its source subfolder so nothing gets clobbered and each image
stays matched to its caption.

Usage:
    python flatten_dataset.py <input_dir> <output_dir>
    python flatten_dataset.py ./dataset ./dataset_flat --move
    python flatten_dataset.py ./dataset ./dataset_flat --require-caption
"""

import argparse
import shutil
import sys
from pathlib import Path

# Common LoRA training image extensions.
IMAGE_EXTS = {".png", ".jpg", ".jpeg", ".webp", ".bmp", ".gif", ".tiff", ".tif", ".avif"}
CAPTION_EXT = ".txt"


def unique_path(path: Path) -> Path:
    """Return a path that doesn't exist yet, appending _1, _2, ... if needed."""
    if not path.exists():
        return path
    stem, suffix, parent = path.stem, path.suffix, path.parent
    i = 1
    while True:
        candidate = parent / f"{stem}_{i}{suffix}"
        if not candidate.exists():
            return candidate
        i += 1


def main() -> int:
    ap = argparse.ArgumentParser(description="Flatten a folder of subfolders of image+txt LoRA pairs into one folder.")
    ap.add_argument("input_dir", type=Path, help="Directory containing subfolders of image+txt pairs.")
    ap.add_argument("output_dir", type=Path, help="Destination folder for the flattened dataset.")
    ap.add_argument("--move", action="store_true", help="Move files instead of copying.")
    ap.add_argument("--no-prefix", action="store_true",
                    help="Don't prefix filenames with the subfolder name (only safe if names are already unique).")
    ap.add_argument("--require-caption", action="store_true",
                    help="Skip images that have no matching .txt caption.")
    ap.add_argument("--dry-run", action="store_true", help="Show what would happen without touching any files.")
    args = ap.parse_args()

    in_dir: Path = args.input_dir
    out_dir: Path = args.output_dir

    if not in_dir.is_dir():
        print(f"error: input dir not found: {in_dir}", file=sys.stderr)
        return 1

    if not args.dry_run:
        out_dir.mkdir(parents=True, exist_ok=True)

    xfer = shutil.move if args.move else shutil.copy2
    verb = "move" if args.move else "copy"

    pairs = 0
    lone_images = 0
    orphan_captions = 0

    # Walk every image under the input dir (recursively handles nested subfolders too).
    for img in sorted(in_dir.rglob("*")):
        if not img.is_file() or img.suffix.lower() not in IMAGE_EXTS:
            continue
        # Skip files that already live directly in the output dir (in case out is inside in).
        if out_dir.resolve() in img.resolve().parents:
            continue

        caption = img.with_suffix(CAPTION_EXT)
        has_caption = caption.is_file()

        if args.require_caption and not has_caption:
            lone_images += 1
            continue

        # Build a flat base name. Prefix with the subfolder path relative to input,
        # so pairs from different folders don't collide and stay grouped by name.
        if args.no_prefix:
            base = img.stem
        else:
            rel_parent = img.parent.relative_to(in_dir)
            prefix = "__".join(rel_parent.parts) if rel_parent.parts else ""
            base = f"{prefix}__{img.stem}" if prefix else img.stem

        dst_img = unique_path(out_dir / f"{base}{img.suffix.lower()}")
        # Caption must share the exact stem of the (possibly deduped) image.
        dst_cap = out_dir / f"{dst_img.stem}{CAPTION_EXT}"

        if args.dry_run:
            print(f"{verb}: {img}  ->  {dst_img}")
            if has_caption:
                print(f"{verb}: {caption}  ->  {dst_cap}")
        else:
            xfer(str(img), str(dst_img))
            if has_caption:
                xfer(str(caption), str(dst_cap))

        if has_caption:
            pairs += 1
        else:
            lone_images += 1

    # Count caption files that had no matching image (informational only).
    for txt in in_dir.rglob(f"*{CAPTION_EXT}"):
        if txt.is_file() and not any(txt.with_suffix(e).is_file() for e in IMAGE_EXTS) \
                and not any(txt.with_suffix(e.upper()).is_file() for e in IMAGE_EXTS):
            orphan_captions += 1

    print("-" * 40)
    print(f"{'Would ' if args.dry_run else ''}{verb}d pairs (image+txt): {pairs}")
    print(f"Images without caption:            {lone_images}")
    print(f"Caption files without image:       {orphan_captions}")
    print(f"Output: {out_dir}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
