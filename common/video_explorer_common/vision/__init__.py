"""Vision shared module.

Single source of truth for the encoder + detector loader so the worker,
the host vision worker, and the backend (query-time embedding for
crop / image search) all run the *same* model. Mismatch here would
silently corrupt similarity rankings.

Heavy deps (``torch``, ``ultralytics``, ``Pillow``, ``numpy``) are
imported lazily — the encoder is built on first use, not at import — so
processes that never touch vision (e.g. the FastAPI handler for
incidents.list) don't pay the cold-start cost.
"""
from video_explorer_common.vision.encoder import (
    DEFAULT_DETECTOR,
    DEFAULT_ENCODER,
    DEFAULT_INPUT_SIZE,
    Detection,
    DetectionsAndEmbedding,
    embedding_dim,
    is_available,
    is_encoder_available,
    load_encoder_only,
    load_pipeline,
    pipeline_for_image,
)


__all__ = [
    "DEFAULT_DETECTOR",
    "DEFAULT_ENCODER",
    "DEFAULT_INPUT_SIZE",
    "Detection",
    "DetectionsAndEmbedding",
    "embedding_dim",
    "is_available",
    "is_encoder_available",
    "load_encoder_only",
    "load_pipeline",
    "pipeline_for_image",
]
