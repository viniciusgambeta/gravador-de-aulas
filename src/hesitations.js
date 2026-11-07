// Finds hesitations ("ééé", "ããã", "hum"): a voiced sound held steady for a
// while, which normal speech rarely does. Works on the editor's audio analysis
// (one loudness value and one 12-number timbre fingerprint every 20 ms).
// With an example (a span the user marked), only sounds like it are kept.

const BIN = 0.02;
const D = 12;

function percentile(values, p) {
  if (!values.length) return 0;
  const s = Float64Array.from(values).sort();
  return s[Math.min(s.length - 1, Math.floor(s.length * p))];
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
  // Normalize each timbre number over the speech, so all 12 weigh the same.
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
  // How much the sound changes from one step to the next (0 = held steady).
  const change = new Float32Array(n).fill(99);
  for (let i = 1; i < n - 1; i++) {
    if (!loud[i] || !loud[i - 1] || !loud[i + 1]) continue;
    let a = 0;
    let b = 0;
    for (let k = 0; k < D; k++) {
      a += (z[i * D + k] - z[(i - 1) * D + k]) ** 2;
      b += (z[(i + 1) * D + k] - z[i * D + k]) ** 2;
    }
    change[i] = (Math.sqrt(a) + Math.sqrt(b)) / 2;
  }
  const changes = [];
  for (let i = 0; i < n; i++) if (change[i] < 99) changes.push(change[i]);
  return { n, z, loud, change, steadyThr: percentile(changes, 0.2) };
}

function mean(a, i0, i1, z) {
  const m = new Float64Array(D);
  let c = 0;
  for (let i = i0; i < i1; i++) {
    if (!a.loud[i]) continue;
    c++;
    for (let k = 0; k < D; k++) m[k] += z[i * D + k];
  }
  for (let k = 0; k < D; k++) m[k] /= Math.max(1, c);
  return m;
}

const dist = (x, y) => Math.sqrt(x.reduce((s, v, k) => s + (v - y[k]) ** 2, 0));

// Returns [[start, end], ...] in seconds of the source.
// sensitivity 0..1: higher finds more (and more false alarms).
export function findHesitations(a, { example = null, sensitivity = 0.5 } = {}) {
  const thr = a.steadyThr * (0.8 + 0.6 * sensitivity);
  const minLen = example ? Math.max(0.16, Math.min(0.4, (example[1] - example[0]) * 0.4)) : 0.45 - 0.2 * sensitivity;
  const runs = [];
  let start = -1;
  let gap = 0;
  for (let i = 0; i <= a.n; i++) {
    const steady = i < a.n && a.loud[i] && a.change[i] < thr;
    if (steady) {
      if (start < 0) start = i;
      gap = 0;
    } else if (start >= 0) {
      if (i < a.n && a.loud[i] && gap < 1) { gap++; continue; } // one blip does not end it
      const end = i - gap;
      if ((end - start) * BIN >= minLen) runs.push([start, end]);
      start = -1;
      gap = 0;
    }
  }
  let keep = runs;
  if (example) {
    const e0 = Math.floor(example[0] / BIN);
    const e1 = Math.ceil(example[1] / BIN);
    const tpl = mean(a, e0, e1, a.z);
    let spread = 0;
    let c = 0;
    for (let i = e0; i < e1; i++) {
      if (!a.loud[i]) continue;
      spread += dist(Array.from(a.z.subarray(i * D, i * D + D)), tpl);
      c++;
    }
    spread = c ? spread / c : 2;
    const limit = Math.max(1.2, spread) * (0.7 + 0.8 * sensitivity);
    keep = runs.filter(([s, e]) => dist(Array.from(mean(a, s, e, a.z)), tpl) < limit);
  }
  // A little air around each one, so the cut does not clip the next word.
  return keep.map(([s, e]) => [Math.max(0, s * BIN - 0.03), (e + 1) * BIN + 0.04]);
}
