// Reads a movie's real resolution, codec and HDR format from its MKV or MP4 header, so two
// copies of one film are told apart even when a release name leaves these out.
import { promises as fs } from "node:fs";

export interface VideoProbe {
  width: number;
  height: number;
  resolution: string;
  codec?: string;
  hdr: boolean;
  dolbyVision: boolean;
}

// Header reads only. A whole moov box above this is not worth reading.
const MAX_BOX_BYTES = 64 * 1024 * 1024;
const CHUNK_BYTES = 256 * 1024;

export async function probeVideo(filePath: string): Promise<VideoProbe | null> {
  let handle: fs.FileHandle | null = null;

  try {
    handle = await fs.open(filePath, "r");
    const reader = new ChunkReader(handle, (await handle.stat()).size);
    const magic = await reader.read(0, 12);

    if (magic.length >= 4 && magic.readUInt32BE(0) === 0x1a45dfa3) {
      return await probeMatroska(reader);
    }

    if (magic.length >= 8 && magic.toString("latin1", 4, 8) === "ftyp") {
      return await probeMp4(reader);
    }

    return null;
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

// Label by width as well as height: a 2.39:1 film at 3840x1608 is still 2160p.
export function resolutionLabel(width: number, height: number): string {
  if (width >= 3200 || height >= 1800) return "2160p";
  if (width >= 1800 || height >= 1000) return "1080p";
  if (width >= 1200 || height >= 700) return "720p";
  return `${height}p`;
}

// ------------------------------------------------------------------ Matroska

const MKV = {
  segment: 0x18538067,
  seekHead: 0x114d9b74,
  seek: 0x4dbb,
  seekId: 0x53ab,
  seekPosition: 0x53ac,
  tracks: 0x1654ae6b,
  trackEntry: 0xae,
  trackType: 0x83,
  codecId: 0x86,
  video: 0xe0,
  pixelWidth: 0xb0,
  pixelHeight: 0xba,
  colour: 0x55b0,
  transfer: 0x55ba,
  blockAdditionMapping: 0x41e4,
  blockAddIdType: 0x41e7,
  cluster: 0x1f43b675
};

interface EbmlElement {
  id: number;
  dataStart: number;
  // null when the size is unknown (a live-written Segment or Cluster)
  dataEnd: number | null;
}

async function probeMatroska(reader: ChunkReader): Promise<VideoProbe | null> {
  const header = await readEbmlElement(reader, 0);
  if (!header || header.dataEnd === null) return null;

  const segment = await readEbmlElement(reader, header.dataEnd);
  if (!segment || segment.id !== MKV.segment) return null;
  const segmentEnd = segment.dataEnd ?? reader.size;

  // Tracks normally sits near the start; otherwise the SeekHead says where it is.
  let tracksAt: number | null = null;
  let offset = segment.dataStart;
  while (offset < segmentEnd) {
    const element = await readEbmlElement(reader, offset);
    if (!element || element.dataEnd === null || element.id === MKV.cluster) break;

    if (element.id === MKV.tracks) {
      tracksAt = offset;
      break;
    }

    if (element.id === MKV.seekHead && tracksAt === null) {
      tracksAt = await findSeekPosition(reader, element, segment.dataStart, MKV.tracks);
    }

    offset = element.dataEnd;
  }

  if (tracksAt === null) return null;
  const tracks = await readEbmlElement(reader, tracksAt);
  if (!tracks || tracks.id !== MKV.tracks || tracks.dataEnd === null) return null;

  for (const entry of await ebmlChildren(reader, tracks)) {
    if (entry.id !== MKV.trackEntry) continue;
    const probe = await readMatroskaTrack(reader, entry);
    if (probe) return probe;
  }

  return null;
}

async function readMatroskaTrack(reader: ChunkReader, entry: EbmlElement): Promise<VideoProbe | null> {
  let isVideo = false;
  let codecId = "";
  let width = 0;
  let height = 0;
  let transfer = 0;
  let dolbyVision = false;

  for (const child of await ebmlChildren(reader, entry)) {
    if (child.id === MKV.trackType) isVideo = (await readEbmlUint(reader, child)) === 1;
    else if (child.id === MKV.codecId) codecId = await readEbmlString(reader, child);
    else if (child.id === MKV.blockAdditionMapping) {
      for (const mapping of await ebmlChildren(reader, child)) {
        if (mapping.id !== MKV.blockAddIdType) continue;
        const type = await readEbmlUint(reader, mapping);
        // "dvcC" and "dvvC" carry a Dolby Vision configuration record.
        if (type === 0x64766343 || type === 0x64767643) dolbyVision = true;
      }
    } else if (child.id === MKV.video) {
      for (const field of await ebmlChildren(reader, child)) {
        if (field.id === MKV.pixelWidth) width = await readEbmlUint(reader, field);
        else if (field.id === MKV.pixelHeight) height = await readEbmlUint(reader, field);
        else if (field.id === MKV.colour) {
          for (const colour of await ebmlChildren(reader, field)) {
            if (colour.id === MKV.transfer) transfer = await readEbmlUint(reader, colour);
          }
        }
      }
    }
  }

  if (!isVideo || !width || !height) return null;

  return {
    width,
    height,
    resolution: resolutionLabel(width, height),
    codec: matroskaCodecLabel(codecId),
    // 16 is PQ (SMPTE 2084, HDR10 and Dolby Vision bases), 18 is HLG.
    hdr: transfer === 16 || transfer === 18,
    dolbyVision
  };
}

function matroskaCodecLabel(codecId: string): string | undefined {
  if (codecId.startsWith("V_MPEGH/ISO/HEVC")) return "HEVC";
  if (codecId.startsWith("V_MPEG4/ISO/AVC")) return "H264";
  if (codecId === "V_AV1") return "AV1";
  return undefined;
}

async function findSeekPosition(
  reader: ChunkReader,
  seekHead: EbmlElement,
  segmentDataStart: number,
  wantedId: number
): Promise<number | null> {
  for (const seek of await ebmlChildren(reader, seekHead)) {
    if (seek.id !== MKV.seek) continue;
    let id = 0;
    let position: number | null = null;
    for (const field of await ebmlChildren(reader, seek)) {
      if (field.id === MKV.seekId) id = await readEbmlUint(reader, field);
      else if (field.id === MKV.seekPosition) position = await readEbmlUint(reader, field);
    }
    if (id === wantedId && position !== null) return segmentDataStart + position;
  }
  return null;
}

async function ebmlChildren(reader: ChunkReader, parent: EbmlElement): Promise<EbmlElement[]> {
  const children: EbmlElement[] = [];
  const end = parent.dataEnd ?? reader.size;
  let offset = parent.dataStart;

  while (offset < end && children.length < 4096) {
    const child = await readEbmlElement(reader, offset);
    if (!child || child.dataEnd === null) break;
    children.push(child);
    offset = child.dataEnd;
  }

  return children;
}

async function readEbmlElement(reader: ChunkReader, offset: number): Promise<EbmlElement | null> {
  const bytes = await reader.read(offset, 12);
  const id = readVint(bytes, 0, true);
  if (!id) return null;
  const size = readVint(bytes, id.length, false);
  if (!size) return null;

  const dataStart = offset + id.length + size.length;
  return {
    id: id.value,
    dataStart,
    dataEnd: size.unknown ? null : dataStart + size.value
  };
}

// EBML variable-length integer. IDs keep their length marker bit; sizes drop it.
function readVint(
  bytes: Buffer,
  at: number,
  keepMarker: boolean
): { value: number; length: number; unknown: boolean } | null {
  if (at >= bytes.length) return null;
  const first = bytes[at];
  let length = 1;
  while (length <= 8 && !(first & (0x80 >> (length - 1)))) length += 1;
  if (length > 8 || at + length > bytes.length) return null;

  let value = keepMarker ? first : first & (0xff >> length);
  let allOnes = value === 0xff >> length;
  for (let index = 1; index < length; index += 1) {
    value = value * 256 + bytes[at + index];
    if (bytes[at + index] !== 0xff) allOnes = false;
  }

  return { value, length, unknown: !keepMarker && allOnes };
}

async function readEbmlUint(reader: ChunkReader, element: EbmlElement): Promise<number> {
  const length = Math.min((element.dataEnd ?? element.dataStart) - element.dataStart, 8);
  const bytes = await reader.read(element.dataStart, length);
  let value = 0;
  for (const byte of bytes) value = value * 256 + byte;
  return value;
}

async function readEbmlString(reader: ChunkReader, element: EbmlElement): Promise<string> {
  const length = Math.min((element.dataEnd ?? element.dataStart) - element.dataStart, 256);
  return (await reader.read(element.dataStart, length)).toString("latin1").replace(/\0+$/, "");
}

// ------------------------------------------------------------------ MP4

interface Mp4Box {
  type: string;
  start: number;
  dataStart: number;
  end: number;
}

async function probeMp4(reader: ChunkReader): Promise<VideoProbe | null> {
  // The moov box can sit at the start or the end of the file, so walk the top level.
  let offset = 0;
  let moov: Mp4Box | null = null;
  while (offset < reader.size) {
    const box = await readMp4BoxHeader(reader, offset, reader.size);
    if (!box) break;
    if (box.type === "moov") {
      moov = box;
      break;
    }
    offset = box.end;
  }

  if (!moov || moov.end - moov.start > MAX_BOX_BYTES) return null;
  const data = await reader.read(moov.start, moov.end - moov.start);

  for (const trak of bufferBoxes(data, 8, data.length).filter((box) => box.type === "trak")) {
    const mdia = bufferBoxes(data, trak.dataStart, trak.end).find((box) => box.type === "mdia");
    if (!mdia) continue;
    const mdiaChildren = bufferBoxes(data, mdia.dataStart, mdia.end);
    const hdlr = mdiaChildren.find((box) => box.type === "hdlr");
    if (!hdlr || data.toString("latin1", hdlr.dataStart + 8, hdlr.dataStart + 12) !== "vide") continue;

    const stsd = findPath(data, mdiaChildren, ["minf", "stbl", "stsd"]);
    if (!stsd) continue;
    // stsd: version and flags (4), entry count (4), then sample entries.
    const entry = bufferBoxes(data, stsd.dataStart + 8, stsd.end)[0];
    if (!entry) continue;

    // Visual sample entry: 6 reserved, 2 data reference, 16 pre-defined, then width and height.
    const width = data.readUInt16BE(entry.dataStart + 24);
    const height = data.readUInt16BE(entry.dataStart + 26);
    if (!width || !height) continue;

    const children = bufferBoxes(data, entry.dataStart + 78, entry.end);
    const colr = children.find((box) => box.type === "colr" && data.toString("latin1", box.dataStart, box.dataStart + 4) === "nclx");
    const transfer = colr ? data.readUInt16BE(colr.dataStart + 6) : 0;

    return {
      width,
      height,
      resolution: resolutionLabel(width, height),
      codec: mp4CodecLabel(entry.type),
      hdr: transfer === 16 || transfer === 18,
      dolbyVision:
        ["dvh1", "dvhe", "dva1", "dvav", "dav1"].includes(entry.type) ||
        children.some((box) => ["dvcC", "dvvC", "dvwC"].includes(box.type))
    };
  }

  return null;
}

function mp4CodecLabel(type: string): string | undefined {
  if (["hvc1", "hev1", "dvh1", "dvhe"].includes(type)) return "HEVC";
  if (["avc1", "avc3", "dva1", "dvav"].includes(type)) return "H264";
  if (["av01", "dav1"].includes(type)) return "AV1";
  return undefined;
}

function findPath(data: Buffer, boxes: Mp4Box[], path: string[]): Mp4Box | null {
  let current = boxes;
  let found: Mp4Box | undefined;
  for (const type of path) {
    found = current.find((box) => box.type === type);
    if (!found) return null;
    current = bufferBoxes(data, found.dataStart, found.end);
  }
  return found ?? null;
}

function bufferBoxes(data: Buffer, start: number, end: number): Mp4Box[] {
  const boxes: Mp4Box[] = [];
  let offset = start;
  while (offset + 8 <= end && boxes.length < 4096) {
    let size = data.readUInt32BE(offset);
    let headerLength = 8;
    if (size === 1) {
      if (offset + 16 > end) break;
      size = Number(data.readBigUInt64BE(offset + 8));
      headerLength = 16;
    } else if (size === 0) {
      size = end - offset;
    }
    if (size < headerLength || offset + size > end) break;
    boxes.push({
      type: data.toString("latin1", offset + 4, offset + 8),
      start: offset,
      dataStart: offset + headerLength,
      end: offset + size
    });
    offset += size;
  }
  return boxes;
}

async function readMp4BoxHeader(reader: ChunkReader, offset: number, limit: number): Promise<Mp4Box | null> {
  const bytes = await reader.read(offset, 16);
  if (bytes.length < 8) return null;
  let size = bytes.readUInt32BE(0);
  let headerLength = 8;
  if (size === 1) {
    if (bytes.length < 16) return null;
    size = Number(bytes.readBigUInt64BE(8));
    headerLength = 16;
  } else if (size === 0) {
    size = limit - offset;
  }
  if (size < headerLength) return null;
  return {
    type: bytes.toString("latin1", 4, 8),
    start: offset,
    dataStart: offset + headerLength,
    end: Math.min(offset + size, limit)
  };
}

// ------------------------------------------------------------------ reading

// Caches 256 KB chunks so walking small header elements does not read the disk (or a NAS
// share) once per element.
class ChunkReader {
  private readonly chunks = new Map<number, Buffer>();

  constructor(
    private readonly handle: fs.FileHandle,
    public readonly size: number
  ) {}

  async read(offset: number, length: number): Promise<Buffer> {
    const end = Math.min(offset + length, this.size);
    if (offset >= end) return Buffer.alloc(0);

    if (end - offset > CHUNK_BYTES) {
      const buffer = Buffer.alloc(end - offset);
      const { bytesRead } = await this.handle.read(buffer, 0, buffer.length, offset);
      return buffer.subarray(0, bytesRead);
    }

    const parts: Buffer[] = [];
    let position = offset;
    while (position < end) {
      const chunkIndex = Math.floor(position / CHUNK_BYTES);
      const chunk = await this.chunk(chunkIndex);
      const chunkStart = chunkIndex * CHUNK_BYTES;
      const from = position - chunkStart;
      const to = Math.min(end - chunkStart, chunk.length);
      if (to <= from) break;
      parts.push(chunk.subarray(from, to));
      position = chunkStart + to;
    }
    return Buffer.concat(parts);
  }

  private async chunk(index: number): Promise<Buffer> {
    const cached = this.chunks.get(index);
    if (cached) return cached;
    if (this.chunks.size > 64) this.chunks.clear();
    const buffer = Buffer.alloc(CHUNK_BYTES);
    const { bytesRead } = await this.handle.read(buffer, 0, CHUNK_BYTES, index * CHUNK_BYTES);
    const chunk = buffer.subarray(0, bytesRead);
    this.chunks.set(index, chunk);
    return chunk;
  }
}
