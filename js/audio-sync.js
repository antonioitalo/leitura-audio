// Leitura Imersiva: consultas puras de sincronizacao texto-audio (sem DOM).

export function isSyncUsable(syncData) {
  if (!syncData || !Array.isArray(syncData.segments)) return false;
  const stats = syncData.stats || {};
  const conf = Number(stats.confidence ?? 0);
  if (conf < 0.30) return false;
  const anchored = Object.keys(syncData.blockStart || {});
  const distinct = new Set(
    syncData.segments
      .filter(s => s && s.kind === 'text' && Number.isFinite(Number(s.blockIndex)))
      .map(s => Number(s.blockIndex))
  );
  if (hasWordSync(syncData) && (anchored.length >= 1 || distinct.size >= 1)) return true;
  const totalBlocks = Number(stats.totalBlocks || 0);
  const minRequired = totalBlocks > 0 ? Math.min(4, totalBlocks) : 4;
  if (syncData.segments.length < minRequired) return false;
  if (anchored.length >= minRequired) return true;
  return distinct.size >= minRequired;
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

export function hasWordSync(syncData) {
  return Boolean(syncData && Array.isArray(syncData.words) && syncData.words.length > 0);
}

function _findActiveTuple(tuples, timeSec, holdGapSec = 0.35) {
  if (!Array.isArray(tuples) || !tuples.length) return null;
  const t = Number(timeSec);
  if (!Number.isFinite(t) || t < 0) return null;

  let lo = 0;
  let hi = tuples.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const item = tuples[mid];
    const start = Number(item[3]);
    const end = Number(item[4]);
    if (t < start) {
      hi = mid - 1;
    } else if (t > end) {
      lo = mid + 1;
    } else {
      return {
        index: mid,
        blockIndex: Number(item[0]),
        startOffset: Number(item[1]),
        endOffset: Number(item[2]),
        start,
        end,
      };
    }
  }

  if (hi >= 0) {
    const prev = tuples[hi];
    const prevEnd = Number(prev[4]);
    if (t - prevEnd <= holdGapSec) {
      return {
        index: hi,
        blockIndex: Number(prev[0]),
        startOffset: Number(prev[1]),
        endOffset: Number(prev[2]),
        start: Number(prev[3]),
        end: prevEnd,
      };
    }
  }
  return null;
}

export function findActiveSyncSentence(syncData, timeSec, holdGapSec = 1.2) {
  return _findActiveTuple(syncData?.sentences, timeSec, holdGapSec);
}

export function findActiveSyncWord(syncData, timeSec, holdGapSec = 0.35) {
  return _findActiveTuple(syncData?.words, timeSec, holdGapSec);
}

export function findOffsetTimestamp(syncData, blockIndex, charOffset, { maxDistance = 2 } = {}) {
  if (hasWordSync(syncData) && charOffset != null && Number.isFinite(Number(charOffset))) {
    const bi = Number(blockIndex);
    const off = Number(charOffset);
    let best = null;
    let bestDist = Infinity;
    for (const w of syncData.words) {
      if (Number(w[0]) !== bi) continue;
      const ws = Number(w[1]);
      const we = Number(w[2]);
      if (off >= ws && off <= we) {
        return { time: Number(w[3]), blockIndex: bi, exact: true, wordLevel: true };
      }
      const dist = off < ws ? ws - off : off - we;
      if (dist < bestDist) {
        bestDist = dist;
        best = w;
      }
    }
    if (best) {
      return { time: Number(best[3]), blockIndex: bi, exact: true, wordLevel: true };
    }
  }
  return findBlockTimestamp(syncData, blockIndex, { maxDistance });
}

