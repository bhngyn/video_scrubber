"""DINOv2 encoder + YOLOv8 detector pipeline.

Load-bearing module — *every* vision producer (worker, host worker) and
*every* vision consumer (backend at query time) goes through one
``load_pipeline()`` call so the bytes written to ``video_frame_embeddings``
are guaranteed comparable to a query embedded later.

Determinism contract:
- Embeddings are produced at the configured ``vision_input_size``
  (default 518) with pad-to-square preprocessing. The pad colour and the
  resize interpolation are fixed in this module — DON'T tweak them ad-hoc.
- Embeddings are L2-normalised before being returned. All cosine math
  downstream assumes unit-length vectors and is meaningless otherwise.
- The output dtype is float32 little-endian; ``embedding.tobytes()`` is
  what gets persisted, so byte-order assumptions are explicit on read.

Failure mode: if ``torch`` / ``ultralytics`` / ``Pillow`` are not
installed (e.g. the slim backend image without ML deps), ``is_available()``
returns False and ``load_pipeline()`` raises ``RuntimeError`` with the
exact pip-install one-liner the operator needs. The vision job's runner
catches this and surfaces "vision worker unavailable, install ultralytics
on the host" rather than crashing with an opaque ImportError.
"""
from __future__ import annotations

import io
import os
import threading
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any, Optional, Sequence

if TYPE_CHECKING:  # pragma: no cover - typing only
    from PIL import Image


# Defaults — overridden by VISION_ENCODER / VISION_DETECTOR / VISION_INPUT_SIZE
# / VISION_DEVICE / VISION_DET_CONFIDENCE env vars when the pipeline is built.
DEFAULT_ENCODER = "dinov2_vits14"
DEFAULT_DETECTOR = "yolov8n"
DEFAULT_INPUT_SIZE = 518
DEFAULT_DET_CONFIDENCE = 0.4
DEFAULT_DEVICE = "mps"


# Embedding dimensions per encoder. Used by the backend's argument-parser
# without forcing it to actually load the model just to find out the shape.
_EMBEDDING_DIMS = {
    "dinov2_vits14": 384,
    "dinov2_vitb14": 768,
    "dinov2_vitl14": 1024,
}


def embedding_dim(encoder: str = DEFAULT_ENCODER) -> int:
    """Return the float-count of the embedding for the given encoder name."""
    if encoder not in _EMBEDDING_DIMS:
        raise ValueError(
            f"unknown encoder {encoder!r}; known: {sorted(_EMBEDDING_DIMS)}"
        )
    return _EMBEDDING_DIMS[encoder]


# ---------------------------------------------------------------------------
# Result types
# ---------------------------------------------------------------------------


@dataclass(slots=True)
class Detection:
    """One detected object with its embedding."""

    class_name: str
    confidence: float
    # Normalized 0..1 in image coordinates. (x, y) is top-left.
    bbox_x: float
    bbox_y: float
    bbox_w: float
    bbox_h: float
    embedding: bytes  # float32 LE


@dataclass(slots=True)
class DetectionsAndEmbedding:
    """One frame's worth of vision output."""

    frame_embedding: bytes  # float32 LE, ``embedding_dim(encoder)`` floats
    detections: list[Detection]
    encoder: str


# ---------------------------------------------------------------------------
# Availability check (cheap, doesn't load the model)
# ---------------------------------------------------------------------------


def is_available() -> bool:
    """``True`` iff every dep for the *full* pipeline (detector + encoder) is present."""
    try:
        import torch  # noqa: F401
        from PIL import Image  # noqa: F401
        import numpy  # noqa: F401
        from ultralytics import YOLO  # noqa: F401
    except ImportError:
        return False
    return True


def is_encoder_available() -> bool:
    """``True`` iff just the encoder deps are present (no detector).

    Backend uses this — query-time embedding for crop / image search
    doesn't need YOLO, only DINOv2. Keeps the backend image lean.
    """
    try:
        import torch  # noqa: F401
        from PIL import Image  # noqa: F401
        import numpy  # noqa: F401
    except ImportError:
        return False
    return True


def _availability_error_message() -> str:
    return (
        "Vision dependencies are not installed in this process. The vision "
        "ingest job needs `torch`, `ultralytics`, and `Pillow`. On Apple "
        "Silicon, run `make install-vision-worker` to set up a host-side "
        "venv with MPS acceleration. The in-container fallback path requires "
        "rebuilding the worker image with the optional ML extras enabled."
    )


def _encoder_availability_error_message() -> str:
    return (
        "Encoder dependencies (torch + Pillow) are not installed in this "
        "process. Backend query-time embedding (crop search, image upload "
        "search) requires them. Add them to backend/requirements.txt and "
        "rebuild, or route queries through the host vision worker."
    )


# ---------------------------------------------------------------------------
# Pipeline
# ---------------------------------------------------------------------------


class _Pipeline:
    """Loaded detector + encoder pair with the run helpers.

    Single instance per process; thread-safe lazy init.
    """

    def __init__(
        self,
        *,
        encoder_name: str,
        detector_name: str,
        device: str,
        input_size: int,
        det_confidence: float,
    ) -> None:
        self.encoder_name = encoder_name
        self.detector_name = detector_name
        self.device = device
        self.input_size = input_size
        self.det_confidence = det_confidence

        # Imports happen here, not at module import, so processes that never
        # touch vision don't pay the multi-hundred-MB torch import cost.
        import torch
        import torchvision.transforms.functional as TF
        from ultralytics import YOLO

        self._torch = torch
        self._TF = TF
        self._dim = embedding_dim(encoder_name)

        self._device_obj = torch.device(device)
        # DINOv2 ships in torch.hub. Source="github" hits the local cache
        # by default; CI / production should pre-download via the install
        # script so we never go to the network at ingest time.
        # Use trust_repo=True to suppress the interactive prompt.
        self._encoder = torch.hub.load(
            "facebookresearch/dinov2",
            encoder_name,
            trust_repo=True,
            verbose=False,
        )
        self._encoder.eval()
        self._encoder.to(self._device_obj)

        # YOLO weights resolve from CWD or the ultralytics cache dir. Pre-
        # download via `ultralytics.YOLO("yolov8n.pt")` in setup.
        self._detector = YOLO(f"{detector_name}.pt")

    # ------------------------------------------------------------------ public

    def run(self, image: "Image.Image") -> DetectionsAndEmbedding:
        """Detect + embed one frame.

        Returns the frame embedding plus per-detection embeddings. The
        detection list excludes boxes below ``det_confidence``.
        """
        # Detection runs at YOLO's native resolution; we hand it the full
        # frame. ``verbose=False`` keeps the per-call ultralytics chatter
        # off the worker log.
        det_results = self._detector(image, verbose=False)

        boxes_pixel: list[tuple[str, float, float, float, float, float]] = []
        if det_results:
            r = det_results[0]
            names = getattr(r, "names", {}) or {}
            if r.boxes is not None and len(r.boxes) > 0:
                xyxy = r.boxes.xyxy.cpu().numpy()
                confs = r.boxes.conf.cpu().numpy()
                cls_idx = r.boxes.cls.cpu().numpy().astype(int)
                w_img, h_img = image.size
                for (x1, y1, x2, y2), conf, cls in zip(xyxy, confs, cls_idx):
                    if float(conf) < self.det_confidence:
                        continue
                    name = names.get(int(cls), str(int(cls)))
                    boxes_pixel.append(
                        (name, float(conf), float(x1), float(y1), float(x2), float(y2))
                    )

        # Frame-level embedding: pad-to-square, resize to input_size, embed.
        frame_emb = self._embed_pil(image)

        # Per-box embeddings: crop, pad-to-square, resize, embed.
        detections: list[Detection] = []
        if boxes_pixel:
            w_img, h_img = image.size
            for name, conf, x1, y1, x2, y2 in boxes_pixel:
                x1c = max(0.0, x1)
                y1c = max(0.0, y1)
                x2c = min(float(w_img), x2)
                y2c = min(float(h_img), y2)
                if x2c <= x1c + 1 or y2c <= y1c + 1:
                    # Degenerate crop — skip rather than feed a 0px box to
                    # the encoder.
                    continue
                crop = image.crop((int(x1c), int(y1c), int(x2c), int(y2c)))
                crop_emb = self._embed_pil(crop)
                detections.append(
                    Detection(
                        class_name=name,
                        confidence=conf,
                        bbox_x=x1c / max(1, w_img),
                        bbox_y=y1c / max(1, h_img),
                        bbox_w=(x2c - x1c) / max(1, w_img),
                        bbox_h=(y2c - y1c) / max(1, h_img),
                        embedding=crop_emb,
                    )
                )

        return DetectionsAndEmbedding(
            frame_embedding=frame_emb,
            detections=detections,
            encoder=self.encoder_name,
        )

    def embed_image(self, image: "Image.Image") -> bytes:
        """Embed one PIL image without running the detector. Used by the
        host worker's query endpoint to serve crop/region searches from the
        backend without forcing torch into the backend image."""
        return self._embed_pil(image)

    # ------------------------------------------------------------------ private

    def _embed_pil(self, image: "Image.Image") -> bytes:
        """Pad-to-square → resize → ToTensor → normalize → forward → L2-norm.

        Returns float32 little-endian bytes; ``len() == 4 * embedding_dim``.
        """
        from PIL import Image as PILImage

        # Pad to square with grey so aspect ratios are preserved (a thin
        # crop doesn't get squashed and lose its discriminative shape).
        w, h = image.size
        side = max(w, h)
        if w != h:
            padded = PILImage.new("RGB", (side, side), (114, 114, 114))
            padded.paste(image, ((side - w) // 2, (side - h) // 2))
        else:
            padded = image if image.mode == "RGB" else image.convert("RGB")

        resized = padded.resize(
            (self.input_size, self.input_size),
            resample=PILImage.BICUBIC,
        )

        # ImageNet mean/std — DINOv2 is trained with these.
        tensor = self._TF.to_tensor(resized)
        tensor = self._TF.normalize(
            tensor,
            mean=[0.485, 0.456, 0.406],
            std=[0.229, 0.224, 0.225],
        )
        tensor = tensor.unsqueeze(0).to(self._device_obj)

        with self._torch.no_grad():
            features = self._encoder(tensor)
        # DINOv2's default output is the CLS token: shape (1, dim).
        vec = features[0]
        # L2 normalize.
        norm = self._torch.linalg.vector_norm(vec)
        if float(norm) > 0:
            vec = vec / norm
        # Move to CPU and float32 LE bytes.
        arr = vec.detach().to("cpu").float().numpy()
        return arr.astype("<f4").tobytes()


class _EncoderOnly:
    """Just the DINOv2 encoder — no detector. Backend uses this for
    query-time embedding (crop search, image upload search)."""

    def __init__(
        self,
        *,
        encoder_name: str,
        device: str,
        input_size: int,
    ) -> None:
        import torch
        import torchvision.transforms.functional as TF

        self._torch = torch
        self._TF = TF
        self.encoder_name = encoder_name
        self.device = device
        self.input_size = input_size

        self._device_obj = torch.device(device)
        self._encoder = torch.hub.load(
            "facebookresearch/dinov2",
            encoder_name,
            trust_repo=True,
            verbose=False,
        )
        self._encoder.eval()
        self._encoder.to(self._device_obj)

    def embed(self, image: "Image.Image") -> bytes:
        """Embed one PIL image. Returns float32 LE bytes; same byte format
        as the worker's frame_embedding so a query is directly comparable
        to anything in ``video_frame_embeddings.embedding``."""
        from PIL import Image as PILImage

        w, h = image.size
        side = max(w, h)
        if w != h:
            padded = PILImage.new("RGB", (side, side), (114, 114, 114))
            padded.paste(image, ((side - w) // 2, (side - h) // 2))
        else:
            padded = image if image.mode == "RGB" else image.convert("RGB")

        resized = padded.resize(
            (self.input_size, self.input_size),
            resample=PILImage.BICUBIC,
        )

        tensor = self._TF.to_tensor(resized)
        tensor = self._TF.normalize(
            tensor,
            mean=[0.485, 0.456, 0.406],
            std=[0.229, 0.224, 0.225],
        )
        tensor = tensor.unsqueeze(0).to(self._device_obj)

        with self._torch.no_grad():
            features = self._encoder(tensor)
        vec = features[0]
        norm = self._torch.linalg.vector_norm(vec)
        if float(norm) > 0:
            vec = vec / norm
        arr = vec.detach().to("cpu").float().numpy()
        return arr.astype("<f4").tobytes()


_pipeline_lock = threading.Lock()
_pipeline_singleton: Optional[_Pipeline] = None
_encoder_only_singleton: Optional[_EncoderOnly] = None


def load_encoder_only(
    *,
    encoder: str | None = None,
    device: str | None = None,
    input_size: int | None = None,
) -> _EncoderOnly:
    """Encoder-only singleton for backend query-time embedding."""
    global _encoder_only_singleton
    if not is_encoder_available():
        raise RuntimeError(_encoder_availability_error_message())
    with _pipeline_lock:
        if _encoder_only_singleton is not None:
            return _encoder_only_singleton
        _encoder_only_singleton = _EncoderOnly(
            encoder_name=encoder or os.environ.get("VISION_ENCODER", DEFAULT_ENCODER),
            device=device or os.environ.get("VISION_DEVICE", "cpu"),
            input_size=int(
                input_size
                or os.environ.get("VISION_INPUT_SIZE", DEFAULT_INPUT_SIZE)
            ),
        )
        return _encoder_only_singleton


def load_pipeline(
    *,
    encoder: str | None = None,
    detector: str | None = None,
    device: str | None = None,
    input_size: int | None = None,
    det_confidence: float | None = None,
) -> _Pipeline:
    """Return the cached pipeline, building it on first call.

    All knobs default to env vars; explicit args win. Once built, subsequent
    calls return the same instance — re-creating an encoder + detector pair
    in the same process is wasteful and would also break the cache the
    backend keeps for query-time embedding.
    """
    global _pipeline_singleton

    if not is_available():
        raise RuntimeError(_availability_error_message())

    with _pipeline_lock:
        if _pipeline_singleton is not None:
            return _pipeline_singleton

        _pipeline_singleton = _Pipeline(
            encoder_name=encoder or os.environ.get("VISION_ENCODER", DEFAULT_ENCODER),
            detector_name=detector
            or os.environ.get("VISION_DETECTOR", DEFAULT_DETECTOR),
            device=device or os.environ.get("VISION_DEVICE", DEFAULT_DEVICE),
            input_size=int(
                input_size
                or os.environ.get("VISION_INPUT_SIZE", DEFAULT_INPUT_SIZE)
            ),
            det_confidence=float(
                det_confidence
                or os.environ.get("VISION_DET_CONFIDENCE", DEFAULT_DET_CONFIDENCE)
            ),
        )
        return _pipeline_singleton


def pipeline_for_image(image_bytes: bytes) -> DetectionsAndEmbedding:
    """Convenience wrapper for backend / one-off callers: take raw bytes,
    return ``DetectionsAndEmbedding``."""
    from PIL import Image as PILImage

    with PILImage.open(io.BytesIO(image_bytes)) as img:
        img.load()
        if img.mode != "RGB":
            img = img.convert("RGB")
        return load_pipeline().run(img)


def reset_for_tests() -> None:
    """Drop the pipeline + encoder singletons; next loads rebuild."""
    global _pipeline_singleton, _encoder_only_singleton
    with _pipeline_lock:
        _pipeline_singleton = None
        _encoder_only_singleton = None


__all__ = [
    "DEFAULT_DETECTOR",
    "DEFAULT_ENCODER",
    "DEFAULT_INPUT_SIZE",
    "DEFAULT_DET_CONFIDENCE",
    "DEFAULT_DEVICE",
    "Detection",
    "DetectionsAndEmbedding",
    "embedding_dim",
    "is_available",
    "is_encoder_available",
    "load_encoder_only",
    "load_pipeline",
    "pipeline_for_image",
    "reset_for_tests",
]
