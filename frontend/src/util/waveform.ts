/**
 * Video Explorer waveform binary parser. Mirrors the Python writer at
 * common/video_explorer_common/ingest/waveform.py — keep them in lockstep.
 *
 * Layout (LE, 18-byte header):
 *   magic           4 bytes   "SWAV"
 *   version         u8        1
 *   channels        u8        1 (mono in MVP)
 *   sample_rate     u32
 *   bucket_samples  u32
 *   num_buckets     u32
 *   [num_buckets * channels pairs of (min:i16, max:i16)]
 */

export interface WaveformHeader {
  version: number;
  channels: number;
  sampleRate: number;
  bucketSamples: number;
  numBuckets: number;
}

export interface WaveformData extends WaveformHeader {
  /** Interleaved min/max int16 pairs; length === numBuckets * channels * 2. */
  peaks: Int16Array;
  /** Seconds covered per bucket. */
  bucketSeconds: number;
}

export const WAVEFORM_MAGIC = "SWAV";
export const WAVEFORM_VERSION = 1;
export const HEADER_LEN = 18;
export const PAIR_LEN = 4;

export class WaveformParseError extends Error {}

export function parseWaveform(buffer: ArrayBuffer): WaveformData {
  if (buffer.byteLength < HEADER_LEN) {
    throw new WaveformParseError(
      `buffer too small: ${buffer.byteLength} < ${HEADER_LEN}`
    );
  }
  const view = new DataView(buffer);
  const magic = String.fromCharCode(
    view.getUint8(0),
    view.getUint8(1),
    view.getUint8(2),
    view.getUint8(3)
  );
  if (magic !== WAVEFORM_MAGIC) {
    throw new WaveformParseError(`bad magic: ${JSON.stringify(magic)}`);
  }
  const version = view.getUint8(4);
  if (version !== WAVEFORM_VERSION) {
    throw new WaveformParseError(`bad version: ${version}`);
  }
  const channels = view.getUint8(5);
  const sampleRate = view.getUint32(6, /* littleEndian */ true);
  const bucketSamples = view.getUint32(10, true);
  const numBuckets = view.getUint32(14, true);

  const expectedBodyBytes = numBuckets * channels * PAIR_LEN;
  if (buffer.byteLength < HEADER_LEN + expectedBodyBytes) {
    throw new WaveformParseError(
      `truncated body: have ${buffer.byteLength - HEADER_LEN}, expect ${expectedBodyBytes}`
    );
  }
  // Int16Array views require alignment to 2 bytes. Header is 18 bytes — even —
  // so the body view aligns cleanly.
  const peaks = new Int16Array(buffer, HEADER_LEN, numBuckets * channels * 2);

  return {
    version,
    channels,
    sampleRate,
    bucketSamples,
    numBuckets,
    bucketSeconds: bucketSamples / sampleRate,
    peaks,
  };
}
