# /// script
# requires-python = ">=3.11,<3.13"
# dependencies = [
#   "open_clip_torch==2.32.0",
#   "torch>=2.2",
#   "pillow>=10",
#   "numpy>=1.26",
# ]
# ///
"""Widget visual-diversity metric: mean pairwise CLIP cosine similarity.

Usage: uv run scripts/widget-similarity.py <png-dir> <manifest.json>

The manifest is {"files": {<file name>: {"widget_id", "publication_id",
"agent_group", "artifact_kind", "published_at", ...}}, "groups": [optional
group ids to report], "recent16": [optional file names for the overall recent
set]}. When "recent16" is absent, the 16 files with the latest published_at
are used. Prints JSON to stdout.

Preprocessing: every PNG is flattened onto white (alpha removed), padded to a
square on white with the image centred, then passed through the model's own
open_clip preprocessing (resize shorter side to 224 bicubic, centre-crop 224,
CLIP mean/std normalisation). Padding first keeps the whole widget in view;
centre-cropping a tall screenshot would keep only its middle band.
"""

import json
import statistics
import sys
from pathlib import Path

import numpy as np
import open_clip
import torch
from PIL import Image

MODEL = "ViT-B-32"
PRETRAINED = "laion2b_s34b_b79k"
# Very tall screenshots exceed PIL's default decompression-bomb guard.
Image.MAX_IMAGE_PIXELS = None


def pad_to_square_white(img: Image.Image) -> Image.Image:
    rgba = img.convert("RGBA")
    flat = Image.new("RGB", rgba.size, (255, 255, 255))
    flat.paste(rgba, mask=rgba.split()[3])
    w, h = flat.size
    side = max(w, h)
    square = Image.new("RGB", (side, side), (255, 255, 255))
    square.paste(flat, ((side - w) // 2, (side - h) // 2))
    return square


def embed(paths: list[Path]) -> np.ndarray:
    torch.manual_seed(0)
    model, _, preprocess = open_clip.create_model_and_transforms(MODEL, pretrained=PRETRAINED)
    model.eval()
    vecs = []
    with torch.no_grad():
        for i in range(0, len(paths), 16):
            batch = torch.stack([preprocess(pad_to_square_white(Image.open(p))) for p in paths[i : i + 16]])
            feats = model.encode_image(batch)
            feats = feats / feats.norm(dim=-1, keepdim=True)
            vecs.append(feats.cpu().numpy().astype(np.float64))
    return np.concatenate(vecs)


def group_stats(vecs: np.ndarray) -> dict:
    n = len(vecs)
    if n < 2:
        return {"n": n}
    sims = vecs @ vecs.T
    iu = np.triu_indices(n, k=1)
    pair = sims[iu]
    centroid = vecs.mean(axis=0)
    centroid /= np.linalg.norm(centroid)
    to_centroid = vecs @ centroid
    return {
        "n": n,
        "pairs": int(len(pair)),
        "mean_pairwise_cosine": round(float(pair.mean()), 4),
        "median_pairwise_cosine": round(float(statistics.median(pair.tolist())), 4),
        "min_pairwise_cosine": round(float(pair.min()), 4),
        "max_pairwise_cosine": round(float(pair.max()), 4),
        "mean_cosine_to_centroid": round(float(to_centroid.mean()), 4),
    }


def main() -> None:
    if len(sys.argv) != 3:
        sys.exit("usage: widget-similarity.py <png-dir> <manifest.json>")
    png_dir = Path(sys.argv[1])
    manifest = json.loads(Path(sys.argv[2]).read_text())
    entries = manifest["files"]

    present = sorted(f for f in entries if (png_dir / f).is_file())
    missing = sorted(f for f in entries if f not in set(present))
    vecs = embed([png_dir / f for f in present])
    index = {f: i for i, f in enumerate(present)}

    by_group: dict[str, list[str]] = {}
    for f in present:
        by_group.setdefault(entries[f]["agent_group"], []).append(f)
    wanted = manifest.get("groups") or sorted(by_group)

    def latest(files: list[str], k: int) -> list[str]:
        return sorted(files, key=lambda f: entries[f]["published_at"], reverse=True)[:k]

    groups = {}
    for g in wanted:
        files = latest(by_group.get(g, []), 30)
        stats = group_stats(vecs[[index[f] for f in files]]) if files else {"n": 0}
        kinds: dict[str, int] = {}
        for f in files:
            k = entries[f].get("artifact_kind") or "unset"
            kinds[k] = kinds.get(k, 0) + 1
        stats["artifact_kinds"] = kinds
        groups[g] = stats

    recent = [f for f in manifest.get("recent16", []) if f in index] or latest(present, 16)
    overall = group_stats(vecs[[index[f] for f in recent]])
    overall["groups"] = sorted({entries[f]["agent_group"] for f in recent})

    out = {
        "model": MODEL,
        "pretrained": PRETRAINED,
        "open_clip_version": open_clip.__version__,
        "preprocessing": "RGBA flattened on white; pad to square on white (centred); open_clip preprocess "
        "(resize 224 bicubic, center-crop 224, CLIP mean/std); L2-normalised image embeddings",
        "images_embedded": len(present),
        "missing_files": missing,
        "groups": groups,
        "recent16_overall": overall,
    }
    json.dump(out, sys.stdout, ensure_ascii=False, indent=2)
    sys.stdout.write("\n")


if __name__ == "__main__":
    main()
