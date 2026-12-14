import type { PieceIndex } from "./shared.js";

/** The boxes directly inside `buf[from, to)`: type and where the payload is. */
function* boxes(
  buf: Buffer,
  from = 0,
  to = buf.length,
): Generator<{ type: string; start: number; body: number; end: number }> {
  let at = from;
  while (at + 8 <= to) {
    let size = buf.readUInt32BE(at);
    let body = at + 8;
    if (size === 1) {
      if (at + 16 > to) return;
      size = Number(buf.readBigUInt64BE(at + 8));
      body = at + 16;
    } else if (size === 0) size = to - at;
    if (size < body - at || at + size > to) return;
    yield { type: buf.toString("latin1", at + 4, at + 8), start: at, body, end: at + size };
    at += size;
  }
}

const childBox = (buf: Buffer, parent: { body: number; end: number }, type: string) =>
  [...boxes(buf, parent.body, parent.end)].find((b) => b.type === type);

/** A fragmented MP4's video track (id and timescale) and where its init segment (ftyp + moov) ends. */
export function videoTrackOf(head: Buffer): { trackId: number; timescale: number; initEnd: number } | null {
  const moov = [...boxes(head)].find((b) => b.type === "moov");
  if (!moov) return null;
  for (const trak of boxes(head, moov.body, moov.end)) {
    if (trak.type !== "trak") continue;
    const tkhd = childBox(head, trak, "tkhd");
    const mdia = childBox(head, trak, "mdia");
    const mdhd = mdia && childBox(head, mdia, "mdhd");
    const hdlr = mdia && childBox(head, mdia, "hdlr");
    if (!tkhd || !mdhd || !hdlr || head.toString("latin1", hdlr.body + 8, hdlr.body + 12) !== "vide") continue;
    const v1 = (b: { body: number }) => head[b.body] === 1;
    const trackId = head.readUInt32BE(tkhd.body + (v1(tkhd) ? 20 : 12));
    const timescale = head.readUInt32BE(mdhd.body + (v1(mdhd) ? 20 : 12));
    return timescale > 0 ? { trackId, timescale, initEnd: moov.end } : null;
  }
  return null;
}

/**
 * Move fragments cut out of a file to `shift` bytes earlier: ffmpeg's muxer writes
 * each track fragment's base data offset (tfhd) as an absolute file position.
 */
export function rebaseFragments(body: Buffer, shift: number): Buffer {
  const out = Buffer.from(body);
  for (const moof of boxes(out)) {
    if (moof.type !== "moof") continue;
    for (const traf of boxes(out, moof.body, moof.end)) {
      const tfhd = traf.type === "traf" ? childBox(out, traf, "tfhd") : undefined;
      if (!tfhd || !(out.readUInt32BE(tfhd.body) & 0x000001) || tfhd.body + 16 > tfhd.end) continue;
      out.writeBigUInt64BE(out.readBigUInt64BE(tfhd.body + 8) - BigInt(shift), tfhd.body + 8);
    }
  }
  return out;
}

/**
 * Fragments cut out of a file at byte `at`, as a media segment a browser's player takes: ffmpeg's muxer
 * writes each track fragment's data position as an absolute file offset (tfhd base data offset), which
 * players refuse in a segment, so it is rewritten relative to the fragment (default-base-is-moof).
 */
export function segmentOf(body: Buffer, at: number): Buffer {
  const parts: Buffer[] = [];
  let copied = 0;
  for (const moof of boxes(body)) {
    if (moof.type !== "moof") continue;
    const out = Buffer.from(body.subarray(moof.start, moof.end));
    const cuts: number[] = []; // where, in `out`, an 8-byte base data offset is dropped
    const runs: Array<{ field: number; base: number }> = [];
    for (const traf of boxes(body, moof.body, moof.end)) {
      const tfhd = traf.type === "traf" ? childBox(body, traf, "tfhd") : undefined;
      if (!tfhd || !(body.readUInt32BE(tfhd.body) & 0x000001) || tfhd.body + 16 > tfhd.end) continue;
      const base = Number(body.readBigUInt64BE(tfhd.body + 8));
      out.writeUInt32BE((body.readUInt32BE(tfhd.body) & ~0x000001) | 0x020000, tfhd.body - moof.start);
      for (const box of [tfhd, traf]) out.writeUInt32BE(box.end - box.start - 8, box.start - moof.start);
      cuts.push(tfhd.body + 8 - moof.start);
      for (const trun of boxes(body, traf.body, traf.end)) {
        if (trun.type === "trun" && body.readUInt32BE(trun.body) & 0x000001)
          runs.push({ field: trun.body + 8 - moof.start, base });
      }
    }
    if (!cuts.length) continue;
    // The data moves closer to the fragment's start by what was dropped before it.
    for (const run of runs)
      out.writeInt32BE(run.base + out.readInt32BE(run.field) - (at + moof.start) - cuts.length * 8, run.field);
    out.writeUInt32BE(out.length - cuts.length * 8, 0);
    parts.push(body.subarray(copied, moof.start));
    let from = 0;
    for (const cut of cuts) {
      parts.push(out.subarray(from, cut));
      from = cut + 8;
    }
    parts.push(out.subarray(from));
    copied = moof.end;
  }
  parts.push(body.subarray(copied));
  return Buffer.concat(parts);
}

/**
 * A finished piece as an HLS playlist, one segment per key frame, each a part of the piece by its byte offsets.
 * A browser given the bare file has to read it from the start to reach a moment (the fragments carry no
 * index a player uses); with the playlist it fetches only the init segment and the fragments it plays.
 */
export function playlistOf(
  index: Pick<PieceIndex, "track" | "points" | "dataEnd">,
  uri: string,
  seconds: number,
): string {
  const starts = index.points.filter((p, i, all) => i === 0 || p.offset > all[i - 1]!.offset);
  const time = (i: number) => starts[i]!.time / index.track.timescale;
  const lengths = starts.map((_, i) =>
    Math.max(0.001, (i + 1 < starts.length ? time(i + 1) : Math.max(seconds, time(i) + 0.001)) - time(i)),
  );
  const lines = [
    "#EXTM3U",
    "#EXT-X-VERSION:7",
    `#EXT-X-TARGETDURATION:${Math.ceil(Math.max(...lengths))}`,
    "#EXT-X-PLAYLIST-TYPE:VOD",
    "#EXT-X-INDEPENDENT-SEGMENTS",
    `#EXT-X-MAP:URI="${uri}",BYTERANGE="${index.track.initEnd}@0"`,
  ];
  starts.forEach((p, i) => {
    const end = starts[i + 1]?.offset ?? index.dataEnd;
    lines.push(`#EXTINF:${lengths[i]!.toFixed(3)},`, `${uri}?part=${p.offset}-${end}`);
  });
  return [...lines, "#EXT-X-ENDLIST", ""].join("\n");
}

/** A track's random access points from an mfra box: (time in the track's timescale, moof offset), by time. */
export function syncPointsOf(mfra: Buffer, trackId: number): Array<{ time: number; offset: number }> {
  const root = [...boxes(mfra)].find((b) => b.type === "mfra");
  if (!root) return [];
  for (const tfra of boxes(mfra, root.body, root.end)) {
    if (tfra.type !== "tfra" || mfra.readUInt32BE(tfra.body + 4) !== trackId) continue;
    const v1 = mfra[tfra.body] === 1;
    const sizes = mfra.readUInt32BE(tfra.body + 8);
    const skip = ((sizes >> 4) & 3) + ((sizes >> 2) & 3) + (sizes & 3) + 3;
    const count = mfra.readUInt32BE(tfra.body + 12);
    const points: Array<{ time: number; offset: number }> = [];
    let at = tfra.body + 16;
    for (let i = 0; i < count && at + (v1 ? 16 : 8) + skip <= tfra.end; i += 1) {
      const time = v1 ? Number(mfra.readBigUInt64BE(at)) : mfra.readUInt32BE(at);
      const offset = v1 ? Number(mfra.readBigUInt64BE(at + 8)) : mfra.readUInt32BE(at + 4);
      points.push({ time, offset });
      at += (v1 ? 16 : 8) + skip;
    }
    return points.sort((a, b) => a.time - b.time);
  }
  return [];
}
