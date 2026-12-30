// Checks for reading resolution, codec and HDR from MKV and MP4 headers. Run with: npm run check:probe
// Builds tiny files with only the header structures the reader looks at.
import { createRequire } from "node:module";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const projectRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const { probeVideo, resolutionLabel } = require(path.join(projectRoot, "dist-electron", "main", "video-probe.js"));

// ---------------------------------------------------------------- EBML

function idBytes(id) {
  const bytes = [];
  let value = id;
  while (value > 0) {
    bytes.unshift(value & 0xff);
    value = Math.floor(value / 256);
  }
  return Buffer.from(bytes);
}

function sizeBytes(size) {
  // 8-byte size: marker 0x01 then seven bytes.
  const buffer = Buffer.alloc(8);
  buffer[0] = 0x01;
  let value = size;
  for (let index = 7; index >= 1; index -= 1) {
    buffer[index] = value & 0xff;
    value = Math.floor(value / 256);
  }
  return buffer;
}

function el(id, ...children) {
  const data = Buffer.concat(children);
  return Buffer.concat([idBytes(id), sizeBytes(data.length), data]);
}

function uint(id, value, length = 4) {
  const buffer = Buffer.alloc(length);
  buffer.writeUIntBE(value, 0, length);
  return el(id, buffer);
}

function str(id, value) {
  return el(id, Buffer.from(value, "latin1"));
}

function mkv({ width, height, codec, transfer, dolbyVision, unknownSegmentSize, tracksAfterCluster }) {
  const video = el(
    0xe0,
    uint(0xb0, width, 2),
    uint(0xba, height, 2),
    ...(transfer ? [el(0x55b0, uint(0x55ba, transfer, 1))] : [])
  );
  const audio = el(0xae, uint(0x83, 2, 1), str(0x86, "A_EAC3"));
  const videoTrack = el(
    0xae,
    uint(0x83, 1, 1),
    str(0x86, codec),
    video,
    ...(dolbyVision ? [el(0x41e4, uint(0x41e7, 0x64766343, 4))] : [])
  );
  const tracks = el(0x1654ae6b, audio, videoTrack);
  const info = el(0x1549a966, uint(0x2ad7b1, 1000000, 4));
  const cluster = el(0x1f43b675, uint(0xe7, 0, 1));
  const header = el(0x1a45dfa3, str(0x4282, "matroska"));

  let segmentData;
  if (tracksAfterCluster) {
    // SeekHead points past the first cluster; its position is relative to the segment data.
    const seekHeadLength = el(0x114d9b74, el(0x4dbb, uint(0x53ab, 0x1654ae6b, 4), uint(0x53ac, 0, 4))).length;
    const position = seekHeadLength + info.length + cluster.length;
    const seekHead = el(0x114d9b74, el(0x4dbb, uint(0x53ab, 0x1654ae6b, 4), uint(0x53ac, position, 4)));
    segmentData = Buffer.concat([seekHead, info, cluster, tracks]);
  } else {
    segmentData = Buffer.concat([info, tracks, cluster]);
  }

  const segmentHeader = unknownSegmentSize
    ? Buffer.concat([idBytes(0x18538067), Buffer.from([0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff])])
    : Buffer.concat([idBytes(0x18538067), sizeBytes(segmentData.length)]);
  return Buffer.concat([header, segmentHeader, segmentData]);
}

// ---------------------------------------------------------------- MP4

function box(type, ...children) {
  const data = Buffer.concat(children);
  const header = Buffer.alloc(8);
  header.writeUInt32BE(data.length + 8, 0);
  header.write(type, 4, "latin1");
  return Buffer.concat([header, data]);
}

function mp4({ width, height, entryType, transfer, dolbyVision, moovFirst }) {
  const visual = Buffer.alloc(78);
  visual.writeUInt16BE(1, 6);
  visual.writeUInt16BE(width, 24);
  visual.writeUInt16BE(height, 26);
  const colr = transfer
    ? [box("colr", Buffer.concat([Buffer.from("nclx", "latin1"), Buffer.from([0, 9, 0, transfer, 0, 9, 0])]))]
    : [];
  const entry = box(entryType, visual, box("hvcC", Buffer.alloc(4)), ...colr, ...(dolbyVision ? [box("dvcC", Buffer.alloc(24))] : []));
  const stsdHeader = Buffer.alloc(8);
  stsdHeader.writeUInt32BE(1, 4);
  const hdlr = (handler) => box("hdlr", Buffer.concat([Buffer.alloc(8), Buffer.from(handler, "latin1"), Buffer.alloc(13)]));
  const audioTrak = box("trak", box("mdia", hdlr("soun")));
  const videoTrak = box(
    "trak",
    box("tkhd", Buffer.alloc(84)),
    box("mdia", hdlr("vide"), box("minf", box("stbl", box("stsd", stsdHeader, entry))))
  );
  const moov = box("moov", box("mvhd", Buffer.alloc(100)), audioTrak, videoTrak);
  const ftyp = box("ftyp", Buffer.from("isom\0\0\0\0isom", "latin1"));
  const mdat = box("mdat", Buffer.alloc(300000));
  return moovFirst ? Buffer.concat([ftyp, moov, mdat]) : Buffer.concat([ftyp, mdat, moov]);
}

// ---------------------------------------------------------------- cases

const cases = [
  ["4K scope HEVC with Dolby Vision (MKV)", "a.mkv", mkv({ width: 3840, height: 1608, codec: "V_MPEGH/ISO/HEVC", dolbyVision: true }), ["2160p", "HEVC", false, true]],
  ["HDR10 from the Colour element (MKV)", "b.mkv", mkv({ width: 3840, height: 2160, codec: "V_MPEGH/ISO/HEVC", transfer: 16 }), ["2160p", "HEVC", true, false]],
  ["1080p H.264 with an unknown-size Segment (MKV)", "c.mkv", mkv({ width: 1920, height: 808, codec: "V_MPEG4/ISO/AVC", unknownSegmentSize: true }), ["1080p", "H264", false, false]],
  ["Tracks found through the SeekHead (MKV)", "d.mkv", mkv({ width: 1280, height: 536, codec: "V_AV1", tracksAfterCluster: true }), ["720p", "AV1", false, false]],
  ["moov at the end, H.264 1080p (MP4)", "e.mp4", mp4({ width: 1920, height: 808, entryType: "avc1" }), ["1080p", "H264", false, false]],
  ["moov first, HEVC HDR with Dolby Vision (MP4)", "f.mp4", mp4({ width: 3840, height: 1600, entryType: "hvc1", transfer: 16, dolbyVision: true, moovFirst: true }), ["2160p", "HEVC", true, true]],
  ["not a video", "g.mkv", Buffer.from("not a video file at all"), null]
];

const dir = mkdtempSync(path.join(os.tmpdir(), "folderbot-probe-"));
let passed = 0;
let failed = 0;

function report(ok, description, detail) {
  if (ok) {
    passed += 1;
    console.log(`  ok   ${description}`);
  } else {
    failed += 1;
    console.log(`  FAIL ${description}: ${detail}`);
  }
}

try {
  for (const [description, name, bytes, expected] of cases) {
    const filePath = path.join(dir, name);
    writeFileSync(filePath, bytes);
    const probe = await probeVideo(filePath);
    const actual = probe ? [probe.resolution, probe.codec, probe.hdr, probe.dolbyVision] : null;
    report(JSON.stringify(actual) === JSON.stringify(expected), description, `got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
  }

  for (const [width, height, expected] of [
    [3840, 2160, "2160p"],
    [3840, 1608, "2160p"],
    [1920, 1080, "1080p"],
    [1920, 800, "1080p"],
    [1440, 1080, "1080p"],
    [1280, 536, "720p"],
    [720, 480, "480p"],
    [720, 576, "576p"]
  ]) {
    const actual = resolutionLabel(width, height);
    report(actual === expected, `${width}x${height} is ${expected}`, `got ${actual}`);
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log(`${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
