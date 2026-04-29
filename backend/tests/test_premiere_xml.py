"""Golden-file test for the Premiere XML generator.

If this test starts failing because of an *intentional* schema change, update
``GOLDEN`` below and verify the new output still imports cleanly into Premiere
on the next manual smoke test.
"""
from __future__ import annotations

from pathlib import Path

from app.export.premiere_xml import (
    XmlClip,
    XmlMarker,
    XmlSequence,
    build_incident_xml,
    fps_to_rate,
    serialize,
)


def _build() -> bytes:
    rate25 = fps_to_rate(25.0)
    clip = XmlClip(
        clipitem_id="clip-1",
        file_id="file-1",
        name="example.mp4",
        original_path=Path("/host/data/incidents/i1/originals/example.mp4"),
        duration_frames=500,
        in_frame=0,
        out_frame=500,
        track_start_frame=0,
        rate=rate25,
        width=426,
        height=240,
        has_audio=True,
        markers=[
            XmlMarker(in_frame=100, out_frame=-1, name="point one", comment="a"),
            XmlMarker(in_frame=200, out_frame=300, name="seg", comment="b"),
        ],
    )
    seq = XmlSequence(
        sequence_id="seq-1",
        name="example.mp4",
        duration_frames=500,
        rate=rate25,
        width=426,
        height=240,
        video_tracks=[[clip]],
    )
    tree = build_incident_xml(incident_name="Test incident", sequences=[seq])
    return serialize(tree)


GOLDEN = b"""<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE xmeml>
<xmeml version="5">
  <project>
    <name>Test incident</name>
    <children>
      <sequence id="seq-1">
        <name>example.mp4</name>
        <duration>500</duration>
        <rate>
          <timebase>25</timebase>
          <ntsc>FALSE</ntsc>
        </rate>
        <media>
          <video>
            <format>
              <samplecharacteristics>
                <width>426</width>
                <height>240</height>
                <rate>
                  <timebase>25</timebase>
                  <ntsc>FALSE</ntsc>
                </rate>
              </samplecharacteristics>
            </format>
            <track>
              <clipitem id="clip-1">
                <name>example.mp4</name>
                <duration>500</duration>
                <rate>
                  <timebase>25</timebase>
                  <ntsc>FALSE</ntsc>
                </rate>
                <in>0</in>
                <out>500</out>
                <start>0</start>
                <end>500</end>
                <file id="file-1">
                  <name>example.mp4</name>
                  <pathurl>file:///host/data/incidents/i1/originals/example.mp4</pathurl>
                  <rate>
                    <timebase>25</timebase>
                    <ntsc>FALSE</ntsc>
                  </rate>
                  <duration>500</duration>
                  <media>
                    <video>
                      <samplecharacteristics>
                        <width>426</width>
                        <height>240</height>
                        <rate>
                          <timebase>25</timebase>
                          <ntsc>FALSE</ntsc>
                        </rate>
                      </samplecharacteristics>
                    </video>
                    <audio>
                      <channelcount>2</channelcount>
                    </audio>
                  </media>
                </file>
                <marker>
                  <name>point one</name>
                  <comment>a</comment>
                  <in>100</in>
                  <out>-1</out>
                </marker>
                <marker>
                  <name>seg</name>
                  <comment>b</comment>
                  <in>200</in>
                  <out>300</out>
                </marker>
              </clipitem>
            </track>
          </video>
          <audio>
            <track />
          </audio>
        </media>
      </sequence>
    </children>
  </project>
</xmeml>"""


def test_golden_xml() -> None:
    actual = _build()
    if actual != GOLDEN:
        # Make the diff readable on failure.
        diff_lines: list[str] = []
        for i, (a, b) in enumerate(
            zip(actual.splitlines(), GOLDEN.splitlines(), strict=False)
        ):
            if a != b:
                diff_lines.append(f"line {i}:")
                diff_lines.append(f"  expected: {b!r}")
                diff_lines.append(f"  actual:   {a!r}")
        if not diff_lines:
            diff_lines.append(f"length differs: actual={len(actual)} expected={len(GOLDEN)}")
        raise AssertionError("\n".join(diff_lines))


def test_fps_to_rate_ntsc_film() -> None:
    r = fps_to_rate(23.976)
    assert r.timebase == 24
    assert r.ntsc is True


def test_fps_to_rate_ntsc_drop() -> None:
    r = fps_to_rate(29.97)
    assert r.timebase == 30
    assert r.ntsc is True


def test_fps_to_rate_pal() -> None:
    r = fps_to_rate(25.0)
    assert r.timebase == 25
    assert r.ntsc is False


def test_fps_to_rate_30_nominal() -> None:
    r = fps_to_rate(30.0)
    assert r.timebase == 30
    assert r.ntsc is False
