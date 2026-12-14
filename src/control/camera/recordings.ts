import { PIECE_SECONDS, type CameraEvent, type RecordingPiece } from "./shared.js";

const PIECE = /^[\w-]+_(\d{4})-(\d{2})-(\d{2})_(\d{2})-(\d{2})-(\d{2})\.mp4$/;
const EVENT = /^(\d{4})-(\d{2})-(\d{2})_(\d{2})-(\d{2})-(\d{2})_([^/]{1,40})\.mp4$/;
const stamp = (m: RegExpExecArray) => {
  const [y, mo, d, h, mi, s] = m.slice(1, 7).map(Number) as [number, number, number, number, number, number];
  return new Date(y, mo - 1, d, h, mi, s).getTime();
};

/** Recording pieces from their file names, each ending where the next begins (or after its usual length). */
export function piecesOf(files: string[], now = Date.now()): RecordingPiece[] {
  const starts = files
    .flatMap((file) => {
      const m = PIECE.exec(file);
      return m ? [{ file, start: stamp(m) }] : [];
    })
    .sort((a, b) => a.start - b.start);
  const gaps = starts
    .slice(1)
    .map((p, i) => (p.start - starts[i]!.start) / 1000)
    .filter((g) => g > 0)
    .sort((a, b) => a - b);
  const usual = (gaps.length ? gaps[Math.floor((gaps.length - 1) / 2)]! : PIECE_SECONDS) * 1000;
  return starts.map((p, i) => {
    const next = starts[i + 1]?.start;
    const end =
      next !== undefined && next - p.start <= usual * 1.5
        ? next
        : Math.min(p.start + usual, next ?? (now - p.start < usual * 1.5 ? now : p.start + usual));
    return { ...p, end: Math.max(end, p.start) };
  });
}

export function eventsOf(files: string[]): CameraEvent[] {
  return files
    .flatMap((file) => {
      const m = EVENT.exec(file);
      return m ? [{ file, at: stamp(m), label: m[7]! }] : [];
    })
    .sort((a, b) => a.at - b.at);
}

export { PIECE };
