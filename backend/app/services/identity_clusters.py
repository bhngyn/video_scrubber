"""Auto-clusters: union-find over per-detection embeddings.

Given an incident, optional class filter, and a similarity threshold,
group detections whose pairwise cosine similarity ≥ threshold.

Suggestions, not facts. The UI presents these as fuzzy hints the user
adopts into curated identities or rejects via exclusions. The "hard
case" flag fires when the top-K similarities are within ~5% of each
other — a signal the model can't discriminate and the user should
review carefully.

Performance posture: brute-force NumPy. At a single incident's scale
(tens to low-thousands of detections per incident) the all-pairs cost
is sub-second well past v1. Defer LSH / faiss until shown insufficient.
"""
from __future__ import annotations

import time
from typing import Sequence

import numpy as np
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from video_explorer_common.db.models import (
    IdentityExclusion,
    IdentityMember,
    Video,
    VideoDetection,
)

from app.schemas.identity import (
    AutoCluster,
    AutoClusters,
    ClusterMember,
)


# Lowered from 0.65 → 0.50 because the People & Things tab was reframed
# around *type* matching (e.g. "all police uniforms in this incident")
# rather than identity matching ("this exact officer"). DINOv2 person
# crops cluster by visual category at ~0.50, by per-person identity at
# ~0.85. Slider on the tab lets users pull tighter when they want.
DEFAULT_CLUSTER_THRESHOLD = 0.50
HARD_CASE_BAND = 0.05


def _l2_normalize_rows(mat: np.ndarray) -> np.ndarray:
    norms = np.linalg.norm(mat, axis=1, keepdims=True)
    norms = np.where(norms > 0, norms, 1.0)
    return mat / norms


def _stack_blobs(blobs: Sequence[bytes], dim: int) -> np.ndarray:
    if not blobs:
        return np.zeros((0, dim), dtype=np.float32)
    out = np.empty((len(blobs), dim), dtype=np.float32)
    for i, b in enumerate(blobs):
        arr = np.frombuffer(b, dtype="<f4")
        if arr.size != dim:
            out[i] = 0.0
        else:
            out[i] = arr
    return out


def _union_find(parents: list[int], i: int) -> int:
    while parents[i] != i:
        parents[i] = parents[parents[i]]  # path compression
        i = parents[i]
    return i


def _union(parents: list[int], a: int, b: int) -> None:
    ra = _union_find(parents, a)
    rb = _union_find(parents, b)
    if ra != rb:
        parents[rb] = ra


async def compute_auto_clusters(
    session: AsyncSession,
    *,
    incident_id: str,
    classes: tuple[str, ...] | None = None,
    threshold: float = DEFAULT_CLUSTER_THRESHOLD,
    encoder: str | None = None,
    hide_assigned: bool = True,
) -> AutoClusters:
    """Cluster detections in one incident.

    Args:
        incident_id: scope.
        classes: YOLO classes to include (e.g. ("person",)). None = all.
        threshold: cosine similarity floor for two detections to share a
            cluster. Tighter = fewer false merges (police uniforms not
            collapsing); looser = better recall (same person across cameras).
        encoder: filter to a specific encoder version. None = use whichever
            encoder has the most detections (covers ingest mid-encoder swap).
        hide_assigned: when True (the default), excludes detections already
            assigned to an identity — keeps the suggestion column clean.
    """
    started = time.monotonic()
    threshold = max(-1.0, min(1.0, float(threshold)))

    # Pick the encoder. If unspecified, use the one with the most rows
    # for this incident — solves the "we mid-flighted ViT-S → ViT-B"
    # case without a manual flag.
    if encoder is None:
        enc_rows = await session.execute(
            select(VideoDetection.encoder).join(
                Video, Video.id == VideoDetection.video_id
            ).where(Video.incident_id == incident_id)
        )
        enc_counts: dict[str, int] = {}
        for (enc,) in enc_rows.all():
            if enc:
                enc_counts[enc] = enc_counts.get(enc, 0) + 1
        if not enc_counts:
            return AutoClusters(
                incident_id=incident_id,
                threshold=threshold,
                encoder="",
                total_detections=0,
                clusters=[],
                singletons=[],
            )
        encoder = max(enc_counts, key=enc_counts.get)

    # Determine embedding dim from the encoder name.
    from video_explorer_common.vision import embedding_dim

    try:
        dim = embedding_dim(encoder)
    except ValueError:
        # Unknown encoder; fall back to the size of the first row.
        dim = 0

    stmt = (
        select(VideoDetection)
        .join(Video, Video.id == VideoDetection.video_id)
        .where(Video.incident_id == incident_id)
        .where(VideoDetection.encoder == encoder)
    )
    if classes:
        stmt = stmt.where(VideoDetection.class_name.in_(classes))

    if hide_assigned:
        # NOT EXISTS subquery on identity_members — keeps the SELECT
        # bounded without a join.
        stmt = stmt.where(
            ~select(IdentityMember.id)
            .where(IdentityMember.detection_id == VideoDetection.id)
            .exists()
        )

    res = await session.execute(stmt)
    detections = res.scalars().all()
    total = len(detections)
    if total == 0:
        return AutoClusters(
            incident_id=incident_id,
            threshold=threshold,
            encoder=encoder,
            total_detections=0,
            clusters=[],
            singletons=[],
        )

    if dim == 0 and detections:
        dim = max(1, len(detections[0].embedding) // 4)

    mat = _stack_blobs([d.embedding for d in detections], dim)
    mat = _l2_normalize_rows(mat)
    sims = mat @ mat.T

    # Pull the exclusion edges so we can refuse to merge a pair the user
    # has explicitly told us to keep apart. The exclusion is symmetric
    # in spirit: if det A is excluded from identity I and det B is in I,
    # then A and B are negative evidence — refuse to fuse them.
    excl_pairs: set[tuple[int, int]] = set()
    excl_rows = await session.execute(
        select(IdentityExclusion.identity_id, IdentityExclusion.detection_id)
    )
    excl_by_identity: dict[str, set[int]] = {}
    for ident_id, det_id in excl_rows.all():
        excl_by_identity.setdefault(ident_id, set()).add(int(det_id))
    member_rows = await session.execute(
        select(IdentityMember.identity_id, IdentityMember.detection_id)
    )
    member_by_identity: dict[str, set[int]] = {}
    for ident_id, det_id in member_rows.all():
        member_by_identity.setdefault(ident_id, set()).add(int(det_id))
    # For each identity with both excludeds and members, the cross product
    # is a forbidden-merge set.
    detid_to_idx = {d.id: i for i, d in enumerate(detections)}
    for ident, excls in excl_by_identity.items():
        members = member_by_identity.get(ident, set())
        for e in excls:
            for m in members:
                if e in detid_to_idx and m in detid_to_idx:
                    a, b = sorted((detid_to_idx[e], detid_to_idx[m]))
                    excl_pairs.add((a, b))

    # Union-find over thresholded edges.
    parents = list(range(total))
    for i in range(total):
        # Only iterate j > i to avoid duplicate work.
        row = sims[i]
        # Numpy fancy indexing: indices of j > i where sim >= threshold.
        js = np.where((row >= threshold))[0]
        for j in js:
            if j <= i:
                continue
            if (i, int(j)) in excl_pairs:
                continue
            # Same-class only when the user picked a class filter; cross-class
            # union is meaningless ("a person and a car can't be the same").
            # When classes is None we allow cross-class to surface mistakes.
            if (
                classes is None
                and detections[i].class_name != detections[int(j)].class_name
            ):
                continue
            _union(parents, i, int(j))

    groups: dict[int, list[int]] = {}
    for i in range(total):
        root = _union_find(parents, i)
        groups.setdefault(root, []).append(i)

    clusters: list[AutoCluster] = []
    singletons: list[ClusterMember] = []
    for members_idx in groups.values():
        if len(members_idx) == 1:
            singletons.append(_to_cluster_member(detections[members_idx[0]], 1.0))
            continue

        # Centroid + similarity-to-centroid for each member.
        sub_mat = mat[members_idx]
        centroid = sub_mat.mean(axis=0)
        cnorm = float(np.linalg.norm(centroid))
        if cnorm > 0:
            centroid = centroid / cnorm
        member_sims = sub_mat @ centroid

        member_dets = [detections[i] for i in members_idx]
        member_records = [
            _to_cluster_member(det, float(sim))
            for det, sim in zip(member_dets, member_sims)
        ]

        # Representative = highest-confidence detection. Falls back to
        # similarity-to-centroid if confidences are tied.
        rep = max(
            zip(member_dets, member_sims),
            key=lambda pair: (pair[0].confidence, float(pair[1])),
        )[0]

        # Hard case: top-K similarities within 5% of the top score.
        scores = sorted([float(s) for s in member_sims], reverse=True)
        hard = False
        if len(scores) >= 3:
            top = scores[0]
            if top > 0:
                hard = (top - scores[min(2, len(scores) - 1)]) / top < HARD_CASE_BAND

        clusters.append(
            AutoCluster(
                representative_detection_id=rep.id,
                class_name=member_dets[0].class_name,
                members=member_records,
                hard_case=hard,
            )
        )

    # Sort largest cluster first, then by class name for stable rendering.
    clusters.sort(key=lambda c: (-len(c.members), c.class_name))

    return AutoClusters(
        incident_id=incident_id,
        threshold=threshold,
        encoder=encoder,
        total_detections=total,
        clusters=clusters,
        singletons=singletons,
    )


def _to_cluster_member(det: VideoDetection, similarity: float) -> ClusterMember:
    return ClusterMember(
        detection_id=det.id,
        video_id=det.video_id,
        frame_number=det.frame_number,
        seconds=det.seconds,
        class_name=det.class_name,
        confidence=det.confidence,
        bbox_x=det.bbox_x,
        bbox_y=det.bbox_y,
        bbox_w=det.bbox_w,
        bbox_h=det.bbox_h,
        similarity_to_centroid=similarity,
    )


__all__ = [
    "DEFAULT_CLUSTER_THRESHOLD",
    "compute_auto_clusters",
]
