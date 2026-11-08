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
  return { n, z, db, loud, spread, typical: percentile(valid, 0.5) || 2, speech };
}

// What each held sound is measured by (see features()).
export const FEATURES = [
  'held', 'whole', 'steady', 'level', 'fall', 'onset', 'before', 'after', 'c1', 'c2', 'c3',
];

function line(xs, ys) {
  const n = xs.length;
  if (n < 2) return 0;
  let mx = 0;
  let my = 0;
  for (let i = 0; i < n; i++) { mx += xs[i]; my += ys[i]; }
  mx /= n;
  my /= n;
  let num = 0;
  let den = 0;
  for (let i = 0; i < n; i++) { num += (xs[i] - mx) * (ys[i] - my); den += (xs[i] - mx) ** 2; }
  return den ? num / den : 0;
}

// Numbers that tell an "ééé" from a stretched word ("queee", "deee"): how
// long and how steady it is, whether the voice fades, whether it starts from
// nothing or from a consonant, the pauses around it (the strongest sign: a
// hesitation usually comes after a pause) and roughly which vowel it is.
// (The pitch was tried too: it did not help, a stretched word is as flat.)
export function features(a, [f0, f1, h0, h1]) {
  const held = [];
  for (let i = h0; i < h1; i++) if (a.loud[i]) held.push(i);
  const t = held.map((i) => i * BIN);
  let steady = 0;
  let sc = 0;
  for (const i of held) if (a.spread[i] < 99) { steady += a.spread[i]; sc++; }
  steady = sc ? steady / sc / a.typical : 1;
  const level = held.length ? held.reduce((x, i) => x + a.db[i], 0) / held.length - a.speech : -20;
  const fall = -line(t, held.map((i) => a.db[i]));
  // the start: how far the first steps are from the held sound (a consonant
  // before the vowel, as in "deee", is far)
  const c = centroid(a, h0, h1);
  let onset = 0;
  let oc = 0;
  for (let i = f0; i < Math.min(h0, f0 + 4); i++) if (a.loud[i]) { onset += dist(a.z, i, c); oc++; }
  onset = oc ? onset / oc : 0;
  let before = 0;
  for (let i = f0 - 1; i >= 0 && before < 50 && !a.loud[i]; i--) before++;
  let after = 0;
  for (let i = f1; i < a.n && after < 50 && !a.loud[i]; i++) after++;
  return [
    Math.log((h1 - h0) * BIN), Math.log((f1 - f0) * BIN), steady, level, Math.max(-60, Math.min(60, fall)), onset,
    before * BIN, after * BIN, c[0], c[1], c[2],
  ];
}

// Held sounds as [start, end, held start, held end] in 20 ms steps: the
// held part is where the timbre stays put; start/end add the fades around it.
// loose 0..1+: higher accepts sounds that wander a bit more.
export function heldSounds(a, loose = 0.5) {
  const steadyThr = a.typical * (0.3 + 0.18 * loose);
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
  return merged.map(([i0, i1]) => [fade(a, i0, -1), fade(a, i1 - 1, 1) + 1, i0, i1]);
}

// The classifier: a logistic regression over features(), trained on held
// sounds from real lessons labelled by a speech recognizer ("ééé" vs words).
// Each user's answers (X = not a hesitation, Del = it is) refine it.
export const BASE = {
  // trained on 300 held sounds from 6 lessons (Whisper-labelled); checked
  // lesson by lesson on unseen ones: 82% of the marks right at the default
  mean: [-0.9589, -0.7254, 0.5409, -2.2405, 10.6909, 2.4745, 0.1502, 0.0825, 0.1586, -0.5177, 0.0627],
  sd: [0.6158, 0.5552, 0.1223, 3.747, 18.0767, 1.705, 0.2031, 0.1584, 0.5176, 0.7085, 0.9667],
  w: [0.4778, -1.2923, -0.6719, 0.0834, -0.1717, -0.1351, 1.0486, -0.246, 0.2828, -0.6567, -0.0809],
  b: -0.7314,
};

export function probability(model, f) {
  let x = model.b;
  for (let k = 0; k < f.length; k++) x += model.w[k] * ((f[k] - model.mean[k]) / model.sd[k]);
  return 1 / (1 + Math.exp(-x));
}

function solve(H, g) {
  const n = g.length;
  const M = H.map((row, i) => [...row, g[i]]);
  for (let c = 0; c < n; c++) {
    let piv = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[piv][c])) piv = r;
    [M[c], M[piv]] = [M[piv], M[c]];
    if (Math.abs(M[c][c]) < 1e-12) continue;
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const k = M[r][c] / M[c][c];
      for (let j = c; j <= n; j++) M[r][j] -= k * M[c][j];
    }
  }
  return M.map((row, i) => (Math.abs(row[i]) < 1e-12 ? 0 : row[n] / row[i]));
}

// The base model nudged by the user's answers ([{ f, y, w }], y 1 = it was
// a hesitation): the more answers, the more they count.
export function learn(examples, base = BASE, strength = 4) {
  const list = (examples || []).filter((e) => e && Array.isArray(e.f) && e.f.length === base.w.length);
  if (!list.length) return base;
  const d = base.w.length + 1;
  const z = list.map((e) => [...e.f.map((v, k) => (v - base.mean[k]) / base.sd[k]), 1]);
  const prior = [...base.w, base.b];
  let w = [...prior];
  for (let it = 0; it < 15; it++) {
    const g = new Array(d).fill(0);
    const H = Array.from({ length: d }, () => new Array(d).fill(0));
    list.forEach((e, n) => {
      const x = z[n];
      let t = 0;
      for (let k = 0; k < d; k++) t += w[k] * x[k];
      const p = 1 / (1 + Math.exp(-t));
      const wt = e.w ?? 1;
      for (let k = 0; k < d; k++) {
        g[k] += wt * (p - e.y) * x[k];
        for (let l = 0; l < d; l++) H[k][l] += wt * p * (1 - p) * x[k] * x[l];
      }
    });
    for (let k = 0; k < d; k++) {
      g[k] += strength * (w[k] - prior[k]);
      H[k][k] += strength;
    }
    const step = solve(H, g);
    w = w.map((v, k) => v - step[k]);
  }
  return { ...base, w: w.slice(0, d - 1), b: w[d - 1] };
}

// Candidates: every held sound of at least 0.2 s (the classifier and the
// example do the choosing).
function candidates(a) {
  return heldSounds(a, 1.3).filter((r) => (r[3] - r[2]) * BIN >= 0.2);
}

// What the example (a selection, in seconds) is made of: the held sound
// inside it when there is one (a loose selection takes in bits of the words
// around), else all of it.
function exampleSpan(a, spans, example) {
  const e0 = Math.max(0, Math.floor(example[0] / BIN));
  const e1 = Math.min(a.n, Math.ceil(example[1] / BIN));
  const inside = spans.filter(([i0, i1]) => i0 < e1 && i1 > e0)
    .sort((x, y) => Math.min(y[3], e1) - Math.max(y[2], e0) - (Math.min(x[3], e1) - Math.max(x[2], e0)))[0];
  return { e0, e1, held: inside ? [Math.max(inside[2], e0), Math.min(inside[3], e1)] : null };
}

export function exampleFeatures(a, example) {
  const { e0, e1, held } = exampleSpan(a, candidates(a), example);
  return held && held[1] - held[0] >= 5 ? features(a, [e0, e1, held[0], held[1]]) : features(a, [e0, e1, e0, e1]);
}

// Returns [[start, end, chance, features], ...] (seconds of the source; the
// chance, 0..1, that it is a hesitation). sensitivity 0..1: higher finds more.
export function findHesitations(a, { example = null, sensitivity = 0.5, model = BASE } = {}) {
  const s = Math.min(1, Math.max(0, sensitivity));
  const spans = candidates(a);
  const scored = spans.map((r) => {
    const f = features(a, r);
    return { r, f, p: probability(model, f) };
  });
  let keep;
  if (!example) {
    keep = scored.filter((x) => x.p >= 0.8 - 0.6 * s);
  } else {
    const { e0, e1, held } = exampleSpan(a, spans, example);
    const tpl = [];
    for (let i = held && held[1] - held[0] >= 5 ? held[0] : e0; i < (held && held[1] - held[0] >= 5 ? held[1] : e1); i++) if (a.loud[i]) tpl.push(i);
    if (!tpl.length) return [];
    // The example pulls sounds like it up and the unlike ones down (the same
    // filler is about 1.5-3 away; another vowel or a word, 4 and up), on top
    // of what the classifier thinks of each one.
    keep = scored.filter((x) => x.r[1] <= e0 || x.r[0] >= e1) // the example itself is added by the editor
      .filter((x) => {
        const odds = Math.log(x.p / (1 - x.p)) + 0.5 * (3 - likeness(a, x.r[2], x.r[3], tpl));
        return 1 / (1 + Math.exp(-odds)) >= 0.8 - 0.6 * s;
      });
  }
  return keep.map((x) => [x.r[0] * BIN, x.r[1] * BIN, x.p, x.f]);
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
