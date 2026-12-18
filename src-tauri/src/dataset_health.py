"""Bundled DINOv2-small dataset health analyzer. Uses DirectML GPU with CPU fallback.

Reads a JSON array of image paths from stdin, streams progress JSON lines to stdout,
and emits a final {"type": "report", ...} JSON payload with embedding-space metrics:
  - Semantic redundancy (pairwise cosine similarity pairs)
  - Visual outliers (cosine distance + z-score from dataset centroid)
  - Style-split detection (K-Means k=2,3 + silhouette score)
  - Dominant subject hotspots (dense sub-clusters / high local neighborhood concentration)
  - Aspect-ratio distribution + permutation-tested style-aspect entanglement
  - Overall 0-100 health score & grade
"""

import json
import math
import sys
from collections import defaultdict

import numpy as np
import onnxruntime as ort
from PIL import Image, ImageOps


INPUT_SIZE = 224
BATCH_SIZE = 8
MEAN = np.array([0.485, 0.456, 0.406], dtype=np.float32).reshape(3, 1, 1)
STD = np.array([0.229, 0.224, 0.225], dtype=np.float32).reshape(3, 1, 1)

# Pairwise floor stored in report so the UI can adjust the similarity threshold live.
REPORT_SIM_FLOOR = 0.76
DEFAULT_REDUNDANCY_THRESHOLD = 0.88
MAX_REPORT_PAIRS = 250


def emit(payload):
    print(json.dumps(payload), flush=True)


def prepare_image(path):
    with Image.open(path) as source:
        image = ImageOps.exif_transpose(source)
        width, height = image.size
        rgb = image.convert("RGB")
        # Direct resize avoids gray letterbox bars leaking aspect ratio into embeddings
        # while keeping full subject framing (front/rear of wide vehicles intact).
        resized = rgb.resize((INPUT_SIZE, INPUT_SIZE), Image.Resampling.BICUBIC)
        pixels = np.asarray(resized, dtype=np.float32) / 255.0
        chw = pixels.transpose(2, 0, 1)
        normed = (chw - MEAN) / STD
        return np.ascontiguousarray(normed), width, height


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


def extract_embedding(hidden_states):
    """Combine CLS token + mean patch token (standard DINOv2 retrieval representation)."""
    cls_tok = hidden_states[:, 0, :]
    patch_mean = hidden_states[:, 1:, :].mean(axis=1)
    # Normalize each half equally before concatenating, then L2-normalize final vector
    cls_norm = cls_tok / np.maximum(np.linalg.norm(cls_tok, axis=1, keepdims=True), 1e-8)
    patch_norm = patch_mean / np.maximum(np.linalg.norm(patch_mean, axis=1, keepdims=True), 1e-8)
    combined = np.concatenate([cls_norm, patch_norm], axis=1).astype(np.float32)
    combined /= np.maximum(np.linalg.norm(combined, axis=1, keepdims=True), 1e-8)
    return combined


def aspect_bucket(width, height):
    if width <= 0 or height <= 0:
        return "square"
    ratio = width / height
    if ratio >= 1.15:
        return "landscape"
    if ratio <= 1.0 / 1.15:
        return "portrait"
    return "square"


def kmeans_cosine(embeddings, k, restarts=12, max_iter=50, seed=42):
    """Deterministic K-Means++ on unit-normalized vectors (spherical K-Means)."""
    n, d = embeddings.shape
    if n < k or k < 2:
        return np.zeros(n, dtype=np.int32), 0.0

    rng = np.random.default_rng(seed)
    best_labels = None
    best_inertia = float("inf")

    for _ in range(restarts):
        centers = np.empty((k, d), dtype=np.float32)
        first = int(rng.integers(0, n))
        centers[0] = embeddings[first]
        # K-Means++ init using cosine distance (1 - dot)
        min_dist = np.clip(1.0 - embeddings @ centers[0], 0.0, 2.0)
        for c_idx in range(1, k):
            probs = min_dist ** 2
            total = float(probs.sum())
            if total <= 1e-12:
                next_idx = int(rng.integers(0, n))
            else:
                probs /= total
                next_idx = int(rng.choice(n, p=probs))
            centers[c_idx] = embeddings[next_idx]
            d_new = np.clip(1.0 - embeddings @ centers[c_idx], 0.0, 2.0)
            min_dist = np.minimum(min_dist, d_new)

        labels = np.zeros(n, dtype=np.int32)
        for _ in range(max_iter):
            sims = embeddings @ centers.T
            new_labels = np.argmax(sims, axis=1).astype(np.int32)
            if np.array_equal(new_labels, labels):
                break
            labels = new_labels
            for c_idx in range(k):
                mask = labels == c_idx
                if np.any(mask):
                    mean_vec = embeddings[mask].mean(axis=0)
                    norm = float(np.linalg.norm(mean_vec))
                    if norm > 1e-8:
                        centers[c_idx] = mean_vec / norm
                else:
                    # Re-seed empty cluster to farthest point
                    farthest = int(np.argmin(np.max(embeddings @ centers.T, axis=1)))
                    centers[c_idx] = embeddings[farthest]

        assigned_sims = embeddings[np.arange(n)] * centers[labels]
        inertia = float(np.sum(1.0 - assigned_sims.sum(axis=1)))
        if inertia < best_inertia:
            best_inertia = inertia
            best_labels = labels.copy()

    return best_labels, best_inertia


def cosine_silhouette(dist_matrix, labels):
    """Exact mean silhouette coefficient on a precomputed cosine distance matrix."""
    n = len(labels)
    unique = np.unique(labels)
    if len(unique) < 2 or n <= len(unique):
        return 0.0
    counts = {int(c): int(np.sum(labels == c)) for c in unique}
    if min(counts.values()) < 2:
        return 0.0

    scores = np.zeros(n, dtype=np.float64)
    for i in range(n):
        ci = int(labels[i])
        same = labels == ci
        # Mean intra-cluster distance excluding self
        a_i = float(dist_matrix[i, same].sum()) / max(counts[ci] - 1, 1)
        b_i = float("inf")
        for c in unique:
            c = int(c)
            if c == ci:
                continue
            other = labels == c
            mean_d = float(dist_matrix[i, other].mean())
            if mean_d < b_i:
                b_i = mean_d
        denom = max(a_i, b_i)
        scores[i] = (b_i - a_i) / denom if denom > 1e-12 else 0.0
    return float(scores.mean())


def detect_hotspots(sim_matrix, paths, n):
    """Find tight high-density sub-clusters (dominant subjects / overfitting hotspots).

    Uses greedy medoid-core extraction rather than single-linkage chaining so every
    member of a reported hotspot is genuinely similar to the core image AND the group
    has high internal cohesion (avg pairwise cosine similarity >= 0.68).
    """
    if n < 8:
        return []

    tri = sim_matrix[np.triu_indices(n, k=1)]
    mean_sim = float(tri.mean())
    std_sim = float(tri.std())
    # Tight membership threshold to a hotspot's central image
    core_thresh = min(0.84, max(0.72, mean_sim + 1.5 * std_sim))
    min_group = max(4, math.ceil(n * 0.10)) if n >= 24 else max(3, math.ceil(n * 0.14))
    max_group = max(min_group, int(n * 0.60))

    available = np.ones(n, dtype=bool)
    hotspots = []

    while len(hotspots) < 6:
        avail_idx = np.where(available)[0]
        if len(avail_idx) < min_group:
            break
        sub_sim = sim_matrix[np.ix_(avail_idx, avail_idx)]
        deg = np.sum(sub_sim >= core_thresh, axis=1)
        best_local = int(np.argmax(deg))
        if int(deg[best_local]) < min_group:
            break

        seed_global = int(avail_idx[best_local])
        members_local = np.where(sub_sim[best_local] >= core_thresh)[0]
        members = [int(avail_idx[m]) for m in members_local]

        # Re-center on the medoid of the candidate set and keep only tightly cohesive members
        cand_sub = sim_matrix[np.ix_(members, members)]
        medoid_pos = int(np.argmax(cand_sub.mean(axis=1)))
        medoid_global = members[medoid_pos]
        refined = [m for m in members if sim_matrix[medoid_global, m] >= core_thresh]
        if len(refined) < min_group or len(refined) > max_group:
            available[seed_global] = False
            continue

        ref_sub = sim_matrix[np.ix_(refined, refined)]
        ref_tri = ref_sub[np.triu_indices(len(refined), k=1)]
        avg_internal = float(ref_tri.mean()) if len(ref_tri) else 0.0
        if avg_internal < 0.68:
            available[seed_global] = False
            continue

        centrality = ref_sub.mean(axis=1)
        order = np.argsort(-centrality)
        ordered_paths = [paths[refined[idx]] for idx in order]
        hotspots.append({
            "count": len(refined),
            "share": round(len(refined) / n, 4),
            "avgSimilarity": round(avg_internal, 4),
            "paths": ordered_paths,
        })
        for m in refined:
            available[m] = False

    hotspots.sort(key=lambda c: (-c["count"], -c["avgSimilarity"]))
    return hotspots


def compute_aspect_entanglement(embeddings, buckets, seed=42):
    """Permutation test: do different aspect-ratio buckets occupy different regions
    of embedding space? Returns z-score & p-value comparing real bucket separation
    against 300 random shuffles of bucket labels."""
    bucket_indices = defaultdict(list)
    for idx, b in enumerate(buckets):
        bucket_indices[b].append(idx)

    # Keep buckets with at least 4 images
    active = {b: np.array(idxs, dtype=np.int32) for b, idxs in bucket_indices.items() if len(idxs) >= 4}
    if len(active) < 2:
        return {
            "tested": False,
            "detected": False,
            "zScore": 0.0,
            "pValue": 1.0,
            "centroidSimilarity": 1.0,
            "comparedBuckets": list(active.keys()),
        }

    # Restrict to the two largest active buckets for a clean interpretable comparison
    top_two = sorted(active.items(), key=lambda kv: -len(kv[1]))[:2]
    (b1, idx1), (b2, idx2) = top_two
    combined_idx = np.concatenate([idx1, idx2])
    sub_emb = embeddings[combined_idx]
    n1 = len(idx1)
    m = len(combined_idx)

    def separation(order):
        c1 = sub_emb[order[:n1]].mean(axis=0)
        c2 = sub_emb[order[n1:]].mean(axis=0)
        c1 /= max(float(np.linalg.norm(c1)), 1e-8)
        c2 /= max(float(np.linalg.norm(c2)), 1e-8)
        return float(1.0 - np.dot(c1, c2))

    obs_sep = separation(np.arange(m))
    rng = np.random.default_rng(seed)
    n_perm = 300
    perm_seps = np.empty(n_perm, dtype=np.float64)
    for t in range(n_perm):
        perm_seps[t] = separation(rng.permutation(m))

    perm_mean = float(perm_seps.mean())
    perm_std = float(perm_seps.std())
    z_score = (obs_sep - perm_mean) / max(perm_std, 1e-6)
    p_value = float((np.sum(perm_seps >= obs_sep) + 1) / (n_perm + 1))

    # Require both statistical significance AND meaningful effect size (centroid sim < 0.90)
    centroid_sim = 1.0 - obs_sep
    detected = bool(z_score >= 3.2 and p_value <= 0.01 and obs_sep >= 0.08)

    return {
        "tested": True,
        "detected": detected,
        "zScore": round(float(z_score), 2),
        "pValue": round(p_value, 4),
        "centroidSimilarity": round(float(centroid_sim), 4),
        "comparedBuckets": [b1, b2],
        "bucketCounts": {b1: int(len(idx1)), b2: int(len(idx2))},
    }


def build_report(paths, embeddings, dims, errors, backend):
    n = len(paths)
    if n < 2:
        return {
            "type": "report",
            "backend": backend,
            "total": n,
            "errors": errors,
            "score": 100 if n == 1 else 0,
            "grade": "A" if n == 1 else "—",
            "coherence": {"meanSimilarity": 1.0, "stdSimilarity": 0.0, "tightness": 100},
            "redundancy": {"defaultThreshold": 0.86, "pairs": [], "flaggedPaths": []},
            "outliers": {"items": [], "flaggedPaths": [], "meanDistance": 0.0, "stdDistance": 0.0},
            "styleSplit": {"detected": False, "silhouette2": 0.0, "silhouette3": 0.0, "clusters": []},
            "hotspots": [],
            "aspect": {
                "counts": {"square": 0, "landscape": 0, "portrait": 0},
                "balanceScore": 100,
                "entanglement": {"tested": False, "detected": False, "zScore": 0.0, "pValue": 1.0},
            },
        }

    # 1. Pairwise cosine similarity & distance matrices
    sim_matrix = np.clip(embeddings @ embeddings.T, -1.0, 1.0)
    np.fill_diagonal(sim_matrix, 1.0)
    dist_matrix = np.clip(1.0 - sim_matrix, 0.0, 2.0)

    tri_u = np.triu_indices(n, k=1)
    pair_sims = sim_matrix[tri_u]
    mean_sim = float(pair_sims.mean())
    std_sim = float(pair_sims.std())

    # 2. Semantic redundancy pairs (store all >= REPORT_SIM_FLOOR so UI slider filters live)
    cand_mask = pair_sims >= REPORT_SIM_FLOOR
    cand_i = tri_u[0][cand_mask]
    cand_j = tri_u[1][cand_mask]
    cand_s = pair_sims[cand_mask]
    order = np.argsort(-cand_s)[:MAX_REPORT_PAIRS]
    pairs = []
    for idx in order:
        i = int(cand_i[idx])
        j = int(cand_j[idx])
        s = float(cand_s[idx])
        pairs.append({
            "pathA": paths[i],
            "pathB": paths[j],
            "similarity": round(s, 4),
        })

    # 3. Visual outliers (cosine distance from normalized dataset centroid + robust z-score)
    centroid = embeddings.mean(axis=0)
    centroid_norm = float(np.linalg.norm(centroid))
    if centroid_norm > 1e-8:
        centroid = centroid / centroid_norm
    centroid_sims = np.clip(embeddings @ centroid, -1.0, 1.0)
    centroid_dists = 1.0 - centroid_sims
    mean_dist = float(centroid_dists.mean())
    std_dist = float(centroid_dists.std())
    median_dist = float(np.median(centroid_dists))
    mad = float(np.median(np.abs(centroid_dists - median_dist)))
    robust_std = max(1.4826 * mad, std_dist, 1e-5)

    z_scores = (centroid_dists - median_dist) / robust_std
    outlier_order = np.argsort(-centroid_dists)
    outlier_items = []
    flagged_outliers = []
    for i in outlier_order:
        i = int(i)
        d = float(centroid_dists[i])
        z = float(z_scores[i])
        # Flag as outlier when meaningfully farther than dataset median (z >= 2.3 and dist >= 0.36)
        is_outlier = bool(z >= 2.3 and d >= 0.36)
        if is_outlier:
            flagged_outliers.append(paths[i])
        outlier_items.append({
            "path": paths[i],
            "distance": round(d, 4),
            "similarityToMean": round(float(centroid_sims[i]), 4),
            "zScore": round(z, 2),
            "flagged": is_outlier,
        })

    # 4. Style-split detection (K-Means k=2 and k=3 + cosine silhouette)
    labels2, _ = kmeans_cosine(embeddings, 2) if n >= 8 else (np.zeros(n, dtype=np.int32), 0.0)
    sil2 = cosine_silhouette(dist_matrix, labels2) if n >= 8 else 0.0

    labels3, _ = kmeans_cosine(embeddings, 3) if n >= 15 else (np.zeros(n, dtype=np.int32), 0.0)
    sil3 = cosine_silhouette(dist_matrix, labels3) if n >= 15 else 0.0

    # Check minimum cluster size so a tiny outlier group doesn't masquerade as a 2-style split
    c2_counts = [int(np.sum(labels2 == c)) for c in (0, 1)]
    min_split_ratio = min(c2_counts) / n if n > 0 else 0.0
    split_detected = bool(n >= 12 and sil2 >= 0.22 and min_split_ratio >= 0.15)

    clusters_out = []
    if n >= 8:
        # Sort clusters largest first
        cluster_ids = sorted((0, 1), key=lambda c: -int(np.sum(labels2 == c)))
        for label_idx, cid in enumerate(cluster_ids):
            idxs = np.where(labels2 == cid)[0]
            sub_emb = embeddings[idxs]
            c_mean = sub_emb.mean(axis=0)
            c_mean /= max(float(np.linalg.norm(c_mean)), 1e-8)
            # Pick representative images closest to this cluster's centroid
            rep_order = np.argsort(-(sub_emb @ c_mean))
            ordered_paths = [paths[int(idxs[r])] for r in rep_order]
            # Per-cluster aspect summary
            c_buckets = defaultdict(int)
            for idx in idxs:
                w, h = dims[int(idx)]
                c_buckets[aspect_bucket(w, h)] += 1
            dominant_aspect = max(c_buckets.items(), key=lambda kv: kv[1])[0] if c_buckets else "square"
            clusters_out.append({
                "id": label_idx,
                "label": f"Cluster {'A' if label_idx == 0 else 'B'}",
                "count": int(len(idxs)),
                "share": round(len(idxs) / n, 4),
                "dominantAspect": dominant_aspect,
                "paths": ordered_paths,
            })

    # 5. Dominant subject hotspots
    hotspots = detect_hotspots(sim_matrix, paths, n)

    # 6. Aspect ratio balance + Style-Aspect entanglement
    buckets = [aspect_bucket(w, h) for (w, h) in dims]
    aspect_counts = {
        "square": buckets.count("square"),
        "landscape": buckets.count("landscape"),
        "portrait": buckets.count("portrait"),
    }
    entanglement = compute_aspect_entanglement(embeddings, buckets)

    # 7. Overall 0-100 Health Score (weighted across our 5 embedding-space metrics)
    default_red_thresh = DEFAULT_REDUNDANCY_THRESHOLD
    red_pairs = [p for p in pairs if p["similarity"] >= default_red_thresh]
    red_paths = sorted({p["pathB"] for p in red_pairs})
    red_ratio = len(red_paths) / n

    outlier_ratio = len(flagged_outliers) / n
    hotspot_max_share = max((h["share"] for h in hotspots), default=0.0)

    penalty = 0.0
    # Redundancy penalty (up to 25 pts)
    penalty += min(25.0, red_ratio * 130.0)
    # Outlier penalty (up to 18 pts)
    penalty += min(18.0, outlier_ratio * 120.0)
    # Style-split penalty (up to 20 pts)
    if split_detected:
        penalty += min(20.0, 10.0 + (sil2 - 0.22) * 55.0)
    elif sil2 >= 0.18 and min_split_ratio >= 0.15:
        penalty += (sil2 - 0.18) * 60.0
    # Dominant subject hotspot penalty (up to 14 pts)
    if hotspot_max_share >= 0.15:
        penalty += min(14.0, (hotspot_max_share - 0.12) * 40.0)
    # Style-aspect entanglement penalty (up to 18 pts)
    if entanglement["detected"]:
        penalty += min(18.0, 10.0 + max(0.0, entanglement["zScore"] - 3.2) * 1.5)

    score = int(round(max(0.0, min(100.0, 100.0 - penalty))))
    if score >= 85:
        grade = "A"
    elif score >= 70:
        grade = "B"
    elif score >= 55:
        grade = "C"
    else:
        grade = "D"

    return {
        "type": "report",
        "backend": backend,
        "total": n,
        "errors": errors,
        "score": score,
        "grade": grade,
        "coherence": {
            "meanSimilarity": round(mean_sim, 4),
            "stdSimilarity": round(std_sim, 4),
        },
        "redundancy": {
            "defaultThreshold": default_red_thresh,
            "floorThreshold": REPORT_SIM_FLOOR,
            "pairs": pairs,
            "flaggedPaths": red_paths,
        },
        "outliers": {
            "items": outlier_items,
            "flaggedPaths": flagged_outliers,
            "meanDistance": round(mean_dist, 4),
            "stdDistance": round(std_dist, 4),
            "medianDistance": round(median_dist, 4),
        },
        "styleSplit": {
            "detected": split_detected,
            "silhouette2": round(float(sil2), 4),
            "silhouette3": round(float(sil3), 4),
            "clusters": clusters_out,
        },
        "hotspots": hotspots,
        "aspect": {
            "counts": aspect_counts,
            "entanglement": entanglement,
        },
    }


def main():
    model_path = sys.argv[1]
    raw_paths = json.load(sys.stdin)
    total = len(raw_paths)
    if total == 0:
        emit(build_report([], np.zeros((0, 768), dtype=np.float32), [], [], "CPU"))
        return

    session = create_session(model_path, force_cpu=False)
    input_name = session.get_inputs()[0].name
    backend = "GPU" if "DmlExecutionProvider" in session.get_providers() else "CPU"

    valid_paths = []
    valid_dims = []
    all_embeddings = []
    errors = []

    pending_tensors = []
    pending_meta = []
    processed = 0

    def flush_batch():
        nonlocal session, backend
        if not pending_tensors:
            return
        batch = np.stack(pending_tensors, axis=0)
        try:
            outputs = session.run(None, {input_name: batch})[0]
        except Exception:
            if "DmlExecutionProvider" in session.get_providers():
                session = create_session(model_path, force_cpu=True)
                backend = "CPU"
                outputs = session.run(None, {input_name: batch})[0]
            else:
                raise
        emb = extract_embedding(outputs)
        all_embeddings.append(emb)
        for p, d in pending_meta:
            valid_paths.append(p)
            valid_dims.append(d)
        pending_tensors.clear()
        pending_meta.clear()

    for path in raw_paths:
        try:
            tensor, w, h = prepare_image(path)
            pending_tensors.append(tensor)
            pending_meta.append((path, (w, h)))
            if len(pending_tensors) >= BATCH_SIZE:
                flush_batch()
        except Exception as exc:
            errors.append({"path": path, "error": str(exc)})
        processed += 1
        if processed == 1 or processed == total or processed % 4 == 0:
            emit({
                "type": "progress",
                "done": processed,
                "total": total,
                "backend": backend,
            })

    flush_batch()
    emit({"type": "progress", "done": total, "total": total, "backend": backend, "phase": "analyzing"})

    if all_embeddings:
        emb_matrix = np.concatenate(all_embeddings, axis=0)
    else:
        emb_matrix = np.zeros((0, 768), dtype=np.float32)

    report = build_report(valid_paths, emb_matrix, valid_dims, errors, backend)
    emit(report)


if __name__ == "__main__":
    main()
