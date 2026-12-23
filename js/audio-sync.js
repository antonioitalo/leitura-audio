// Leitura Imersiva: consultas puras de sincronizacao texto-audio (sem DOM).

export function isSyncUsable(syncData) {
  if (!syncData || !Array.isArray(syncData.segments)) return false;
  if (syncData.segments.length < 4) return false;
  const stats = syncData.stats || {};
  const conf = Number(stats.confidence ?? 0);
  if (conf < 0.30) return false;
  const anchored = Object.keys(syncData.blockStart || {});
  if (anchored.length >= 4) return true;
  const distinct = new Set(
    syncData.segments
      .filter(s => s && s.kind === 'text' && Number.isFinite(Number(s.blockIndex)))
      .map(s => Number(s.blockIndex))
  );
  return distinct.size >= 4;
}

export function findActiveSyncSegment(syncData, timeSec) {
  if (!syncData || !Array.isArray(syncData.segments) || !syncData.segments.length) return null;
  const t = Number(timeSec);
  if (!Number.isFinite(t) || t < 0) return null;
  const segs = syncData.segments;

  let lo = 0;
  let hi = segs.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const seg = segs[mid];
    const start = Number(seg.start);
    const end = Number(seg.end);
    if (t < start) {
      hi = mid - 1;
    } else if (t > end) {
      lo = mid + 1;
    } else {
      return {
        blockIndex: Number(seg.blockIndex),
        kind: seg.kind === 'commentary' ? 'commentary' : 'text',
        start,
        end,
        score: Number(seg.score ?? 0),
      };
    }
  }

  // Se caiu em pequena pausa entre dois segmentos (<= 3.5s), mantem o anterior
  if (hi >= 0) {
    const prev = segs[hi];
    const prevEnd = Number(prev.end);
    if (t - prevEnd <= 3.5) {
      return {
        blockIndex: Number(prev.blockIndex),
        kind: prev.kind === 'commentary' ? 'commentary' : 'text',
        start: Number(prev.start),
        end: prevEnd,
        score: Number(prev.score ?? 0),
      };
    }
  }
  return null;
}

export function findBlockTimestamp(syncData, blockIndex, { maxDistance = 2 } = {}) {
  if (!syncData || !Number.isFinite(Number(blockIndex))) return null;
  const target = Number(blockIndex);
  const map = syncData.blockStart || {};
  const exactVal = map[String(target)];
  if (Number.isFinite(Number(exactVal))) {
    return { time: Number(exactVal), blockIndex: target, exact: true };
  }

  let best = null;
  for (const [k, v] of Object.entries(map)) {
    const bi = Number(k);
    const ts = Number(v);
    if (!Number.isFinite(bi) || !Number.isFinite(ts)) continue;
    const dist = Math.abs(bi - target);
    if (dist <= maxDistance) {
      if (!best || dist < best.dist || (dist === best.dist && bi < best.blockIndex)) {
        best = { dist, time: ts, blockIndex: bi, exact: false };
      }
    }
  }
  if (!best) return null;
  return { time: best.time, blockIndex: best.blockIndex, exact: false };
}
