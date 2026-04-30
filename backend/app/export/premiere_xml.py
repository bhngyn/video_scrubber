"""Adobe Premiere / Final Cut Pro 7 XML interchange generator.

Premiere reads the legacy FCP7 XML format. We hand-build it via
``xml.etree.ElementTree`` (per CLAUDE.md: "don't template strings"), driven by
typed dataclasses so the wire format and the data model stay in sync.

CLAUDE.md is explicit:
- Each video → ``<clipitem>`` referencing the **original** file path.
- Markers → ``<marker>`` inside the clipitem with frame-based ``<in>``/``<out>``.
- Sync groups → stacked tracks with offsets in frames.
- Use the source's framerate, not the proxy's. (They match for CFR sources;
  for VFR sources we declared the CFR-coerced rate at ingest, which is what
  the marker frames live in.)

NTSC rates: ``timebase=30 + ntsc=TRUE`` means 29.97; ``timebase=24 + ntsc=TRUE``
means 23.976. Everything else is ``ntsc=FALSE``.
"""
from __future__ import annotations

import xml.etree.ElementTree as ET
from dataclasses import dataclass, field
from pathlib import Path
from typing import Iterable
from urllib.parse import quote


# ---------------------------------------------------------------------------
# Rate handling
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class Rate:
    timebase: int
    ntsc: bool = False

    def to_element(self) -> ET.Element:
        e = ET.Element("rate")
        ET.SubElement(e, "timebase").text = str(self.timebase)
        ET.SubElement(e, "ntsc").text = "TRUE" if self.ntsc else "FALSE"
        return e


def fps_to_rate(fps: float | None, ntsc_hint: bool | None = None) -> Rate:
    """Map a probed FPS to a Premiere-friendly Rate.

    Standard NTSC fractions: 23.976 (24/1.001), 29.97 (30/1.001), 59.94 (60/1.001).
    If ``ntsc_hint`` is provided (e.g., from an Assembly's stored flag), force
    that on the result; useful when the user picks "29.97 (ntsc)" explicitly.
    """
    if not fps or fps <= 0:
        return Rate(timebase=30, ntsc=False)
    if ntsc_hint is True:
        return Rate(timebase=int(round(fps)), ntsc=True)
    candidates: list[tuple[Rate, float]] = [
        (Rate(timebase=24, ntsc=True), 24 / 1.001),
        (Rate(timebase=30, ntsc=True), 30 / 1.001),
        (Rate(timebase=60, ntsc=True), 60 / 1.001),
    ]
    for r, exact in candidates:
        if abs(fps - exact) < 0.01:
            return r
    return Rate(timebase=int(round(fps)), ntsc=False)


# ---------------------------------------------------------------------------
# Marker / clip / sequence
# ---------------------------------------------------------------------------


@dataclass
class XmlMarker:
    """Frame-based, half-open. Point markers have ``out = -1``."""

    in_frame: int
    out_frame: int  # -1 for point
    name: str = ""
    comment: str = ""

    def to_element(self) -> ET.Element:
        e = ET.Element("marker")
        ET.SubElement(e, "name").text = self.name or ""
        ET.SubElement(e, "comment").text = self.comment or ""
        ET.SubElement(e, "in").text = str(self.in_frame)
        ET.SubElement(e, "out").text = str(self.out_frame)
        return e


@dataclass
class XmlClip:
    clipitem_id: str
    file_id: str
    name: str
    original_path: Path
    duration_frames: int
    in_frame: int
    out_frame: int
    track_start_frame: int  # placement on sequence track
    rate: Rate
    width: int | None
    height: int | None
    has_audio: bool
    markers: list[XmlMarker] = field(default_factory=list)

    def to_track_clipitem(self) -> ET.Element:
        clip = ET.Element("clipitem", attrib={"id": self.clipitem_id})
        ET.SubElement(clip, "name").text = self.name
        ET.SubElement(clip, "duration").text = str(self.duration_frames)
        clip.append(self.rate.to_element())
        ET.SubElement(clip, "in").text = str(self.in_frame)
        ET.SubElement(clip, "out").text = str(self.out_frame)
        ET.SubElement(clip, "start").text = str(self.track_start_frame)
        ET.SubElement(clip, "end").text = str(self.track_start_frame + (self.out_frame - self.in_frame))
        clip.append(self._file_element())
        for m in self.markers:
            clip.append(m.to_element())
        return clip

    def _file_element(self) -> ET.Element:
        f = ET.Element("file", attrib={"id": self.file_id})
        ET.SubElement(f, "name").text = self.original_path.name
        # file:// URI with proper percent-encoding for spaces, colons, parens.
        ET.SubElement(f, "pathurl").text = _path_to_file_uri(self.original_path)
        f.append(self.rate.to_element())
        ET.SubElement(f, "duration").text = str(self.duration_frames)
        media = ET.SubElement(f, "media")
        v = ET.SubElement(media, "video")
        sc = ET.SubElement(v, "samplecharacteristics")
        if self.width is not None:
            ET.SubElement(sc, "width").text = str(self.width)
        if self.height is not None:
            ET.SubElement(sc, "height").text = str(self.height)
        sc.append(self.rate.to_element())
        if self.has_audio:
            a = ET.SubElement(media, "audio")
            ET.SubElement(a, "channelcount").text = "2"
        return f


@dataclass
class XmlSequence:
    sequence_id: str
    name: str
    duration_frames: int
    rate: Rate
    width: int
    height: int
    video_tracks: list[list[XmlClip]] = field(default_factory=list)

    def to_element(self) -> ET.Element:
        seq = ET.Element("sequence", attrib={"id": self.sequence_id})
        ET.SubElement(seq, "name").text = self.name
        ET.SubElement(seq, "duration").text = str(self.duration_frames)
        seq.append(self.rate.to_element())
        media = ET.SubElement(seq, "media")
        video = ET.SubElement(media, "video")

        # Sample characteristics for the *sequence* (canvas size).
        v_format = ET.SubElement(video, "format")
        v_sc = ET.SubElement(v_format, "samplecharacteristics")
        ET.SubElement(v_sc, "width").text = str(self.width)
        ET.SubElement(v_sc, "height").text = str(self.height)
        v_sc.append(self.rate.to_element())

        for track_clips in self.video_tracks:
            t = ET.SubElement(video, "track")
            for c in track_clips:
                t.append(c.to_track_clipitem())

        # An empty audio track (Premiere likes the symmetry).
        audio = ET.SubElement(media, "audio")
        ET.SubElement(audio, "track")
        return seq


# ---------------------------------------------------------------------------
# Top-level builder
# ---------------------------------------------------------------------------


def _path_to_file_uri(p: Path) -> str:
    """Map a Path to a ``file://`` URL with proper encoding for spaces, colons,
    parens, etc. We don't try to make Premiere happy on a different host —
    paths are local-fs paths the investigator's machine will see.
    """
    abs_path = str(p)
    encoded = quote(abs_path, safe="/")
    return f"file://{encoded}"


def build_incident_xml(
    *,
    incident_name: str,
    sequences: Iterable[XmlSequence],
) -> ET.ElementTree:
    """Compose the root ``<xmeml>`` element with one or more ``<sequence>``s."""
    root = ET.Element("xmeml", attrib={"version": "5"})
    project = ET.SubElement(root, "project")
    ET.SubElement(project, "name").text = incident_name
    children = ET.SubElement(project, "children")
    for seq in sequences:
        children.append(seq.to_element())
    return ET.ElementTree(root)


def serialize(tree: ET.ElementTree) -> bytes:
    # Stable indent helps golden-file diffing.
    ET.indent(tree, space="  ")
    return (
        b'<?xml version="1.0" encoding="UTF-8"?>\n'
        b"<!DOCTYPE xmeml>\n"
        + ET.tostring(tree.getroot(), encoding="utf-8", xml_declaration=False)
    )
