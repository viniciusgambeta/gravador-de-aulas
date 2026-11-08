// Finds hesitations ("ééé", "ããã", "hum"): a voiced sound held steady for a
// while, which normal speech rarely does. Works on the editor's audio analysis
// (one loudness value and one 12-number timbre fingerprint every 20 ms).
//
// 1. Held sounds: places where the timbre barely moves for ~0.2 s; each one is
//    then grown outward for as long as the sound stays the same, so a mark
//    covers the whole "ééé", not just its steadiest middle.
// 2. With an example (a span the user selected), the held sounds are ranked by
//    how close their timbre is to it, and only the close ones are kept.

const BIN = 0.02;
const D = 12;
const W = 5; // half window of the steadiness measure: 11 steps, 220 ms

function percentile(values, p) {
  if (!values.length) return 0;
  const s = Float64Array.from(values).sort();
  return s[Math.min(s.length - 1, Math.floor(s.length * p))];
}

function dist(z, i, c) {
  let s = 0;
  for (let k = 0; k < D; k++) s += (z[i * D + k] - c[k]) ** 2;
  return Math.sqrt(s);
}

function dist2(z, i, j) {
  let s = 0;
  for (let k = 0; k < D; k++) s += (z[i * D + k] - z[j * D + k]) ** 2;
  return Math.sqrt(s);
}

function centroid(a, i0, i1) {
  const m = new Float64Array(D);
  let c = 0;
  for (let i = i0; i < i1; i++) {
    if (!a.loud[i]) continue;
    c++;
    for (let k = 0; k < D; k++) m[k] += a.z[i * D + k];
  }
  for (let k = 0; k < D; k++) m[k] /= Math.max(1, c);
  return m;
}

export function analyzeTimbre(rms, timbre) {
  const n = Math.min(rms.length, Math.floor(timbre.length / D));
  const db = new Float32Array(n);
  for (let i = 0; i < n; i++) db[i] = 20 * Math.log10(Math.max(rms[i], 1e-7));
  const noise = percentile(db, 0.1);
  const speech = percentile(db, 0.9);
  const loudThr = Math.max(noise + 10, speech - 20);
  const loud = new Uint8Array(n);
  for (let i = 0; i < n; i++) loud[i] = db[i] > loudThr ? 1 : 0;
  // Normalize each timbre number over the speech, so all 12 weigh the same
  // whatever the voice or the microphone.
  const mean = new Float64Array(D);
  const sd = new Float64Array(D);
  let count = 0;
  for (let i = 0; i < n; i++) {
    if (!loud[i]) continue;
    count++;
    for (let k = 0; k < D; k++) mean[k] += timbre[i * D + k];
  }
  for (let k = 0; k < D; k++) mean[k] /= Math.max(1, count);
  for (let i = 0; i < n; i++) {
    if (!loud[i]) continue;
    for (let k = 0; k < D; k++) sd[k] += (timbre[i * D + k] - mean[k]) ** 2;
  }
  for (let k = 0; k < D; k++) sd[k] = Math.sqrt(sd[k] / Math.max(1, count)) || 1;
  const z = new Float32Array(n * D);
  for (let i = 0; i < n; i++) for (let k = 0; k < D; k++) z[i * D + k] = (timbre[i * D + k] - mean[k]) / sd[k];
  // Steadiness: how far the timbre wanders over the 220 ms around each step
  // (low = one sound held; speech moves from sound to sound all the time).
  const spread = new Float32Array(n).fill(99);
  const m = new Float64Array(D);
  for (let i = W; i < n - W; i++) {
    let c = 0;
    for (let j = i - W; j <= i + W; j++) c += loud[j];
    if (c < 2 * W || !loud[i]) continue;
    m.fill(0);
    for (let j = i - W; j <= i + W; j++) if (loud[j]) for (let k = 0; k < D; k++) m[k] += z[j * D + k];
    for (let k = 0; k < D; k++) m[k] /= c;
    let s = 0;
    for (let j = i - W; j <= i + W; j++) if (loud[j]) for (let k = 0; k < D; k++) s += (z[j * D + k] - m[k]) ** 2;
    spread[i] = Math.sqrt(s / c);
  }
  const valid = [];
  for (let i = 0; i < n; i++) if (spread[i] < 99) valid.push(spread[i]);
  return { n, z, db, loud, spread, typical: percentile(valid, 0.5) || 2 };
}

// Returns [[start, end], ...] in seconds of the source, covering the voiced sound.
// sensitivity 0..1: higher finds more (and more false alarms).
export function findHesitations(a, { example = null, sensitivity = 0.5 } = {}) {
  const s = Math.min(1, Math.max(0, sensitivity));
  // With an example the timbre does the sorting, so held sounds are looked
  // for generously; without one, only clearly held ones count.
  const loose = example ? Math.max(s, 0.7) : s;
  const steadyThr = a.typical * (0.3 + 0.18 * loose);
  const minLen = example
    ? Math.min(0.3, Math.max(0.18, (example[1] - example[0]) * 0.4))
    : 0.42 - 0.18 * s;
  const runs = [];
  let start = -1;
  let gap = 0;
  for (let i = 0; i <= a.n; i++) {
    const steady = i < a.n && a.spread[i] < steadyThr;
    if (steady) {
      if (start < 0) start = i;
      gap = 0;
      continue;
    }
    if (start < 0) continue;
    if (i < a.n && a.loud[i] && gap < 2) { gap++; continue; } // a blip does not end it
    runs.push(grow(a, start, i - gap));
    start = -1;
    gap = 0;
  }
  // Overlapping ones become one.
  const merged = [];
  for (const r of runs.sort((x, y) => x[0] - y[0])) {
    const last = merged[merged.length - 1];
    if (last && r[0] <= last[1] + 1) last[1] = Math.max(last[1], r[1]);
    else merged.push([...r]);
  }
  // [start, end] with the fades, and [held start, held end] without them.
  const spans = merged.map(([i0, i1]) => [fade(a, i0, -1), fade(a, i1 - 1, 1) + 1, i0, i1]);
  let keep = spans.filter((r) => (r[3] - r[2]) * BIN >= minLen);
  if (example) {
    const e0 = Math.max(0, Math.floor(example[0] / BIN));
    const e1 = Math.min(a.n, Math.ceil(example[1] / BIN));
    // A loose selection may take in a bit of the words around the "ééé": the
    // held sound inside it is the example, when there is one.
    const inside = spans.filter(([i0, i1]) => i0 < e1 && i1 > e0).map((r) => [r[2], r[3]]);
    let tpl = [];
    for (let i = e0; i < e1; i++) if (a.loud[i] && inside.some(([i0, i1]) => i >= i0 && i < i1)) tpl.push(i);
    if (tpl.length < 5) {
      tpl = [];
      for (let i = e0; i < e1; i++) if (a.loud[i]) tpl.push(i);
    }
    if (!tpl.length) return [];
    // Same filler: about 1.5-3; another vowel or a word: 4 and up.
    const limit = 2.5 + 0.8 * s + 1.3 * s * s;
    keep = keep.filter(([i0, i1]) => i1 <= e0 || i0 >= e1) // the example itself is added by the editor
      .filter((r) => likeness(a, r[2], r[3], tpl) < limit);
  }
  return keep.map(([i0, i1]) => [i0 * BIN, i1 * BIN]);
}

// A steady core [c0, c1) (centers of steady windows) grown to the whole sound.
function grow(a, c0, c1) {
  const h = W >> 1;
  let i0 = Math.max(0, c0 - h);
  let i1 = Math.min(a.n, c1 + h + 1);
  const center = centroid(a, i0, i1);
  let r = 0;
  let c = 0;
  for (let i = i0; i < i1; i++) if (a.loud[i]) { r += dist(a.z, i, center); c++; }
  r = c ? r / c : 1;
  const reach = Math.max(1.6, 2.2 * r);
  const same = (i) => i >= 0 && i < a.n && a.loud[i] && dist(a.z, i, center) < reach;
  while (same(i0 - 1) || same(i0 - 2)) i0 -= same(i0 - 1) ? 1 : 2;
  while (same(i1) || same(i1 + 1)) i1 += same(i1) ? 1 : 2;
  return [i0, i1];
}

// The sound fades in and out as it changes into the next one: the edge goes
// on to where the loudness bottoms out (silence or the dip before the next
// word), at most 0.3 s further.
function fade(a, i, dir) {
  let low = a.db[i];
  let at = i;
  for (let j = i + dir, k = 0; j >= 0 && j < a.n && k < 15; j += dir, k++) {
    if (!a.loud[j]) return j - dir;
    if (a.db[j] <= low) { low = a.db[j]; at = j; }
    else if (a.db[j] > low + 2) break;
  }
  return at;
}

// How unlike the example a sound is: the average distance, both ways, from
// each step to the closest step of the other (0 = the same sound).
function likeness(a, i0, i1, tpl) {
  const cand = [];
  for (let i = i0; i < i1; i++) if (a.loud[i]) cand.push(i);
  if (!cand.length) return 99;
  const near = (from, to) => {
    let s = 0;
    for (const i of from) {
      let best = Infinity;
      for (const j of to) best = Math.min(best, dist2(a.z, i, j));
      s += best;
    }
    return s / from.length;
  };
  return (near(cand, tpl) + near(tpl, cand)) / 2;
}
