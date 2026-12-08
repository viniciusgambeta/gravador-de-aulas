// Cut editor. Removed spans really disappear: the timeline shows the final
// video (kept pieces back to back, plus "a few moments later" transitions).
// Each seam is a marker you can click to restore what was cut there or to add
// a transition. Playback uses two <video> elements in turns so seams play
// without a stall, and the audio can be delayed to fix lip sync.

import { icon } from './icons.js';
import { analyzeTimbre, findHesitations, exampleFeatures, learn } from './hesitations.js';

// The user's answers about hesitations (X = not one, Del = one), kept on this
// computer so the finder adapts to the voice of whoever records here.
const ANSWERS_KEY = 'vicios-respostas';
const MAX_ANSWERS = 400;
function loadAnswers() {
  try {
    const saved = JSON.parse(localStorage.getItem(ANSWERS_KEY) || 'null');
    return saved && saved.v === 1 && Array.isArray(saved.items) ? saved.items : [];
  } catch {
    return [];
  }
}

const $ = (s, root = document) => root.querySelector(s);
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const RULER = 24;
const STRIP = 30; // filmstrip under the ruler (once thumbnails exist)
const LANE = 14; // effect lanes (zoom, blur), under the filmstrip (when there are any)
const BLUE = '#3ec7ff';
const GREEN = '#3ee08f';
const ZOOM_MIN = 1.1;
const ZOOM_MAX = 4;
const smooth = (p) => p * p * (3 - 2 * p);
const ZOOM_KEY_T = 0.3; // each change made with the dial while recording eases in over this long (s)
// The changes made to a zoom with the dial while recording, in order: { t, cx, cy, z }.
const zoomKeys = (z) => (Array.isArray(z.keys) ? z.keys : [])
  .filter((k) => k && [k.t, k.cx, k.cy, k.z].every(Number.isFinite))
  .map((k) => ({ t: k.t, cx: k.cx, cy: k.cy, z: clamp(k.z, 1.1, 4) }))
  .sort((p, q) => p.t - q.t);
const MAX_PPS = 400;
const BIN = 0.02; // waveform resolution (s)
const SPEEDS = [1, 1.5, 2, 3, 4];

function fmt(t) {
  const s = Math.max(0, Math.floor(t + 1e-6));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const p = (n) => String(n).padStart(2, '0');
  return h ? `${h}:${p(m)}:${p(s % 60)}` : `${p(m)}:${p(s % 60)}`;
}

function fmtLen(t) {
  if (t < 60) return `${t.toFixed(1).replace('.', ',')} s`;
  return fmt(t);
}

export class Cutter {
  constructor(opts) {
    Object.assign(this, opts); // api, toast, confirm, getIntro, getTransition, getFps, getAudioDelay, onExport, onClose, onSetupIntro, onSetupTransition
    this.el = $('#cutter');
    this.players = [$('#cut-video'), $('#cut-video-b')];
    this.clip = $('#cut-video-t');
    // Sound comes from one <audio> element that trails the picture by the
    // lip-sync delay; the video players stay muted. (Routing several players
    // through Web Audio made Chromium drop most frames and stall.)
    this.audio = $('#cut-audio');
    for (const v of this.players) v.muted = true;
    this.scroller = $('#cut-scroller');
    this.inner = $('#cut-inner');
    this.canvas = $('#cut-canvas');
    this.ctx = this.canvas.getContext('2d');
    this.bubble = $('#cut-bubble');
    this.hoverBox = $('#cut-hover');
    this.thumbCanvas = $('#cut-hover canvas');
    this.pop = $('#cut-pause-pop');
    this.syncPop = $('#cut-sync-pop');
    this.fillerPop = $('#cut-filler-pop');
    this.keysPop = $('#cut-keys-pop');
    this.blurLayer = $('#cut-blurs');
    this.blurFlag = $('#cut-blur-flag');
    this.blurs = [];
    this.zoomLayer = $('#cut-zooms');
    this.zoomCanvas = $('#cut-zoom-canvas');
    this.zoomFlag = $('#cut-zoom-flag');
    this.zoomVideo = $('#cut-zoomsrc'); // the screen recording, for zooms
    this.zoomVideo.muted = true;
    this.zooms = [];
    this.scenes = null;
    this.sheetImgs = [];
    this.p = null;
    this.pps = 10;
    this.fitMode = true;
    this.speedIdx = 0;
    this.playing = false;
    this.seq = [];
    this.seams = [];
    this.outDur = 0;
    this.bind();
  }

  get isOpen() {
    return !this.el.hidden;
  }

  get active() {
    return this.players[this.cur];
  }

  // ---------------------------------------------------------------- open / close

  async open(project) {
    this.p = project;
    this.history = [];
    this.future = [];
    this.sel = null;
    this.focus = -1;
    this.candidates = null;
    this.hover = null;
    this.drag = null;
    this.dragPoint = null;
    this.skip = null;
    this.t = 0;
    this.cur = 0;
    this.item = 0;
    this.playing = false;
    this.fps = this.getFps() || 30;
    this.duration = project.duration || 0;
    this.wave = null;
    this.db = null;
    this.sdb = null;
    this.waveState = 'loading';
    const { intro, enabled } = this.getIntro(project);
    this.introApplied = !!project.introApplied;
    this.intro = this.introApplied ? null : intro;
    this.useIntro = !!this.intro && enabled;
    this.trans = this.getTransition(project);
    this.audioDelay = Number.isFinite(project.audioDelay) ? project.audioDelay : this.getAudioDelay();
    this.markers = [...(project.markers || [])].sort((a, b) => a - b);
    // transitions marked while recording, put in once the sound is read
    this.transMarks = (project.transMarks || []).length ? [...project.transMarks] : null;
    this.blurs = (project.blurs || []).map((b) => ({ ...b }));
    this.blurSel = null;
    this.blurDrag = null;
    this.endBlurDraw();
    // the picture's size, and which layout was on when (to zoom only the screen)
    this.W = project.width || 1920;
    this.H = project.height || 1080;
    this.scenes = Array.isArray(project.scenes) && project.scenes.length ? [...project.scenes].sort((x, y) => x.t - y.t) : null;
    this.zooms = (project.zooms || []).map((z, i) => ({
      id: z.id || `z${i}${Date.now().toString(36)}`, a: z.a, b: z.b, cx: z.cx, cy: z.cy, z: z.z || 1.5, keys: zoomKeys(z),
    }));
    this.zoomSel = null;
    this.zoomDrag = null;
    this.endZoomDraw();
    this.clearZoomCanvas();
    this.zoomSource = project.zoomSource || null;
    this.zoomVideo.pause();
    if (this.zoomSource) this.api.media.url(this.zoomSource).then((u) => { if (this.p === project) this.zoomVideo.src = u; }).catch(() => {});
    else this.zoomVideo.removeAttribute('src');
    this.fillers = null;
    this.timbre = null;
    this.levelsCache = null;
    this.thumbs = null;
    this.sheetImgs = [];
    this.fitMode = true;
    this.speedIdx = 0;

    const tracks = (project.tracks || []).length;
    const notes = [];
    if (tracks) notes.push(`+ ${tracks === 2 ? 'câmera e tela separadas' : 'arquivo separado'} com os mesmos cortes`);
    if (project.editingFinal) notes.push('editando o vídeo final (os originais já foram descartados)');
    $('#cut-title-input').value = project.title || project.path.split(/[\\/]/).pop().replace(/\.[^.]+$/, '');
    $('#cut-file').textContent = notes.join(' · ');
    $('#cut-file').title = project.path;
    $('.cut-player').style.aspectRatio = `${project.width || 16} / ${project.height || 9}`;
    $('#cut-discard').hidden = !project.original;
    $('#cut-speed').textContent = '1×';
    this.closePops();
    this.el.hidden = false;
    document.body.classList.add('editing');

    // The players use a light video: the one recorded with the lesson, or one
    // made earlier (cached). Sound always comes from the original.
    this.videoUrl = project.preview
      ? await this.api.media.url(project.preview)
      : await this.api.media.cachedProxy(project.path).catch(() => null);
    if (this.p !== project) return;
    for (const v of this.players) v.src = this.videoUrl || project.url;
    this.audio.src = project.url;
    if (this.trans) this.clip.src = this.trans.url;
    else this.clip.removeAttribute('src');
    for (const v of [...this.players, this.clip, this.audio]) v.playbackRate = 1;
    const A = this.players[0];
    await new Promise((res) => {
      if (A.readyState >= 1) res();
      else A.addEventListener('loadedmetadata', res, { once: true });
      A.addEventListener('error', res, { once: true });
    });
    if (!this.duration && Number.isFinite(A.duration)) this.duration = A.duration;
    this.removed = this.normalize(project.removed || []);
    this.inserts = [...(project.inserts || [])];
    this.applyDelay();
    this.buildSeq();
    this.resize();
    this.show(0);
    this.seek(0);
    this.renderAll();
    const waveDone = this.loadWaveform();
    this.pendingPreview = null;
    if (this.videoUrl) {
      this.loadThumbs(project.preview || this.videoUrl);
      return;
    }
    const useWhenReady = (url) => {
      if (this.p !== project || !url) return;
      this.pendingPreview = url;
      if (!this.playing) this.usePreview();
    };
    // the audio analysis first: it is what pause and hesitation finding need
    waveDone.then(() => this.api.media.previewVideo(project.path)).then(useWhenReady)
      .then(() => this.api.media.proxyVideo(project.path))
      .then((url) => { useWhenReady(url); if (url) this.loadThumbs(url); })
      .catch(() => {});
  }

  loadThumbs(file) {
    const project = this.p;
    this.api.media.thumbs(file, this.duration).then((t) => {
      if (this.p !== project) return;
      this.thumbs = t;
      this.sheetImgs = [];
      this.requestDraw();
    }).catch(() => {});
  }

  usePreview() {
    const url = this.pendingPreview;
    if (!url) return;
    this.pendingPreview = null;
    this.videoUrl = url;
    for (const v of this.players) v.src = url;
    this.players[0].addEventListener('loadedmetadata', () => this.seek(this.t), { once: true });
  }

  close() {
    this.endBlurDraw();
    this.endZoomDraw();
    this.clearZoomCanvas();
    this.zoomVideo.pause();
    this.zoomVideo.removeAttribute('src');
    this.zoomVideo.load();
    this.pause();
    for (const v of [...this.players, this.clip, this.audio]) {
      v.removeAttribute('src');
      v.load();
    }
    this.closePops();
    this.el.hidden = true;
    document.body.classList.remove('editing');
    this.p = null;
  }

  // Windows keeps files open by a <video> locked: let go of them while the
  // export replaces the final file or moves the originals to the Recycle Bin.
  releaseMedia() {
    this.pause();
    for (const v of [...this.players, this.clip, this.audio, this.zoomVideo]) {
      v.removeAttribute('src');
      v.load();
    }
  }

  restoreMedia() {
    if (!this.p) return;
    this.audio.src = this.p.url;
    if (this.zoomSource) this.api.media.url(this.zoomSource).then((u) => { this.zoomVideo.src = u; }).catch(() => {});
    for (const v of this.players) v.src = this.videoUrl || this.p.url;
    if (this.trans) this.clip.src = this.trans.url;
    this.players[0].addEventListener('loadedmetadata', () => this.seek(this.t), { once: true });
  }

  refreshIntro() {
    if (!this.p) return;
    if (!this.introApplied) {
      const { intro, enabled } = this.getIntro(this.p);
      const changed = (intro && intro.url) !== (this.intro && this.intro.url);
      this.intro = intro;
      if (!intro) this.useIntro = false;
      else if (changed) this.useIntro = enabled;
    }
    const trans = this.getTransition(this.p);
    if ((trans && trans.url) !== (this.trans && this.trans.url)) {
      this.trans = trans;
      if (trans) this.clip.src = trans.url;
      this.buildSeq();
      this.resize();
    }
    $('#cut-intro').dataset.sig = '';
    this.renderAll();
  }

  async loadWaveform() {
    const project = this.p;
    if (project.hasAudio === false) {
      this.waveState = 'none';
      this.renderAll();
      return;
    }
    try {
      const buf = await this.api.media.waveform(project.path);
      if (this.p !== project) return;
      this.wave = new Float32Array(buf);
      this.db = new Float32Array(this.wave.length);
      for (let i = 0; i < this.wave.length; i++) this.db[i] = 20 * Math.log10(Math.max(this.wave[i], 1e-7));
      this.levelsCache = null;
      this.waveState = 'ready';
      this.placeTransMarks();
    } catch {
      this.waveState = 'none';
    }
    if (this.waveState === 'none') this.placeTransMarks();
    this.renderAll();
  }

  // Transitions marked while recording ("Transição" / Alt+Shift+T) go in at
  // the pause nearest each mark (within a second and a half), so none cuts a
  // word; with no pause near, right at the mark. Done once per lesson.
  placeTransMarks() {
    const marks = this.transMarks;
    if (!marks || !this.p) return;
    this.transMarks = null;
    const gaps = this.waveState === 'ready' ? this.silences(0.12) : [];
    const half = 0.5 / this.fps;
    const placed = [];
    for (const t of marks) {
      // the middle of the pause it was pressed in, or of the nearest one
      let best = t;
      let dist = 1.5;
      for (const [s, e] of gaps) {
        const d = t < s ? s - t : t > e ? t - e : 0;
        if (d < dist || d === 0) {
          dist = d;
          best = (s + e) / 2;
          if (d === 0) break;
        }
      }
      const at = this.snap(clamp(best, 0.1, this.duration - 0.1));
      if (![...this.inserts, ...placed].some((x) => Math.abs(x - at) < 0.5)) placed.push(at);
    }
    if (placed.length) {
      this.inserts = [...this.inserts, ...placed].sort((x, y) => x - y);
      this.buildSeq();
      this.resize();
      this.toast(this.trans
        ? `${placed.length} ${placed.length === 1 ? 'transição marcada na gravação entrou' : 'transições marcadas na gravação entraram'} na linha do tempo.`
        : `${placed.length} ${placed.length === 1 ? 'transição marcada' : 'transições marcadas'} na gravação: defina o vídeo de transição em Configurações para ${placed.length === 1 ? 'ela aparecer' : 'elas aparecerem'}.`,
      this.trans ? 'ok' : 'info', 7000, this.trans ? undefined : { label: 'Configurar', onClick: () => this.onSetupTransition() });
    }
    if (this.p.folder) this.api.saveProject(this.p.folder, { inserts: this.inserts, transApplied: true }).catch(() => {});
    this.p.transMarks = [];
  }


  // ---------------------------------------------------------------- audio (lip sync preview)

  // Keeps the sound with the picture that is actually on screen (frame
  // callbacks say when each frame is shown). Small drifts are absorbed by
  // nudging the audio's speed, which is inaudible; only big jumps seek.
  syncAudio(force = false) {
    const it = this.seq[this.item];
    const au = this.audio;
    if (!this.playing || !it || it.t !== 's') {
      if (!au.paused) au.pause();
      return;
    }
    const rate = SPEEDS[this.speedIdx];
    const now = performance.now();
    const f = this.lastFrame;
    const shown = f && f.v === this.active && now - f.at < 250 ? f.media + ((now - f.at) / 1000) * rate : this.active.currentTime;
    const want = shown - this.audioDelay / 1000;
    if (want < 0) {
      if (!au.paused) au.pause(); // the first moments: the delayed audio has not started yet
      return;
    }
    const drift = au.currentTime - want;
    if (force || Math.abs(drift) > 0.15) {
      au.currentTime = want;
      au.playbackRate = rate;
    } else {
      au.playbackRate = Math.abs(drift) < 0.01 ? rate : rate * (1 - clamp(drift * 2, -0.06, 0.06));
    }
    if (au.paused) au.play().catch(() => {});
  }

  applyDelay() {
    if (this.seq && this.seq.length && this.p) setTimeout(() => this.seek(this.t), 0);
    if (this.playing) this.syncAudio(true);
    const ms = this.audioDelay;
    const label = ms ? `${ms > 0 ? '+' : '−'}${Math.abs(ms)} ms` : '0 ms';
    $('#cut-sync').innerHTML = `${icon('speaker', 15)} ${ms ? label : 'Sincronia'}`;
    const input = $('#cut-sync-ms');
    input.value = ms;
    input.style.setProperty('--p', `${((ms - input.min) / (input.max - input.min)) * 100}%`);
    $('#cut-sync-val').textContent = label;
  }

  // ---------------------------------------------------------------- time math

  snap(t) {
    return clamp(Math.round(t * this.fps) / this.fps, 0, this.duration);
  }

  normalize(list) {
    const minLen = 1 / this.fps;
    const sorted = list
      .map(([a, b]) => [clamp(Math.min(a, b), 0, this.duration), clamp(Math.max(a, b), 0, this.duration)])
      .filter(([a, b]) => b - a >= minLen * 0.5)
      .sort((x, y) => x[0] - y[0]);
    const out = [];
    for (const r of sorted) {
      const last = out[out.length - 1];
      if (last && r[0] <= last[1] + minLen) last[1] = Math.max(last[1], r[1]);
      else out.push([...r]);
    }
    return out;
  }

  keptRanges() {
    const out = [];
    let cur = 0;
    for (const [a, b] of this.removed) {
      if (a > cur) out.push([cur, a]);
      cur = Math.max(cur, b);
    }
    if (cur < this.duration) out.push([cur, this.duration]);
    return out.filter(([a, b]) => b - a >= 1 / this.fps);
  }

  transDur() {
    return this.trans ? Math.min(3, this.trans.duration) : 0;
  }

  // Output sequence: [{ t:'s', a, b, o0, o1 } | { t:'x', at, o0, o1 }]
  buildSeq() {
    const half = 0.5 / this.fps;
    const T = this.transDur();
    const ins = [...this.inserts].sort((x, y) => x - y);
    const items = [];
    let o = 0;
    for (const [a, b] of this.keptRanges()) {
      let start = a;
      const splits = ins.filter((p) => p > a + half && p < b - half);
      for (const p of [...splits, b]) {
        items.push({ t: 's', a: start, b: p, o0: o, o1: o + (p - start) });
        o += p - start;
        if (T && ins.some((x) => Math.abs(x - p) < half)) {
          items.push({ t: 'x', at: p, o0: o, o1: o + T });
          o += T;
        }
        start = p;
      }
    }
    while (items.length && items[items.length - 1].t === 'x') {
      o -= T;
      items.pop();
    }
    this.seq = items;
    this.outDur = o;
    // Seams: where one piece ends and the next item begins.
    this.seams = [];
    items.forEach((it, i) => {
      if (it.t !== 's' || i === items.length - 1) return;
      const removedIdx = this.removed.findIndex(([x]) => Math.abs(x - it.b) < half);
      this.seams.push({
        o: it.o1,
        at: it.b,
        removedIdx,
        transIdx: items[i + 1].t === 'x' ? i + 1 : -1,
        split: removedIdx < 0, // a seam made only by a transition
      });
    });
  }

  itemIndexAt(t) {
    const s = this.seq;
    if (!s.length) return -1;
    let lo = 0;
    let hi = s.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (s[mid].o0 <= t) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }

  srcOf(t) {
    const it = this.seq[this.itemIndexAt(t)];
    if (!it || it.t !== 's') return null;
    return it.a + clamp(t - it.o0, 0, it.b - it.a);
  }

  outOfSrc(src) {
    for (const it of this.seq) if (it.t === 's' && src >= it.a && src < it.b) return it.o0 + (src - it.a);
    return null;
  }

  introDur() {
    return this.useIntro && this.intro ? this.intro.duration : 0;
  }

  finalDuration() {
    return this.introDur() + this.outDur;
  }

  // ---------------------------------------------------------------- edits (with undo)

  snapshot() {
    return JSON.stringify({ removed: this.removed, inserts: this.inserts, blurs: this.blurs, zooms: this.zooms, markers: this.markers });
  }

  pushHistory(snap) {
    this.history.push(snap);
    if (this.history.length > 200) this.history.shift();
    this.future = [];
  }

  restoreSnapshot(json) {
    const s = JSON.parse(json);
    this.removed = s.removed;
    this.inserts = s.inserts;
    if (s.markers) this.markers = s.markers;
    this.blurs = s.blurs || [];
    if (!this.blurs.some((b) => b.id === this.blurSel)) this.blurSel = null;
    this.zooms = s.zooms || [];
    if (!this.zooms.some((z) => z.id === this.zoomSel)) this.zoomSel = null;
    this.sel = null;
    this.focus = -1;
    this.afterEdit(this.t);
  }

  afterEdit(t) {
    this.saveSoon();
    this.buildSeq();
    const keepFit = this.fitMode;
    if (keepFit) this.setPps(this.fitPps(), 0);
    else this.setPps(this.pps, this.scroller.scrollLeft);
    this.seek(Math.min(t, this.outDur));
    this.renderAll();
  }

  apply(next, message, t = this.t) {
    const removed = this.normalize(next.removed);
    const keptLen = this.duration - removed.reduce((s, [a, b]) => s + (b - a), 0);
    if (keptLen < 0.5) {
      this.toast('Não dá para remover o vídeo inteiro.', 'error');
      return false;
    }
    this.history.push(this.snapshot());
    if (this.history.length > 200) this.history.shift();
    this.future = [];
    this.removed = removed;
    this.inserts = next.inserts;
    this.sel = null;
    this.focus = -1;
    this.afterEdit(t);
    if (message) this.toast(message, 'ok', 2500);
    return true;
  }

  // Removes an output span (it may cross several pieces and transitions).
  removeOut(oa, ob, message) {
    const removed = [...this.removed];
    let inserts = [...this.inserts];
    for (const it of this.seq) {
      const a = Math.max(oa, it.o0);
      const b = Math.min(ob, it.o1);
      if (b - a <= 1e-6) continue;
      if (it.t === 's') removed.push([this.snap(it.a + (a - it.o0)), this.snap(it.a + (b - it.o0))]);
      else inserts = inserts.filter((x) => Math.abs(x - it.at) > 0.5 / this.fps);
    }
    this.apply({ removed, inserts }, message, oa);
  }

  removeSelection() {
    if (!this.sel) return;
    // Del on a pink one (picked with N or a click, edges unchanged): "yes, a hesitation".
    const i = this.selectedFiller();
    if (i >= 0) {
      const [a, b] = this.fillers[i];
      if (Math.abs(this.sel.a - this.outNear(a)) < 0.15 && Math.abs(this.sel.b - this.outNear(b)) < 0.15) this.answer(this.fillers[i][2], this.fillers[i][4], 1);
    }
    this.removeOut(this.sel.a, this.sel.b);
  }

  removeBefore() {
    if (this.t <= 0) return;
    this.removeOut(0, this.t, `Início cortado (${fmtLen(this.t)}).`);
  }

  removeAfter() {
    if (this.t >= this.outDur) return;
    this.removeOut(this.t, this.outDur, `Final cortado (${fmtLen(this.outDur - this.t)}).`);
  }

  restoreSeam(seam) {
    if (!seam || seam.removedIdx < 0) return;
    const [a, b] = this.removed[seam.removedIdx];
    this.apply({ removed: this.removed.filter((_, i) => i !== seam.removedIdx), inserts: this.inserts }, `Trecho de ${fmtLen(b - a)} restaurado.`, seam.o);
  }

  toggleTransition(seam) {
    if (!this.trans) {
      this.toast('Defina primeiro o vídeo de transição em Configurações.', 'info', 6000, { label: 'Configurar', onClick: () => this.onSetupTransition() });
      return;
    }
    const half = 0.5 / this.fps;
    const has = this.inserts.some((x) => Math.abs(x - seam.at) < half);
    const inserts = has ? this.inserts.filter((x) => Math.abs(x - seam.at) >= half) : [...this.inserts, seam.at];
    this.apply({ removed: this.removed, inserts }, null, seam.o ?? this.t);
  }

  // "Transição" button / T key: on a seam toggles it, elsewhere splits at the playhead.
  transitionAtPlayhead() {
    const near = this.seams.find((s) => Math.abs(s.o - this.t) * this.pps < 8 || Math.abs(s.o - this.t) < 0.05);
    if (near) {
      this.toggleTransition(near);
      return;
    }
    const src = this.srcOf(this.t);
    if (src != null) this.toggleTransition({ at: this.snap(src), o: this.t });
  }

  // Edits are kept as a draft as they happen: a crash or a power cut loses nothing.
  saveSoon() {
    const project = this.p;
    if (!project || !project.folder) return;
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      if (this.p !== project) return;
      this.api.saveProject(project.folder, {
        removed: this.removed, inserts: this.inserts, audioDelay: this.audioDelay, markers: this.markers, blurs: this.blurs, zooms: this.zooms, title: this.title(),
      }).catch(() => {});
    }, 1200);
  }

  undo() {
    if (!this.history.length) return;
    this.future.push(this.snapshot());
    this.restoreSnapshot(this.history.pop());
  }

  redo() {
    if (!this.future.length) return;
    this.history.push(this.snapshot());
    this.restoreSnapshot(this.future.pop());
  }

  // ---------------------------------------------------------------- pause detection

  // Loudness over a 240 ms window: short dips between syllables don't count as
  // pauses, and quiet background (room noise, a faint video) does.
  smoothedDb() {
    if (this.sdb) return this.sdb;
    const rms = this.wave;
    const n = rms.length;
    const half = 6;
    const acc = new Float64Array(n + 1);
    for (let i = 0; i < n; i++) acc[i + 1] = acc[i] + rms[i] * rms[i];
    this.sdb = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const a = Math.max(0, i - half);
      const b = Math.min(n, i + half);
      this.sdb[i] = 10 * Math.log10(Math.max((acc[b] - acc[a]) / (b - a), 1e-14));
    }
    return this.sdb;
  }

  // Noise floor, speech level and the line between them (dB).
  levels() {
    if (this.levelsCache) return this.levelsCache;
    const sorted = Float32Array.from(this.smoothedDb()).sort();
    const noise = sorted[Math.floor(sorted.length * 0.1)];
    const speech = sorted[Math.floor(sorted.length * 0.9)];
    this.levelsCache = { noise, speech, thr: Math.max(noise + 8, speech - 14), ok: speech - noise >= 10 };
    return this.levelsCache;
  }

  // Silences in the source, edge to edge: found on the smoothed loudness (so
  // gaps between syllables don't count), then the edges are pushed to where
  // the sound really stops and starts, soft endings like a final "s" included.
  silences(minLen) {
    if (!this.wave || this.wave.length < 10) return [];
    const db = this.smoothedDb();
    const raw = this.db;
    const { noise, thr, ok } = this.levels();
    if (!ok) return [];
    const soft = noise + 6;
    const out = [];
    const n = db.length;
    let start = -1;
    for (let i = 0; i <= n; i++) {
      const loud = i < n && db[i] > thr;
      if (!loud && start < 0 && i < n) start = i;
      if ((loud || i === n) && start >= 0) {
        let e = start;
        while (e > 0 && e > start - 8 && raw[e - 1] <= soft) e--;
        while (e < i && raw[e] > soft) e++;
        let s = i;
        while (s < n && s < i + 8 && raw[s] <= soft) s++;
        while (s > e && raw[s - 1] > soft) s--;
        const a = start === 0 ? 0 : e * BIN;
        const b = i === n ? this.duration : Math.min(s * BIN, this.duration);
        if (b - a >= minLen) out.push([a, b]);
        start = -1;
      }
    }
    return out;
  }

  // Pauses to cut, keeping `pad` seconds of air next to the speech. A mistake
  // mark or a transition inside a pause stays on the timeline: the pause is
  // cut before and after it, and a sliver of it is kept around the mark.
  detectPauses(minPause, pad = 0.15) {
    const KEEP = 0.12;
    const points = [...this.markers, ...this.inserts].sort((x, y) => x - y);
    const out = [];
    for (const [s, e] of this.silences(minPause)) {
      const a = s <= 0.05 ? 0 : s + pad;
      const b = e >= this.duration - 0.05 ? this.duration : e - pad;
      if (b - a < 0.1) continue;
      let start = a;
      for (const p of points) {
        if (p < a - KEEP || p > b + KEEP) continue;
        if (p - KEEP - start >= 0.1) out.push([start, p - KEEP]);
        start = Math.max(start, p + KEEP);
      }
      if (b - start >= 0.1) out.push([start, b]);
    }
    return out.map(([x, y]) => [this.snap(x), this.snap(y)])
      .filter(([x, y]) => y - x >= 0.1 && !this.removed.some(([p, q]) => x >= p && y <= q));
  }

  openPausePop() {
    if (this.waveState !== 'ready') {
      this.toast(this.waveState === 'loading' ? 'Aguarde: analisando o áudio…' : 'Este vídeo não tem áudio para detectar pausas.');
      return;
    }
    this.syncPop.hidden = true;
    this.fillerPop.hidden = true;
    this.pop.hidden = false;
    this.updatePop();
  }

  toggleKeys() {
    const open = this.keysPop.hidden;
    this.closePops();
    this.keysPop.hidden = !open;
  }

  closePops() {
    this.pop.hidden = true;
    this.syncPop.hidden = true;
    this.fillerPop.hidden = true;
    this.keysPop.hidden = true;
    this.candidates = null;
    this.requestDraw();
  }

  updatePop() {
    const input = $('#cut-pause-min');
    const min = Number(input.value);
    const padIn = $('#cut-pause-pad');
    const pad = Number(padIn.value);
    for (const el of [input, padIn]) el.style.setProperty('--p', `${((el.value - el.min) / (el.max - el.min)) * 100}%`);
    $('#cut-pause-val').textContent = `${min.toFixed(1).replace('.', ',')} s`;
    $('#cut-pause-pad-val').textContent = `${pad.toFixed(2).replace('.', ',')} s`;
    try { localStorage.setItem('pauses', JSON.stringify({ min, pad })); } catch { /* private storage */ }
    this.candidates = this.detectPauses(min, pad);
    const total = this.candidates.reduce((s, [a, b]) => s + (b - a), 0);
    $('#cut-pause-result').innerHTML = this.candidates.length
      ? `<b>${this.candidates.length}</b> ${this.candidates.length === 1 ? 'pausa encontrada' : 'pausas encontradas'} · <b>−${fmtLen(total)}</b>`
      : 'Nenhuma pausa desse tamanho.';
    $('#cut-pause-apply').disabled = !this.candidates.length;
    this.requestDraw();
  }

  applyPauses() {
    const list = this.candidates || [];
    if (!list.length) return;
    const total = list.reduce((s, [a, b]) => s + (b - a), 0);
    this.closePops();
    this.apply(
      { removed: [...this.removed, ...list], inserts: this.inserts },
      `${list.length} ${list.length === 1 ? 'pausa removida' : 'pausas removidas'} (−${fmtLen(total)}). Ctrl+Z desfaz.`,
      0,
    );
  }

  // ---------------------------------------------------------------- marks ("errei") and hesitations

  // Output position of a source time; inside a removed span, the next kept frame.
  outNear(src) {
    for (const it of this.seq) {
      if (it.t !== 's') continue;
      if (src < it.a) return it.o0;
      if (src < it.b) return it.o0 + (src - it.a);
    }
    return this.outDur;
  }

  // M while editing (or "Errei" / Alt+Shift+M while recording).
  addMarker() {
    const src = this.srcOf(this.t);
    if (src == null) return;
    // with the playhead on a mark (a few pixels either way), it comes off
    const reach = Math.min(1.5, Math.max(0.3, 6 / this.pps));
    const here = this.markers.filter((m) => Math.abs(m - src) <= reach);
    this.pushHistory(this.snapshot());
    if (here.length) {
      this.markers = this.markers.filter((m) => !here.includes(m));
      this.toast('Marca removida. Ctrl+Z desfaz.', 'ok', 1800);
    } else {
      this.markers = [...this.markers, src].sort((a, b) => a - b);
      this.toast('Marca adicionada. N vai para a próxima; M em cima dela tira.', 'ok', 2400);
    }
    this.saveSoon();
    this.renderAll();
  }

  // The take that went wrong: from the pause before the mark to the pause
  // after it (where the retake starts), each cut in its middle.
  takeAround(m) {
    if (!this.wave) return [Math.max(0, m - 4), m];
    const gaps = this.silences(0.35);
    const before = [...gaps].reverse().find(([, e]) => e <= m - 0.4);
    const after = gaps.find(([s]) => s >= m - 0.25);
    const a = before && m - before[1] < 20 ? (before[0] + before[1]) / 2 : Math.max(0, m - 4);
    const b = after && after[0] - m < 6 ? (after[0] + after[1]) / 2 : m;
    return [this.snap(a), this.snap(Math.max(b, a + 0.2))];
  }

  // Everything to review, in output order: marks (with the take around them)
  // and hesitations.
  reviewItems() {
    const items = [];
    for (const m of this.markers) {
      const o = this.outOfSrc(m);
      if (o != null) items.push({ o, src: this.takeAround(m) });
    }
    for (const f of this.fillers || []) {
      const o = this.outOfSrc((f[0] + f[1]) / 2);
      if (o != null) items.push({ o, src: f });
    }
    return items.sort((x, y) => x.o - y.o);
  }

  // Arrow up / down: the previous / next cut or transition, to go over them
  // one by one (Enter plays it from two seconds before).
  gotoSeam(dir) {
    if (!this.seams.length) {
      this.toast('Ainda não há cortes nem transições para percorrer.', 'info', 3000);
      return;
    }
    const cur = this.seams[this.focus];
    const here = cur && Math.abs(cur.o - this.t) < 0.05 ? cur.o : this.t;
    let i = -1;
    if (dir > 0) i = this.seams.findIndex((s) => s.o > here + 0.01);
    else for (let k = this.seams.length - 1; k >= 0 && i < 0; k--) if (this.seams[k].o < here - 0.01) i = k;
    if (i < 0) return;
    if (this.playing) this.pause();
    this.sel = null;
    this.setFxSel(null, null);
    this.focus = i;
    const o = this.seams[i].o;
    if (!this.fitMode && (this.xOf(o) < 60 || this.xOf(o) > this.viewW - 60)) {
      this.scroller.scrollLeft = Math.max(0, o * this.pps - this.viewW / 2);
      this.onScroll();
    }
    this.seek(o);
    this.renderAll();
  }

  // N / Shift+N: go to the next (previous) mark or hesitation and select it.
  gotoNext(dir = 1) {
    const list = this.reviewItems();
    if (!list.length) {
      this.toast('Nada para revisar. Marque erros ao gravar (Alt+Shift+M) ou aqui com M; ou procure vícios.', 'info', 5000);
      return;
    }
    // the one selected now, if the selection is exactly an item's
    const spanOf = (x) => {
      const oa = this.outNear(x.src[0]);
      return [this.snapOut(oa), this.snapOut(Math.max(oa + 1 / this.fps, this.outNear(x.src[1])))];
    };
    const cur = this.sel ? list.findIndex((x) => {
      const [a, b] = spanOf(x);
      return Math.abs(a - this.sel.a) < 0.05 && Math.abs(b - this.sel.b) < 0.05;
    }) : -1;
    let next;
    if (cur >= 0) next = list[(cur + dir + list.length) % list.length];
    else {
      const here = this.sel ? (this.sel.a + this.sel.b) / 2 : this.t;
      next = dir > 0
        ? list.find((x) => x.o > here + 0.05) || list[0]
        : [...list].reverse().find((x) => x.o < here - 0.05) || list[list.length - 1];
    }
    this.selectSrc(next.src);
  }

  selectSrc([a, b]) {
    const oa = this.outNear(a);
    const ob = Math.max(oa + 1 / this.fps, this.outNear(b));
    if (this.playing) this.pause();
    this.sel = { a: this.snapOut(oa), b: this.snapOut(ob) };
    this.focus = -1;
    if (!this.fitMode && (this.xOf(oa) < 40 || this.xOf(ob) > this.viewW - 40)) this.scroller.scrollLeft = Math.max(0, oa * this.pps - this.viewW * 0.3);
    this.seek(this.sel.a);
    this.renderAll();
  }

  openFillerPop() {
    if (this.waveState !== 'ready') {
      this.toast(this.waveState === 'loading' ? 'Aguarde: analisando o áudio…' : 'Este vídeo não tem áudio.');
      return;
    }
    this.pop.hidden = true;
    this.syncPop.hidden = true;
    this.candidates = null;
    this.fillerPop.hidden = false;
    this.renderFillerPop();
  }

  // Hesitations still in the video (one may have been cut by hand meanwhile).
  liveFillers() {
    return (this.fillers || []).filter(([a, b]) => !this.removed.some(([x, y]) => a < y && b > x));
  }

  renderFillerPop() {
    const sens = $('#cut-filler-sens');
    sens.style.setProperty('--p', `${sens.value * 100}%`);
    $('#cut-filler-val').textContent = sens.value < 0.34 ? 'Poucos' : sens.value < 0.67 ? 'Médio' : 'Muitos';
    const list = this.liveFillers();
    const n = list.length;
    const total = list.reduce((s, [a, b]) => s + (b - a), 0);
    const like = this.fillerExample ? n - 1 : n;
    let text;
    if (this.fillers == null) text = this.sel ? 'Pronto para procurar sons parecidos com a seleção.' : 'Dica: selecione um “ééé” para procurar os parecidos.';
    else if (this.fillerExample) text = like > 0 ? `Seu exemplo + <b>${like}</b> ${like === 1 ? 'parecido' : 'parecidos'} em rosa · ${fmtLen(total)}` : 'Nenhum parecido. Arraste para “Muitos” para ver mais.';
    else text = n ? `<b>${n}</b> ${n === 1 ? 'provável vício' : 'prováveis vícios'} em rosa · ${fmtLen(total)}` : 'Nada encontrado. Arraste para “Muitos” para ver mais.';
    const learned = loadAnswers().length;
    if (learned) text += `<small class="pop-note">Ajustado à sua voz com ${learned} ${learned === 1 ? 'resposta sua' : 'respostas suas'}.</small>`;
    $('#cut-filler-result').innerHTML = text;
    $('#cut-filler-like').disabled = !this.sel;
    $('#cut-filler-apply').disabled = !n;
  }

  // The cut also takes the pause around the sound, leaving the same air as
  // "Remover pausas": no gap twice as long is left where the "ééé" was.
  widen(va, vb, gaps, pad) {
    const before = gaps.find(([, e]) => e >= va - 0.1 && e <= va + 0.06);
    const after = gaps.find(([s]) => s >= vb - 0.06 && s <= vb + 0.1);
    return [
      before ? Math.min(va, before[0] + pad) : va,
      after ? Math.max(vb, after[1] - pad) : vb,
    ];
  }

  // useExample: true = the selection; 'again' = the example used last time.
  async findFillers(useExample) {
    let example = null;
    if (useExample === 'again') example = this.fillerExample;
    else if (useExample) {
      const a = this.sel && this.srcOf(this.sel.a);
      const b = this.sel && this.srcOf(Math.max(this.sel.a, this.sel.b - 1e-3));
      if (a == null || b == null || b - a < 0.12 || b - a > 5) {
        this.toast('Selecione só o “ééé” (entre 0,1 e 5 segundos), dentro de um mesmo trecho.', 'info', 5000);
        return;
      }
      example = [a, b];
    }
    if (!this.timbre) {
      $('#cut-filler-result').textContent = 'Analisando a voz…';
      const project = this.p;
      const buf = await this.api.media.timbre(project.path).catch(() => null);
      if (this.p !== project) return;
      if (!buf) { $('#cut-filler-result').textContent = 'Não foi possível analisar o áudio.'; return; }
      this.timbre = analyzeTimbre(this.wave, new Float32Array(buf));
    }
    this.fillerExample = example;
    const found = findHesitations(this.timbre, { example, sensitivity: Number($('#cut-filler-sens').value), model: learn(loadAnswers()) });
    if (example) {
      // The example stays exactly as it was selected, and counts as an answer.
      const f = exampleFeatures(this.timbre, example);
      found.push([example[0], example[1], 1, f]);
      this.answer(example[0], f, 1);
    }
    const gaps = this.silences(0.05);
    const pad = Number($('#cut-pause-pad').value) || 0.15;
    // Sounds already answered "not a hesitation" (X) here stay unmarked.
    const no = new Set(loadAnswers().filter((x) => !x.y).map((x) => x.k));
    // Each one: [cut start, cut end, sound start, sound end, features].
    const list = [];
    for (const [va, vb, , f] of found.sort((x, y) => x[0] - y[0])) {
      if (this.removed.some(([x, y]) => va < y && vb > x)) continue;
      if (no.has(this.answerKey(va))) continue;
      const [a, b] = this.widen(va, vb, gaps, pad);
      const it = [this.snap(a), this.snap(Math.min(b, this.duration)), va, vb, f];
      const last = list[list.length - 1];
      if (last && it[0] <= last[1]) {
        last[1] = Math.max(last[1], it[1]);
        last[3] = Math.max(last[3], vb);
      } else list.push(it);
    }
    this.fillers = list;
    this.sel = null;
    this.renderFillerPop();
    this.renderAll();
  }

  // Remembers whether the sound at `src` was a hesitation (one answer per
  // sound: a later one replaces it).
  answerKey(src) {
    return `${this.p.path}|${src.toFixed(1)}`;
  }

  answer(src, f, y, w = 1) {
    if (!f) return;
    const key = this.answerKey(src);
    const items = loadAnswers().filter((x) => x.k !== key);
    items.push({ k: key, f: f.map((v) => Math.round(v * 1000) / 1000), y, w });
    try { localStorage.setItem(ANSWERS_KEY, JSON.stringify({ v: 1, items: items.slice(-MAX_ANSWERS) })); } catch { /* full or private */ }
  }

  // The pink one under the selection, if any.
  selectedFiller() {
    if (!this.sel || !this.fillers) return -1;
    const mid = this.srcOf((this.sel.a + this.sel.b) / 2);
    return mid == null ? -1 : this.fillers.findIndex(([a, b]) => mid >= a && mid <= b);
  }

  // X on a pink one: not a hesitation; off the list, on to the next.
  dismissFiller() {
    const i = this.selectedFiller();
    if (i < 0) return;
    this.answer(this.fillers[i][2], this.fillers[i][4], 0);
    this.fillers = this.fillers.filter((_, j) => j !== i);
    if (!this.fillerPop.hidden) this.renderFillerPop();
    if (this.liveFillers().length || this.markers.length) this.gotoNext(1);
    else {
      this.sel = null;
      this.renderAll();
    }
  }

  removeFillers() {
    const list = this.liveFillers();
    if (!list.length) return;
    // Removed without a look at each one: weaker answers than Del or X.
    for (const it of list) this.answer(it[2], it[4], 1, 0.3);
    const total = list.reduce((s, [a, b]) => s + (b - a), 0);
    this.fillers = null;
    this.closePops();
    this.apply({ removed: [...this.removed, ...list], inserts: this.inserts },
      `${list.length} ${list.length === 1 ? 'hesitação removida' : 'hesitações removidas'} (−${fmtLen(total)}). Ctrl+Z desfaz.`, this.t);
  }

  // Selection edges stick to the quietest point nearby (between words), so a
  // cut rarely clips a syllable. Hold Alt to place them freely.
  snapQuiet(t) {
    const o = this.snapOut(t);
    if (!this.db || this.waveState !== 'ready') return o;
    const it = this.seq[this.itemIndexAt(o)];
    if (!it || it.t !== 's') return o;
    const src = it.a + (o - it.o0);
    const reach = Math.min(0.12, 10 / this.pps);
    const i0 = Math.max(0, Math.floor(Math.max(it.a, src - reach) / BIN));
    const i1 = Math.min(this.db.length - 1, Math.floor(Math.min(it.b, src + reach) / BIN));
    let best = -1;
    let low = Infinity;
    for (let i = i0; i <= i1; i++) if (this.db[i] < low) { low = this.db[i]; best = i; }
    if (best < 0 || low > this.levels().thr) return o;
    return this.snapOut(it.o0 + clamp((best + 0.5) * BIN - it.a, 0, it.b - it.a));
  }

  // ---------------------------------------------------------------- playback (two players in turns)

  show(el) {
    const target = typeof el === 'number' ? this.players[el] : el;
    for (const v of [...this.players, this.clip]) v.classList.toggle('on', v === target);
  }

  // Cuts live in audio time (the waveform). The camera delivers frames late by
  // the lip-sync delay, so the picture is read that much ahead of the sound.
  get vOff() {
    return this.audioDelay / 1000;
  }

  vt(src) {
    return Math.max(0, src + this.vOff);
  }

  // Cue the idle player at the start of the next piece, so the seam is instant.
  prepareNext() {
    const idle = this.players[1 - this.cur];
    const cur = this.seq[this.item];
    for (let i = this.item + 1; i < this.seq.length; i++) {
      const it = this.seq[i];
      if (it.t !== 's') continue;
      if (cur && cur.t === 's' && Math.abs(it.a - cur.b) < 1 / this.fps) return; // continuous: same player
      if (Math.abs(idle.currentTime - this.vt(it.a)) > 0.04) idle.currentTime = this.vt(it.a);
      return;
    }
  }

  seek(t) {
    this.stopReverse();
    if (this.prerolled) { this.prerolled.pause(); this.prerolled = null; }
    this.t = clamp(t, 0, this.outDur);
    const idx = Math.max(0, this.itemIndexAt(Math.min(this.t, Math.max(0, this.outDur - 1e-3))));
    const it = this.seq[idx];
    this.item = idx;
    if (it) {
      if (it.t === 's') {
        const v = this.active;
        this.seekVideo(v, this.vt(it.a + clamp(this.t - it.o0, 0, it.b - it.a)));
        this.show(v);
        if (this.playing) {
          this.clip.pause();
          v.play().catch(() => {});
        }
      } else {
        this.clip.currentTime = clamp(this.t - it.o0, 0, it.o1 - it.o0);
        this.show(this.clip);
        if (this.playing) {
          this.active.pause();
          this.clip.play().catch(() => {});
        }
      }
      this.prepareNext();
      if (this.playing) {
        this.watchFrames();
        this.syncAudio(true);
      }
    }
    this.renderTime();
    this.renderZoom();
    this.requestDraw(false);
  }

  // While a seek is running only the latest target is kept, so dragging over
  // the timeline shows frames continuously instead of queueing every move.
  seekVideo(v, t) {
    if (v.seeking) { v.nextTime = t; return; }
    v.nextTime = null;
    v.currentTime = t;
  }

  togglePlay() {
    if (this.playing || this.reverseTimer) this.pause();
    else this.play();
  }

  play() {
    if (!this.seq.length) return;
    this.stopReverse();
    if (this.t >= this.outDur - 0.05) this.seek(0);
    this.playing = true;
    const it = this.seq[this.item];
    (it && it.t === 'x' ? this.clip : this.active).play().catch(() => {});
    this.syncAudio(true);
    this.watchFrames();
    clearInterval(this.timer);
    this.timer = setInterval(() => this.tick(), 40);
    this.glide();
    this.renderPlay();
    this.renderZoomBox(); // the zoom shows as it will look, not its box
  }

  // The playhead moves with the screen's refresh rate while playing (the 40 ms
  // timer alone made it step along).
  glide() {
    if (this.gliding) return;
    this.gliding = true;
    const step = () => {
      if (!this.playing || !this.isOpen) { this.gliding = false; return; }
      const it = this.seq[this.item];
      if (it && it.t === 's') this.t = it.o0 + clamp(this.active.currentTime - this.vOff - it.a, 0, it.b - it.a);
      else if (it) this.t = it.o0 + clamp(this.clip.currentTime, 0, it.o1 - it.o0);
      this.draw();
      requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }

  // P: hear how the cut will sound before making it. Plays from a little
  // before the selection, jumps over it and stops a little after.
  previewCut() {
    if (!this.sel) {
      this.toast('Selecione um trecho para ouvir como fica sem ele.', 'info', 3500);
      return;
    }
    const { a, b } = this.sel;
    this.seek(Math.max(0, a - 1.5));
    this.play();
    this.skip = { a, b, end: Math.min(this.outDur, b + 1.5) };
  }

  pause() {
    this.stopReverse();
    this.skip = null;
    this.playing = false;
    this.prerolled = null;
    clearInterval(this.timer);
    for (const v of [...this.players, this.clip, this.audio]) v.pause();
    this.clip.volume = 1;
    this.renderPlay();
    this.renderTime();
    this.renderZoom();
    this.renderZoomBox();
    if (this.pendingPreview) this.usePreview();
  }

  // ---- J / K / L (shuttle): L plays faster on each press, J plays backwards, K stops.
  setSpeed(idx, flash = true) {
    this.speedIdx = clamp(idx, 0, SPEEDS.length - 1);
    const rate = SPEEDS[this.speedIdx];
    for (const v of [...this.players, this.clip, this.audio]) v.playbackRate = rate;
    $('#cut-speed').textContent = `${String(rate).replace('.', ',')}×`;
    if (flash) this.flashRate(`${String(rate).replace('.', ',')}×`);
  }

  flashRate(text) {
    const el = $('#cut-rate-flag');
    el.textContent = text;
    el.hidden = false;
    el.classList.remove('show');
    void el.offsetWidth;
    el.classList.add('show');
    clearTimeout(this.flashTimer);
    this.flashTimer = setTimeout(() => { el.hidden = true; }, 900);
  }

  shuttleForward() {
    if (this.reverseTimer) { this.stopReverse(); this.setSpeed(0); this.play(); return; }
    if (!this.playing) { this.setSpeed(0); this.play(); return; }
    this.setSpeed(this.speedIdx + 1);
  }

  shuttleBack() {
    if (this.playing) this.pause();
    this.reverseRate = this.reverseTimer ? Math.min(8, this.reverseRate * 2) : 2;
    this.flashRate(`◀◀ ${this.reverseRate}×`);
    if (this.reverseTimer) return;
    this.reverseTimer = setInterval(() => {
      const t = this.t - 0.1 * this.reverseRate;
      if (t <= 0) { this.seek(0); return; }
      const keep = this.reverseTimer;
      this.reverseTimer = null; // seek() would stop the shuttle
      this.seek(t);
      this.reverseTimer = keep;
    }, 100);
    this.renderPlay();
  }

  stopReverse() {
    if (!this.reverseTimer) return;
    clearInterval(this.reverseTimer);
    this.reverseTimer = null;
    this.renderPlay();
  }

  // Frame-accurate seams: switch right after the last kept frame is shown.
  watchFrames() {
    const v = this.active;
    if (!v.requestVideoFrameCallback || this.watching === v) return;
    this.watching = v;
    const onFrame = (_now, meta) => {
      if (!this.playing || v !== this.active) { this.watching = null; return; }
      this.lastFrame = { v, media: meta.mediaTime, at: meta.expectedDisplayTime };
      if (this.zooms.length) this.renderZoom();
      const it = this.seq[this.item];
      if (it && it.t === 's' && meta.mediaTime - this.vOff >= it.b - 1.5 / this.fps) {
        this.watching = null;
        this.advance();
        return;
      }
      v.requestVideoFrameCallback(onFrame);
    };
    v.requestVideoFrameCallback(onFrame);
  }

  advance() {
    const nextIdx = this.item + 1;
    const cur = this.seq[this.item];
    const nx = this.seq[nextIdx];
    if (!nx) {
      this.t = this.outDur;
      this.pause();
      this.requestDraw(false);
      return;
    }
    if (nx.t === 's') {
      if (cur.t === 's' && Math.abs(nx.a - cur.b) < 1 / this.fps) {
        this.item = nextIdx; // continuous: keep playing on the same player
      } else {
        const idle = this.players[1 - this.cur];
        if (Math.abs(idle.currentTime - this.vt(nx.a)) > 0.04) idle.currentTime = this.vt(nx.a);
        idle.play().catch(() => {});
        this.prerolled = null;
        this.show(idle);
        this.active.pause();
        this.clip.pause();
        this.cur = 1 - this.cur;
        this.item = nextIdx;
        this.watchFrames();
      }
      this.syncAudio(true);
    } else {
      this.clip.currentTime = 0;
      this.clip.volume = 1;
      this.clip.play().catch(() => {});
      this.prerolled = null;
      this.show(this.clip);
      this.active.pause();
      this.item = nextIdx;
      this.syncAudio();
    }
    this.prepareNext();
  }

  // Wake the next player shortly before the seam (Chromium lets idle players
  // sleep): play it briefly at the first frame of the next piece and park it
  // there, so it starts instantly when the current piece ends.
  preroll(it, remaining) {
    const lead = 0.4 + 0.5 * SPEEDS[this.speedIdx];
    if (this.prerolled || remaining > lead) return;
    const nx = this.seq[this.item + 1];
    if (nx && nx.t === 'x') {
      this.prerolled = this.clip;
      this.clip.volume = 0;
      this.clip.currentTime = 0;
      this.clip.play().catch(() => {});
      return;
    }
    if (!nx || nx.t !== 's' || Math.abs(nx.a - it.b) < 1 / this.fps) return;
    const idle = this.players[1 - this.cur];
    const start = this.vt(nx.a);
    this.prerolled = idle;
    if (remaining < 0.25) {
      if (Math.abs(idle.currentTime - start) > 0.04) idle.currentTime = start; // no time to warm: just cue
      return;
    }
    idle.currentTime = start;
    idle.play().catch(() => {});
    const park = () => {
      if (this.prerolled !== idle || idle === this.active) return;
      idle.pause();
      idle.currentTime = start;
    };
    if (idle.requestVideoFrameCallback) idle.requestVideoFrameCallback(park);
    else setTimeout(park, 120);
  }

  // Runs on a timer (keeps going even if the window is covered); the
  // frame callback above handles seams precisely while the video is visible.
  tick() {
    if (!this.playing || !this.isOpen) return;
    const it = this.seq[this.item];
    if (it) {
      if (it.t === 's') {
        const src = this.active.currentTime - this.vOff;
        this.t = it.o0 + clamp(src - it.a, 0, it.b - it.a);
        if (src >= it.b - 0.5 / this.fps || this.active.ended) this.advance();
        else {
          this.syncAudio();
          this.preroll(it, (it.b - src) / SPEEDS[this.speedIdx]);
        }
      } else {
        this.t = it.o0 + this.clip.currentTime;
        if (this.clip.currentTime >= it.o1 - it.o0 - 0.03 || this.clip.ended) this.advance();
      }
    }
    // hearing a cut before making it: over the selection, then a little more
    if (this.skip && this.playing) {
      const k = this.skip;
      const inside = this.t >= k.a - 0.03 && this.t < k.b;
      if (this.t >= k.end || (inside && k.end <= k.b)) {
        this.pause();
        this.seek(k.a);
        return;
      }
      if (inside) {
        this.seek(k.b);
        return;
      }
    }
    const x = (this.t - this.viewStart) * this.pps;
    if (x > this.viewW - 40 || x < 0) this.scroller.scrollLeft = Math.max(0, this.t * this.pps - this.viewW * 0.2);
    this.renderTime();
    this.requestDraw(false);
  }

  // ---------------------------------------------------------------- zoom / layout

  resize() {
    const w = this.scroller.clientWidth;
    const h = this.canvas.parentElement.clientHeight || 120;
    const dpr = window.devicePixelRatio || 1;
    this.viewW = w;
    this.viewH = h;
    this.canvas.width = Math.round(w * dpr);
    this.canvas.height = Math.round(h * dpr);
    this.canvas.style.width = `${w}px`;
    this.canvas.style.height = `${h}px`;
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (this.fitMode || this.pps < this.fitPps()) this.setPps(this.fitPps(), 0);
    else this.setPps(this.pps, this.t * this.pps - w / 2);
  }

  fitPps() {
    return this.outDur > 0 ? Math.max(0.01, (this.viewW - 2) / this.outDur) : 10;
  }

  setPps(pps, scrollLeft) {
    this.pps = clamp(pps, this.fitPps(), Math.max(MAX_PPS, this.fitPps()));
    this.fitMode = Math.abs(this.pps - this.fitPps()) < 1e-6;
    this.inner.style.width = `${Math.ceil(this.outDur * this.pps)}px`;
    this.scroller.scrollLeft = scrollLeft;
    this.onScroll();
  }

  zoomAt(factor, x) {
    const t = this.viewStart + x / this.pps;
    const pps = clamp(this.pps * factor, this.fitPps(), MAX_PPS);
    this.setPps(pps, t * pps - x);
  }

  onScroll() {
    this.viewStart = this.scroller.scrollLeft / this.pps;
    this.canvas.style.left = `${this.scroller.scrollLeft}px`;
    this.requestDraw();
    this.renderBubble();
  }

  xOf(t) {
    return (t - this.viewStart) * this.pps;
  }

  tOf(x) {
    return clamp(this.viewStart + x / this.pps, 0, this.outDur);
  }

  snapOut(t) {
    return clamp(Math.round(t * this.fps) / this.fps, 0, this.outDur);
  }

  seamAt(x) {
    let best = -1;
    let dist = 7;
    this.seams.forEach((s, i) => {
      const d = Math.abs(this.xOf(s.o) - x);
      if (d < dist) { dist = d; best = i; }
    });
    if (best >= 0) return best;
    // clicking a transition block focuses its seam
    const t = this.tOf(x);
    return this.seams.findIndex((s) => s.transIdx >= 0 && t >= this.seq[s.transIdx].o0 && t <= this.seq[s.transIdx].o1);
  }

  // ---------------------------------------------------------------- events

  bind() {
    this.scroller.addEventListener('scroll', () => this.onScroll());
    new ResizeObserver(() => { if (this.isOpen) this.resize(); }).observe(this.scroller);
    for (const v of [...this.players, this.clip]) v.addEventListener('click', () => this.togglePlay());
    for (const v of this.players) {
      v.addEventListener('seeked', () => {
        if (v.nextTime == null) return;
        const t = v.nextTime;
        v.nextTime = null;
        v.currentTime = t;
      });
    }

    const c = this.scroller;
    c.addEventListener('pointerdown', (e) => this.down(e));
    c.addEventListener('pointermove', (e) => this.move(e));
    c.addEventListener('pointerup', (e) => this.up(e));
    c.addEventListener('pointercancel', (e) => this.up(e));
    c.addEventListener('pointerleave', () => { if (!this.drag) { this.hover = null; this.hoverBox.hidden = true; this.requestDraw(); } });
    // double click: the whole piece between two cuts (a take), ready to remove
    c.addEventListener('dblclick', (e) => {
      const { x, y } = this.local(e);
      if (!this.outDur || y < RULER || y > this.viewH || this.laneAt(y) || this.seamAt(x) >= 0) return;
      const it = this.seq[this.itemIndexAt(this.tOf(x))];
      if (!it || it.t !== 's') return;
      if (this.playing) this.pause();
      this.setFxSel(null, null);
      this.sel = { a: it.o0, b: it.o1 };
      this.focus = -1;
      this.renderAll();
    });
    c.addEventListener('wheel', (e) => {
      if ((e.ctrlKey || e.metaKey)) {
        // many wheel events arrive per frame: zoom once per frame
        e.preventDefault();
        this.zoomBy = (this.zoomBy || 1) * Math.exp(-e.deltaY * 0.002);
        this.zoomX = this.local(e).x;
        if (!this.zoomQueued) {
          this.zoomQueued = true;
          requestAnimationFrame(() => {
            this.zoomQueued = false;
            this.zoomAt(this.zoomBy, this.zoomX);
            this.zoomBy = 1;
          });
        }
      } else if (Math.abs(e.deltaY) > Math.abs(e.deltaX) && !this.fitMode) {
        e.preventDefault();
        c.scrollLeft += e.deltaY;
      }
    }, { passive: false });

    this.bubble.addEventListener('pointerdown', (e) => e.stopPropagation());
    this.bubble.addEventListener('click', (e) => {
      const act = e.target.closest('[data-act]')?.dataset.act;
      const seam = this.seams[this.focus];
      if (act === 'remove') this.removeSelection();
      else if (act === 'preview') this.previewCut();
      else if (act === 'clear') { this.sel = null; this.renderAll(); }
      else if (act === 'restore') this.restoreSeam(seam);
      else if (act === 'transition' && seam) this.toggleTransition(seam);
      else if (act === 'blur-del') this.deleteBlur(this.blurSel);
      else if (act === 'blur-auto') this.autoBlurSpan(this.blurSel, this.srcOf(this.t));
      else if (act === 'blur-off' || act === 'fx-off') { this.setFxSel(null, null); this.renderAll(); }
      else if (act === 'zoom-del') this.deleteZoom(this.zoomSel);
      else if (act === 'zoom-flat') this.flattenZoom(this.zoomSel);
      else if (act === 'zoom-in' || act === 'zoom-out') this.scaleZoom(this.zoomSel, act === 'zoom-in' ? 0.25 : -0.25);
    });

    $('#cut-play').addEventListener('click', () => this.togglePlay());
    $('#cut-speed').addEventListener('click', () => {
      this.setSpeed((this.speedIdx + 1) % SPEEDS.length);
    });
    $('#cut-sync').addEventListener('click', () => {
      const open = this.syncPop.hidden;
      this.closePops();
      this.syncPop.hidden = !open;
    });
    $('#cut-sync-ms').addEventListener('input', (e) => {
      this.audioDelay = Number(e.target.value);
      this.applyDelay();
    });
    $('#cut-sync-reset').addEventListener('click', () => {
      this.audioDelay = 0;
      this.applyDelay();
    });
    $('#cut-remove').addEventListener('click', () => this.removeSelection());
    $('#cut-trim-start').addEventListener('click', () => this.removeBefore());
    $('#cut-trim-end').addEventListener('click', () => this.removeAfter());
    $('#cut-transition').addEventListener('click', () => this.transitionAtPlayhead());
    $('#cut-pauses').addEventListener('click', () => (this.pop.hidden ? this.openPausePop() : this.closePops()));
    $('#cut-pause-min').addEventListener('input', () => this.updatePop());
    $('#cut-pause-pad').addEventListener('input', () => this.updatePop());
    try {
      const saved = JSON.parse(localStorage.getItem('pauses') || 'null');
      if (saved) { $('#cut-pause-min').value = saved.min; $('#cut-pause-pad').value = saved.pad; }
    } catch { /* private storage */ }
    $('#cut-fillers').addEventListener('click', () => (this.fillerPop.hidden ? this.openFillerPop() : this.closePops()));
    $('#cut-filler-sens').addEventListener('input', () => {
      if (this.fillers) this.findFillers(this.fillerExample ? 'again' : false);
      else this.renderFillerPop();
    });
    $('#cut-filler-auto').addEventListener('click', () => this.findFillers(false));
    $('#cut-filler-like').addEventListener('click', () => this.findFillers(true));
    $('#cut-filler-apply').addEventListener('click', () => this.removeFillers());
    $('#cut-filler-clear').addEventListener('click', () => { this.fillers = null; this.fillerExample = null; this.closePops(); this.renderAll(); });
    $('#cut-marks').addEventListener('click', () => this.gotoNext(1));
    $('#cut-blur').addEventListener('click', () => {
      if (this.blurDrawing) { this.endBlurDraw(); this.renderBlurs(true); } else this.startBlurDraw();
    });
    $('#cut-zoomfx').addEventListener('click', () => {
      if (this.zoomDrawing) { this.endZoomDraw(); this.renderZoomBox(); } else this.startZoomDraw();
    });
    this.zoomLayer.addEventListener('pointerdown', (e) => this.zoomDown(e));
    this.zoomLayer.addEventListener('pointermove', (e) => this.zoomMove(e));
    this.zoomLayer.addEventListener('pointerup', (e) => this.zoomUp(e));
    this.zoomLayer.addEventListener('pointercancel', (e) => this.zoomUp(e));
    for (const v of this.players) v.addEventListener('seeked', () => this.renderZoom());
    this.zoomVideo.addEventListener('seeked', () => { if (!this.playing) this.renderZoom(); });
    this.blurLayer.addEventListener('pointerdown', (e) => this.blurDown(e));
    this.blurLayer.addEventListener('pointermove', (e) => this.blurMove(e));
    this.blurLayer.addEventListener('pointerup', (e) => this.blurUp(e));
    this.blurLayer.addEventListener('pointercancel', (e) => this.blurUp(e));
    $('#cut-pause-apply').addEventListener('click', () => this.applyPauses());
    $('#cut-pause-cancel').addEventListener('click', () => this.closePops());
    $('#cut-undo').addEventListener('click', () => this.undo());
    $('#cut-redo').addEventListener('click', () => this.redo());
    $('#cut-zoom-in').addEventListener('click', () => this.zoomAt(1.8, this.xOf(this.t)));
    $('#cut-zoom-out').addEventListener('click', () => this.zoomAt(1 / 1.8, this.xOf(this.t)));
    $('#cut-zoom-fit').addEventListener('click', () => this.setPps(this.fitPps(), 0));
    $('#cut-keys').addEventListener('click', () => this.toggleKeys());

    $('#cut-export').addEventListener('click', () => this.exportNow());
    $('#cut-back').addEventListener('click', () => this.leave());
    $('#cut-discard').addEventListener('click', () => this.discard());
    $('#cut-intro').addEventListener('click', (e) => {
      if (e.target.closest('[data-intro-setup]')) { this.onSetupIntro(); return; }
      const sw = e.target.closest('input[type=checkbox]');
      if (sw) { this.useIntro = sw.checked; this.renderAll(); }
    });

    document.addEventListener('keydown', (e) => this.key(e));
  }

  local(e) {
    const r = this.scroller.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  down(e) {
    if (e.button !== 0 || !this.outDur) return;
    const { x, y } = this.local(e);
    if (y > this.viewH) return; // native scrollbar
    this.closePops();
    const t = this.tOf(x);
    const lane = this.laneAt(y);
    if (lane) {
      const hit = this.fxHit(lane.kind, x);
      if (hit && hit.edge) {
        this.setFxSel(lane.kind, hit.e.id);
        this.sel = null;
        this.focus = -1;
        if (this.playing) this.pause();
        this.drag = { mode: 'fxEdge', kind: lane.kind, id: hit.e.id, edge: hit.edge, before: this.snapshot(), moved: false };
        this.renderAll();
      } else if (hit) {
        // the bar itself: picked, and dragged to another moment
        if (this.playing) this.pause();
        this.selectFx(lane.kind, hit.e.id);
        this.drag = {
          mode: 'fxMove', kind: lane.kind, id: hit.e.id, grab: this.srcOf(this.snapOut(t)), orig: { a: hit.e.a, b: hit.e.b },
          startX: x, before: this.snapshot(), moved: false,
        };
      } else {
        this.drag = { mode: 'fxPick' };
        this.setFxSel(null, null);
        this.renderAll();
      }
    } else if (y < RULER) {
      this.drag = { mode: 'scrub' };
      this.seek(t);
    } else if (this.sel && Math.abs(x - this.xOf(this.sel.a)) < 7) {
      this.drag = { mode: 'edge', edge: 'a' };
    } else if (this.sel && Math.abs(x - this.xOf(this.sel.b)) < 7) {
      this.drag = { mode: 'edge', edge: 'b' };
    } else {
      this.drag = { mode: 'select', anchor: this.snapOut(t), startX: x, moved: false };
    }
    this.scroller.setPointerCapture(e.pointerId);
    e.preventDefault();
  }

  move(e) {
    const { x, y } = this.local(e);
    const t = this.tOf(x);
    this.hover = { x, t };
    this.showThumb(x, t);
    const d = this.drag;
    if (!d) {
      const ln = this.laneAt(y);
      const lane = ln ? this.fxHit(ln.kind, x) : null;
      const nearEdge = this.sel && y >= RULER && (Math.abs(x - this.xOf(this.sel.a)) < 7 || Math.abs(x - this.xOf(this.sel.b)) < 7);
      const nearSeam = y >= RULER && this.seamAt(x) >= 0;
      this.scroller.style.cursor = lane ? (lane.edge ? 'ew-resize' : 'grab') : y < RULER ? 'pointer' : nearEdge ? 'ew-resize' : nearSeam ? 'pointer' : 'text';
      this.requestDraw(false);
      return;
    }
    this.dragPoint = { x, alt: e.altKey };
    this.dragTo(x, e.altKey);
    this.edgeScroll();
  }

  // Where a drag is now (called again while the timeline scrolls under a
  // pointer held near its edge).
  dragTo(x, alt) {
    const d = this.drag;
    if (!d) return;
    const t = this.tOf(x);
    if (d.mode === 'scrub') {
      this.seek(t);
    } else if (d.mode === 'fxMove') {
      const b = this.fxList(d.kind).find((z) => z.id === d.id);
      const src = this.srcOf(this.snapOut(t));
      if (!b || src == null || d.grab == null) return;
      if (!d.moved && Math.abs(x - d.startX) < 4) return;
      d.moved = true;
      const len = d.orig.b - d.orig.a;
      b.a = clamp(d.orig.a + (src - d.grab), 0, Math.max(0, this.duration - len));
      b.b = b.a + len;
      this.renderBlurs();
      this.renderZoom();
      this.renderZoomBox();
      this.renderBubble();
      this.requestDraw();
    } else if (d.mode === 'fxEdge') {
      const b = this.fxList(d.kind).find((z) => z.id === d.id);
      const src = this.srcOf(this.snapOut(t));
      if (!b || src == null) return;
      d.moved = true;
      const min = d.kind === 'zoom' ? 0.6 : 0.1;
      if (d.edge === 'a') b.a = Math.min(src, b.b - min);
      else b.b = Math.max(src, b.a + min);
      this.seek(t); // shows the picture at that end
      this.renderBubble();
      this.requestDraw();
    } else if (d.mode === 'edge') {
      const v = alt ? this.snapOut(t) : this.snapQuiet(t);
      if (d.edge === 'a') this.sel.a = v;
      else this.sel.b = v;
      if (this.sel.a > this.sel.b) {
        [this.sel.a, this.sel.b] = [this.sel.b, this.sel.a];
        d.edge = d.edge === 'a' ? 'b' : 'a';
      }
      this.renderSelection();
    } else if (d.mode === 'select') {
      if (!d.moved && Math.abs(x - d.startX) < 4) return;
      d.moved = true;
      const v = alt ? this.snapOut(t) : this.snapQuiet(t);
      this.sel = { a: Math.min(d.anchor, v), b: Math.max(d.anchor, v) };
      this.focus = -1;
      if (this.playing) this.pause();
      this.seek(v);
      this.renderSelection();
    }
  }

  // Dragging to the edge of the visible part scrolls the timeline along, so a
  // selection (or a bar, or the playhead) can go past what is on screen.
  edgeScroll() {
    const EDGE = 36;
    const over = () => {
      const p = this.dragPoint;
      if (!this.drag || !p || this.fitMode) return 0;
      return p.x < EDGE ? p.x - EDGE : p.x > this.viewW - EDGE ? p.x - (this.viewW - EDGE) : 0;
    };
    if (!over()) {
      clearInterval(this.edgeTimer);
      this.edgeTimer = null;
      return;
    }
    if (this.edgeTimer) return;
    this.edgeTimer = setInterval(() => {
      const o = over();
      if (!o) {
        clearInterval(this.edgeTimer);
        this.edgeTimer = null;
        return;
      }
      const before = this.scroller.scrollLeft;
      this.scroller.scrollLeft = before + clamp(o, -EDGE, EDGE) * 0.6;
      if (this.scroller.scrollLeft === before) return;
      this.onScroll();
      this.dragTo(this.dragPoint.x, this.dragPoint.alt);
    }, 30);
  }

  up(e) {
    const d = this.drag;
    if (!d) return;
    this.drag = null;
    this.dragPoint = null;
    clearInterval(this.edgeTimer);
    this.edgeTimer = null;
    try { this.scroller.releasePointerCapture(e.pointerId); } catch { /* released */ }
    if (d.mode === 'fxEdge' || d.mode === 'fxPick' || d.mode === 'fxMove') {
      if (d.moved) {
        if (d.kind === 'zoom') this.zooms.sort((p, q) => p.a - q.a);
        this.pushHistory(d.before);
        this.saveSoon();
      }
      this.renderAll();
      return;
    }
    if (d.mode === 'select' && !d.moved) {
      this.setFxSel(null, null);
      const { x } = this.local(e);
      this.sel = null;
      this.focus = this.seamAt(x);
      // a click on a hesitation (pink) selects it
      const src = this.focus < 0 ? this.srcOf(this.tOf(x)) : null;
      const hit = src != null && (this.fillers || []).find(([a, b]) => src >= a && src <= b);
      if (hit) { this.selectSrc(hit); return; }
      this.seek(this.focus >= 0 ? this.seams[this.focus].o : this.tOf(x));
    } else if (this.sel && this.sel.b - this.sel.a < 1 / this.fps) {
      this.sel = null;
    }
    this.renderAll();
  }

  key(e) {
    if (!this.isOpen) return;
    if (document.querySelector('.backdrop:not([hidden]), .busy:not([hidden])')) return;
    if (e.target.matches && e.target.matches('input[type=text], textarea, select')) return;
    const k = e.key;
    const lower = k.toLowerCase();
    const frame = 1 / this.fps;
    let handled = true;
    // A focused button would also "click" on Space; the editor owns that key.
    if (e.target instanceof HTMLButtonElement) e.target.blur();
    if (k === ' ') this.togglePlay();
    else if (!(e.ctrlKey || e.metaKey) && lower === 'l') this.shuttleForward();
    else if (!(e.ctrlKey || e.metaKey) && lower === 'k') { this.pause(); this.setSpeed(0, false); }
    else if (!(e.ctrlKey || e.metaKey) && lower === 'j') this.shuttleBack();
    else if (k === 'ArrowLeft') this.seek(this.t - (e.shiftKey ? 5 : 1));
    else if (k === 'ArrowRight') this.seek(this.t + (e.shiftKey ? 5 : 1));
    else if (k === ',') this.seek(this.t - frame);
    else if (k === '.') this.seek(this.t + frame);
    else if (k === 'ArrowUp') this.gotoSeam(-1);
    else if (k === 'ArrowDown') this.gotoSeam(1);
    else if (!(e.ctrlKey || e.metaKey) && lower === 'p') this.previewCut();
    else if (k === '?' || k === 'F1') this.toggleKeys();
    else if (k === 'Home') this.seek(0);
    else if (k === 'End') this.seek(this.outDur);
    else if (k === 'Delete' || k === 'Backspace') this.removeKey();
    else if ((e.ctrlKey || e.metaKey) && lower === 'z' && !e.shiftKey) this.undo();
    else if ((e.ctrlKey || e.metaKey) && (lower === 'y' || (lower === 'z' && e.shiftKey))) this.redo();
    else if (!(e.ctrlKey || e.metaKey) && lower === 'q') this.removeBefore();
    else if (!(e.ctrlKey || e.metaKey) && lower === 'w') this.removeAfter();
    else if (!(e.ctrlKey || e.metaKey) && lower === 't') this.transitionAtPlayhead();
    else if (!(e.ctrlKey || e.metaKey) && lower === 'm') this.addMarker();
    else if (!(e.ctrlKey || e.metaKey) && lower === 'n') this.gotoNext(e.shiftKey ? -1 : 1);
    else if (!(e.ctrlKey || e.metaKey) && lower === 'x') this.dismissFiller();
    else if (!(e.ctrlKey || e.metaKey) && e.shiftKey && lower === 'z') {
      if (this.zoomDrawing) { this.endZoomDraw(); this.renderZoomBox(); } else this.startZoomDraw();
    } else if (!(e.ctrlKey || e.metaKey) && lower === 'b') {
      if (this.blurDrawing) { this.endBlurDraw(); this.renderBlurs(true); } else this.startBlurDraw();
    }
    else if (!(e.ctrlKey || e.metaKey) && (k === '+' || k === '=')) this.zoomAt(1.6, this.xOf(this.t));
    else if (!(e.ctrlKey || e.metaKey) && k === '-') this.zoomAt(1 / 1.6, this.xOf(this.t));
    else if (!(e.ctrlKey || e.metaKey) && k === '0') this.setPps(this.fitPps(), 0);
    else if (!(e.ctrlKey || e.metaKey) && lower === 'z' && this.sel) this.zoomToSel();
    else if (k === 'Enter' && this.seams[this.focus]) { this.seek(Math.max(0, this.seams[this.focus].o - 2)); this.play(); }
    else if (!(e.ctrlKey || e.metaKey) && lower === 'i') this.markSel('a');
    else if (!(e.ctrlKey || e.metaKey) && lower === 'o') this.markSel('b');
    else if (k === 'Escape') {
      if (this.blurDrawing) { this.endBlurDraw(); this.renderBlurs(true); }
      else if (this.zoomDrawing) { this.endZoomDraw(); this.renderZoomBox(); }
      else if (this.blurSel || this.zoomSel) { this.setFxSel(null, null); this.renderAll(); }
      else if (!this.pop.hidden || !this.syncPop.hidden || !this.fillerPop.hidden || !this.keysPop.hidden) this.closePops();
      else { this.sel = null; this.focus = -1; this.renderAll(); }
    } else handled = false;
    if (handled) {
      e.preventDefault();
      e.stopImmediatePropagation();
    }
  }

  // Del: what is selected goes (a stretch, a blur, a zoom); on a cut, it comes back.
  removeKey() {
    if (this.sel) this.removeSelection();
    else if (this.blurSel) this.deleteBlur(this.blurSel);
    else if (this.zoomSel) this.deleteZoom(this.zoomSel);
    else if (this.focus >= 0) this.restoreSeam(this.seams[this.focus]);
  }

  toggleZoomDraw() {
    if (this.zoomDrawing) {
      this.endZoomDraw();
      this.renderZoomBox();
    } else this.startZoomDraw();
  }

  // ---------------------------------------------------------------- controller (a dial and a few buttons)
  // An Ulanzi Dial or the like: the dial moves the playhead like a jog wheel,
  // pressed it plays, pressed and turned it zooms the timeline; a button held
  // while turning selects, another goes over marks and cuts.

  // How far one click of the dial goes: turned slowly, a frame; faster, more.
  // Judged by how many clicks came in the last moments, not by the gap since
  // the last one (two clicks now and then arrive together).
  dialStep() {
    const now = performance.now();
    this.dialTicks = (this.dialTicks || []).filter((t) => now - t < 400);
    this.dialTicks.push(now);
    const n = this.dialTicks.length;
    return n >= 8 ? 0.5 : n >= 5 ? 0.2 : n >= 3 ? 3 / this.fps : 1 / this.fps;
  }

  // Keeps a moment in view when the timeline is zoomed in.
  reveal(o) {
    if (this.fitMode || (this.xOf(o) >= 30 && this.xOf(o) <= this.viewW - 30)) return;
    this.scroller.scrollLeft = Math.max(0, o * this.pps - this.viewW / 2);
    this.onScroll();
  }

  control(name, dir) {
    if (!this.p || !this.outDur) return;
    if (name === 'dial:right' || name === 'dial:left') {
      // with a zoom selected the dial sets its size, as it does while recording
      if (this.zoomSel && !this.playing && this.zooms.some((z) => z.id === this.zoomSel)) {
        this.dialScale(dir);
        return;
      }
      const step = this.dialStep();
      if (this.playing) this.pause();
      this.seek(this.snapOut(this.t + dir * step));
      this.reveal(this.t);
    } else if (name === 'dial:press') {
      if (this.playing || this.reverseTimer) this.pause();
      else if (this.blurDrawing || this.zoomDrawing) {
        this.endBlurDraw();
        this.endZoomDraw();
        this.renderAll();
      } else if (this.zoomSel || this.blurSel) {
        this.setFxSel(null, null); // done with it: the dial moves the playhead again
        this.renderAll();
      } else if (this.sel) this.previewCut();
      else this.play();
    } else if (name === 'dial:hold-right' || name === 'dial:hold-left') {
      const x = this.xOf(this.t);
      this.zoomAt(dir > 0 ? 1.3 : 1 / 1.3, x >= 0 && x <= this.viewW ? x : this.viewW / 2);
    } else if (name.startsWith('ctl:a-')) {
      this.dialSelect(dir);
    } else if (name.startsWith('ctl:b-')) {
      const now = performance.now();
      if (now - (this.reviewAt || 0) < 160) return; // one step per click, however fast it turns
      this.reviewAt = now;
      if (this.reviewItems().length) this.gotoNext(dir);
      else this.gotoSeam(dir);
    } else if (name === 'ctl:c') {
      this.removeKey();
    } else if (name === 'ctl:d') {
      this.undo();
    }
  }

  // A button held and the dial turned: a selection grows from where the
  // playhead is, one end staying put (or the end of one made with the mouse moves).
  dialSelect(dir) {
    const step = this.dialStep();
    if (this.playing) this.pause();
    const s = this.sel;
    let k = this.dialSel;
    if (!k || (s ? k.a !== s.a || k.b !== s.b : Math.abs(k.at - this.t) > 1e-3)) {
      const t = this.snapOut(this.t);
      k = s ? { anchor: s.a, at: s.b } : { anchor: t, at: t };
    }
    k.at = clamp(this.snapOut(k.at + dir * step), 0, this.outDur);
    const a = Math.min(k.anchor, k.at);
    const b = Math.max(k.anchor, k.at);
    this.sel = b - a >= 1 / this.fps ? { a, b } : null;
    k.a = a;
    k.b = b;
    this.dialSel = k;
    this.focus = -1;
    this.setFxSel(null, null);
    this.seek(k.at);
    this.reveal(k.at);
    this.renderAll();
  }

  // The dial on a selected zoom: its size, one undo step for each turn.
  dialScale(dir) {
    const z = this.zooms.find((x) => x.id === this.zoomSel);
    if (!z) return;
    const now = performance.now();
    if (now - (this.dialScaleAt || 0) > 1200) this.pushHistory(this.snapshot());
    this.dialScaleAt = now;
    this.scaleZoomBy(z, { ...z }, clamp(z.z + dir * 0.05, ZOOM_MIN, ZOOM_MAX) / z.z);
    try { localStorage.setItem('zoom-scale', String(z.z)); } catch { /* private */ }
    this.saveSoon();
    this.renderAll();
  }

  zoomToSel() {
    const len = this.sel.b - this.sel.a;
    const pps = clamp((this.viewW * 0.8) / Math.max(len, 0.2), this.fitPps(), MAX_PPS);
    this.setPps(pps, Math.max(0, (this.sel.a - len * 0.125) * pps));
  }

  markSel(edge) {
    const t = this.snapOut(this.t);
    if (!this.sel) this.sel = edge === 'a' ? { a: t, b: this.outDur } : { a: 0, b: t };
    else this.sel[edge] = t;
    if (this.sel.a > this.sel.b) [this.sel.a, this.sel.b] = [this.sel.b, this.sel.a];
    this.focus = -1;
    this.renderAll();
  }

  sheetImg(i) {
    if (!this.sheetImgs[i]) {
      const img = new Image();
      img.onload = () => {
        this.requestDraw();
        if (this.hover) this.showThumb(this.hover.x, this.hover.t);
      };
      img.src = this.thumbs.sheets[i];
      this.sheetImgs[i] = img;
    }
    return this.sheetImgs[i];
  }

  showThumb(x, t) {
    if (!this.outDur) return;
    const box = this.hoverBox;
    box.hidden = false;
    const w = 168;
    box.style.left = `${clamp(x - w / 2, 0, this.viewW - w)}px`;
    const src = this.srcOf(t);
    $('#cut-hover-time').textContent = src == null ? `${fmt(t)} · transição` : fmt(t);
    const cv = this.thumbCanvas;
    const g = cv.getContext('2d');
    const th = this.thumbs;
    g.fillStyle = '#16191f';
    g.fillRect(0, 0, cv.width, cv.height);
    if (src == null || !th || !th.sheets.length) return;
    const idx = Math.min(Math.floor(this.vt(src) / th.interval), th.sheets.length * 100 - 1);
    const sheet = Math.floor(idx / 100);
    const cell = idx % 100;
    const img = this.sheetImg(sheet);
    if (!img.complete) return; // drawn again when it loads
    const k = Math.min(cv.width / th.w, cv.height / th.h);
    const dw = th.w * k;
    const dh = th.h * k;
    g.drawImage(img, (cell % 10) * th.w, Math.floor(cell / 10) * th.h, th.w, th.h, (cv.width - dw) / 2, (cv.height - dh) / 2, dw, dh);
  }

  // ---------------------------------------------------------------- actions

  title() {
    return $('#cut-title-input').value.trim().slice(0, 180) || this.p.title || 'Aula';
  }

  exportSeq() {
    return this.seq.map((it) => (it.t === 's'
      ? { t: 's', a: Number(it.a.toFixed(4)), b: Number(it.b.toFixed(4)) }
      : { t: 'x' }));
  }

  async exportNow() {
    this.endBlurDraw();
    this.endZoomDraw();
    const zooms = await this.exportZooms().catch(() => []);
    if (this.blurs.length && (this.p.tracks || []).some((t) => t.key === 'screen')) {
      this.toast('Atenção: o desfoque vale para o vídeo final. O arquivo separado da tela sai sem desfoque.', 'info', 9000);
    }
    this.releaseMedia();
    const ok = await this.onExport(this.p, {
      seq: this.exportSeq(),
      removed: this.removed,
      inserts: this.inserts,
      audioDelay: this.audioDelay,
      markers: this.markers,
      blurs: this.blurs.map(({ id, a, b, x, y, w, h }) => ({ id, a, b, x, y, w, h })),
      zooms,
      title: this.title(),
      intro: this.useIntro ? this.intro : null,
      transition: this.seq.some((it) => it.t === 'x') ? this.trans : null,
    });
    if (!ok && this.isOpen) this.restoreMedia();
  }

  async leave() {
    // Recordings keep their edits as a draft: nothing to lose, no question asked.
    if (this.p.folder) {
      await this.api.saveProject(this.p.folder, { removed: this.removed, inserts: this.inserts, audioDelay: this.audioDelay, markers: this.markers, blurs: this.blurs, zooms: this.zooms, title: this.title() }).catch(() => {});
      this.close();
      this.onClose('draft');
      return;
    }
    const ok = await this.confirm({
      title: 'Sair sem exportar?',
      text: 'Os cortes serão perdidos. O vídeo original continua intacto.',
      ok: 'Sair sem exportar',
      cancel: 'Continuar editando',
    });
    if (!ok) return;
    this.close();
    this.onClose('left');
  }

  async discard() {
    const ok = await this.confirm({
      title: 'Descartar esta gravação?',
      text: 'Os arquivos vão para a Lixeira.',
      ok: 'Descartar',
      cancel: 'Cancelar',
      danger: true,
    });
    if (!ok) return;
    const { path: file, folder } = this.p;
    this.close();
    if (folder) await this.api.gallery.trash({ kind: 'project', folder }).catch(() => {});
    else await this.api.trash(file).catch(() => {});
    this.onClose('discarded');
  }

  // ---------------------------------------------------------------- blurred areas
  // A box over the video (a password, an API key) hidden for a stretch of
  // time. Drawn on the picture; its time is found on its own (while that part
  // of the screen stays the same) or taken from the selection; adjusted on the
  // blue lane of the timeline. Times are source times, like the cuts.

  startBlurDraw() {
    if (!this.p) return;
    if (this.srcOf(this.t) == null) {
      this.toast('Pare a agulha num trecho da aula (fora da transição) para desenhar o desfoque.', 'info', 5000);
      return;
    }
    this.pause();
    this.closePops();
    this.blurDrawing = true;
    this.blurLayer.classList.add('drawing');
    this.blurFlag.hidden = false;
    $('#cut-blur').classList.add('active');
  }

  endBlurDraw() {
    this.blurDrawing = false;
    this.blurLayer.classList.remove('drawing');
    this.blurFlag.hidden = true;
    $('#cut-blur').classList.remove('active');
  }

  // Output spans of a blur (it may run across cuts).
  blurOut(b) {
    const out = [];
    for (const it of this.seq) {
      if (it.t !== 's') continue;
      const a = Math.max(b.a, it.a);
      const z = Math.min(b.b, it.b);
      if (z > a) out.push([it.o0 + (a - it.a), it.o0 + (z - it.a)]);
    }
    return out;
  }

  // Effect lanes under the filmstrip: zoom (green) and blur (blue), each
  // there only when it has something.
  lanes() {
    let y = RULER + 2 + (this.thumbs && this.thumbs.sheets.length ? STRIP : 0);
    const out = [];
    if (this.zooms.length) { out.push({ kind: 'zoom', y }); y += LANE; }
    if (this.blurs.length) { out.push({ kind: 'blur', y }); y += LANE; }
    return out;
  }

  laneAt(y) {
    return this.lanes().find((l) => y >= l.y && y < l.y + LANE) || null;
  }

  fxList(kind) {
    return kind === 'zoom' ? this.zooms : this.blurs;
  }

  fxSelected(kind) {
    return kind === 'zoom' ? this.zoomSel : this.blurSel;
  }

  setFxSel(kind, id) {
    this.blurSel = kind === 'blur' ? id : null;
    this.zoomSel = kind === 'zoom' ? id : null;
  }

  // What a lane bar covers: a zoom ends early if the layout changes.
  fxSpan(kind, e) {
    return kind === 'zoom' ? { a: e.a, b: this.zoomEnd(e) } : e;
  }

  // The effect under x on a lane, and whether an end of it is grabbed.
  fxHit(kind, x) {
    const t = this.tOf(x);
    for (const e of [...this.fxList(kind)].reverse()) {
      const spans = this.blurOut(this.fxSpan(kind, e));
      if (!spans.length) continue;
      if (Math.abs(x - this.xOf(spans[0][0])) < 6) return { e, edge: 'a' };
      if (Math.abs(x - this.xOf(spans[spans.length - 1][1])) < 6) return { e, edge: 'b' };
      if (spans.some(([o0, o1]) => t >= o0 && t <= o1)) return { e, edge: null };
    }
    return null;
  }

  selectFx(kind, id, show = true) {
    this.setFxSel(kind, id);
    this.sel = null;
    this.focus = -1;
    const e = this.fxList(kind).find((x) => x.id === id);
    const src = this.srcOf(this.t);
    if (e && show) {
      const span = this.fxSpan(kind, e);
      if (src == null || src < span.a || src > span.b) {
        const spans = this.blurOut(span);
        // a zoom is shown where it is fully in, past its ramp
        if (spans.length) this.seek(spans[0][0] + (kind === 'zoom' ? Math.min(0.6, (spans[0][1] - spans[0][0]) / 2) : 1 / this.fps));
      }
    }
    this.renderAll();
  }

  selectBlur(id, show = true) {
    this.selectFx('blur', id, show);
  }

  deleteBlur(id) {
    if (!this.blurs.some((b) => b.id === id)) return;
    this.pushHistory(this.snapshot());
    this.blurs = this.blurs.filter((b) => b.id !== id);
    this.blurSel = null;
    this.saveSoon();
    this.renderAll();
    this.toast('Desfoque removido. Ctrl+Z desfaz.', 'ok', 2500);
  }

  async addBlur(rect) {
    const src = this.srcOf(this.t);
    if (src == null) return;
    const r4 = (v) => Math.round(v * 10000) / 10000;
    let a = null;
    let b = null;
    if (this.sel) {
      a = this.srcOf(this.sel.a);
      b = this.srcOf(Math.max(this.sel.a, this.sel.b - 1e-3));
    }
    const fromSel = a != null && b != null && b > a;
    if (!fromSel) {
      a = Math.max(0, src - 0.5);
      b = Math.min(this.duration, src + 5);
    }
    const blur = { id: `d${Date.now().toString(36)}`, a, b, x: r4(rect.x), y: r4(rect.y), w: r4(rect.w), h: r4(rect.h) };
    this.pushHistory(this.snapshot());
    this.blurs = [...this.blurs, blur];
    this.blurSel = blur.id;
    this.sel = null;
    this.focus = -1;
    this.saveSoon();
    this.renderAll();
    if (fromSel) {
      this.toast(`Área desfocada durante o trecho selecionado (${fmtLen(b - a)}).`, 'ok', 4000);
      return;
    }
    await this.autoBlurSpan(blur.id, src, false);
  }

  // Stretches a blur over the time that part of the screen stays as it is
  // at `src` (when the key shows up and when it goes away).
  async autoBlurSpan(id, src, undoable = true) {
    const project = this.p;
    const blur = this.blurs.find((x) => x.id === id);
    if (!blur) return;
    const at = src != null && src >= blur.a && src <= blur.b ? src : (blur.a + blur.b) / 2;
    const before = [blur.a, blur.b];
    this.toast('Procurando quando essa área aparece e muda na tela…', 'info', 2500);
    const r = await this.api.media.regionSpan({
      file: project.path, preview: project.preview || null, t: this.vt(at), duration: this.duration + this.vOff,
      rect: { x: blur.x, y: blur.y, w: blur.w, h: blur.h },
    }).catch(() => null);
    if (this.p !== project) return;
    const cur = this.blurs.find((x) => x.id === id);
    if (!cur || cur.a !== before[0] || cur.b !== before[1]) return; // gone or changed meanwhile
    if (!r) {
      this.toast(`Não consegui medir sozinho: o desfoque ficou com ${fmtLen(cur.b - cur.a)}. Ajuste as pontas na faixa azul da linha do tempo.`, 'info', 7000);
      return;
    }
    if (undoable) this.pushHistory(this.snapshot());
    cur.a = clamp(r.a - this.vOff, 0, this.duration);
    cur.b = clamp(r.b - this.vOff, cur.a + 0.2, this.duration);
    this.saveSoon();
    this.renderAll();
    this.toast(`Desfoque por ${fmtLen(cur.b - cur.a)}: enquanto essa área fica igual na tela. Ajuste as pontas na faixa azul se precisar.`, 'ok', 6500);
  }

  blurPoint(e) {
    const r = this.blurLayer.getBoundingClientRect();
    return { x: clamp((e.clientX - r.left) / r.width, 0, 1), y: clamp((e.clientY - r.top) / r.height, 0, 1) };
  }

  blurDown(e) {
    if (e.button !== 0) return;
    const p = this.blurPoint(e);
    if (this.blurDrawing) {
      this.blurDrag = { mode: 'draw', x0: p.x, y0: p.y, rect: { x: p.x, y: p.y, w: 0, h: 0 } };
    } else {
      const box = e.target.closest('[data-blur]');
      const b = box && this.blurs.find((x) => x.id === box.dataset.blur);
      if (!b) return;
      if (this.blurSel !== b.id) this.selectBlur(b.id, false);
      const handle = e.target.dataset.h;
      this.blurDrag = { mode: handle ? 'resize' : 'move', handle, id: b.id, p0: p, orig: { ...b }, before: this.snapshot(), moved: false };
    }
    this.blurLayer.classList.add('dragging');
    try { this.blurLayer.setPointerCapture(e.pointerId); } catch { /* not a live pointer */ }
    e.preventDefault();
    e.stopPropagation();
  }

  blurMove(e) {
    const d = this.blurDrag;
    if (!d) return;
    const p = this.blurPoint(e);
    if (d.mode === 'draw') {
      d.rect = { x: Math.min(d.x0, p.x), y: Math.min(d.y0, p.y), w: Math.abs(p.x - d.x0), h: Math.abs(p.y - d.y0) };
      this.renderBlurs(true);
      return;
    }
    const b = this.blurs.find((x) => x.id === d.id);
    if (!b) return;
    const dx = p.x - d.p0.x;
    const dy = p.y - d.p0.y;
    if (!d.moved && Math.abs(dx) + Math.abs(dy) < 0.004) return;
    d.moved = true;
    const o = d.orig;
    if (d.mode === 'move') {
      b.x = clamp(o.x + dx, 0, 1 - o.w);
      b.y = clamp(o.y + dy, 0, 1 - o.h);
    } else {
      let x0 = o.x;
      let y0 = o.y;
      let x1 = o.x + o.w;
      let y1 = o.y + o.h;
      if (d.handle.includes('w')) x0 = clamp(x0 + dx, 0, x1 - 0.01); else x1 = clamp(x1 + dx, x0 + 0.01, 1);
      if (d.handle.includes('n')) y0 = clamp(y0 + dy, 0, y1 - 0.01); else y1 = clamp(y1 + dy, y0 + 0.01, 1);
      Object.assign(b, { x: x0, y: y0, w: x1 - x0, h: y1 - y0 });
    }
    this.renderBlurs(true);
  }

  blurUp(e) {
    const d = this.blurDrag;
    if (!d) return;
    this.blurDrag = null;
    this.blurLayer.classList.remove('dragging');
    try { this.blurLayer.releasePointerCapture(e.pointerId); } catch { /* released */ }
    if (d.mode === 'draw') {
      this.endBlurDraw();
      if (d.rect.w < 0.01 || d.rect.h < 0.01) {
        this.renderBlurs(true);
        return;
      }
      this.addBlur(d.rect);
      return;
    }
    if (d.moved) {
      const b = this.blurs.find((x) => x.id === d.id);
      if (b) for (const k of ['x', 'y', 'w', 'h']) b[k] = Math.round(b[k] * 10000) / 10000;
      this.pushHistory(d.before);
      this.saveSoon();
      this.renderAll();
    }
  }

  // The boxes on the picture: those on at the playhead (and the one being drawn).
  renderBlurs(force = false) {
    if (!this.p) return;
    const src = this.srcOf(this.t);
    const on = src == null ? [] : this.blurs.filter((b) => src >= b.a && src <= b.b);
    const d = this.blurDrag;
    const sig = `${on.map((b) => `${b.id}:${b.x},${b.y},${b.w},${b.h}`).join('|')}#${this.blurSel}`;
    if (!force && sig === this.blurSig) return;
    this.blurSig = sig;
    const H = this.blurLayer.clientHeight || 400;
    const pos = (r) => `left:${r.x * 100}%;top:${r.y * 100}%;width:${r.w * 100}%;height:${r.h * 100}%`;
    this.blurLayer.innerHTML = on.map((b) => `
      <div class="blur-box${b.id === this.blurSel ? ' sel' : ''}" data-blur="${b.id}" title="Área desfocada: arraste para mover; Del remove" style="${pos(b)};--r:${Math.round(clamp(b.h * H * 0.35, 6, 24))}px">
        <i class="h nw" data-h="nw"></i><i class="h ne" data-h="ne"></i><i class="h sw" data-h="sw"></i><i class="h se" data-h="se"></i>
      </div>`).join('')
      + (d && d.mode === 'draw' ? `<div class="blur-box drawing" style="${pos(d.rect)};--r:${Math.round(clamp(d.rect.h * H * 0.35, 6, 24))}px"></div>` : '');
  }

  // ---------------------------------------------------------------- zoom (screen part only)
  // A zoom brings a spot of the screen closer for a stretch of time, easing in
  // and out. It is applied to the screen layer only: the layout that was on
  // (logged while recording) says where the screen is and where the camera
  // sits on top of it, so the camera stays as it is. Without that log (an
  // older recording or a video file), the whole picture is zoomed.

  stageAt(src) {
    if (!this.scenes) {
      return { order: ['screen'], screen: { x: 0, y: 0, w: this.W, h: this.H, r: 0, bw: 0, v: 1 }, camera: null, logo: null };
    }
    let st = this.scenes[0];
    for (const s of this.scenes) {
      if (s.t <= src + 0.01) st = s;
      else break;
    }
    return st;
  }

  // The screen's rectangle inside the picture (null when it is not shown).
  zoomRegion(st) {
    const s = st && st.screen;
    if (!s || !s.v) return null;
    const x = Math.max(0, s.x);
    const y = Math.max(0, s.y);
    const w = Math.min(this.W, s.x + s.w) - x;
    const h = Math.min(this.H, s.y + s.h) - y;
    return w > 16 && h > 16 ? { x, y, w, h } : null;
  }

  // What a zoom at `src` works on: the screen part, read from the screen
  // recording (sharper, and the camera stays out of it), or - without that
  // recording - the whole picture (null: the layout shows no screen there).
  zoomGeo(src) {
    const st = this.stageAt(src);
    if (this.scenes && st.screen && !st.screen.v) return null;
    if (this.zoomSource && this.scenes && st.src && st.src.fw) {
      const rect = this.zoomRegion(st);
      if (rect) return { mode: 'screen', st, rect };
    }
    const W = this.W;
    const H = this.H;
    return {
      mode: 'full',
      st: { order: ['screen'], screen: { x: 0, y: 0, w: W, h: H, r: 0, bw: 0, v: 1 }, camera: null, logo: null },
      rect: { x: 0, y: 0, w: W, h: H },
    };
  }

  // The screen recording's frame for the screen layer: the part of the
  // recording (selected area, turned, mirrored, framed) that fills the layer.
  screenFraming(src) {
    const s = src;
    const crop = s.crop || { x: 0, y: 0, w: 1, h: 1 };
    const even = (v) => Math.max(2, Math.round(v / 2) * 2);
    const ow = even(s.fw * crop.w);
    const oh = even(s.fh * crop.h);
    const ox = Math.min(s.fw - ow, even(s.fw * crop.x));
    const oy = Math.min(s.fh - oh, even(s.fh * crop.y));
    const sw = s.turn % 180 ? oh : ow;
    const sh = s.turn % 180 ? ow : oh;
    const sc = Math.max(s.lw / sw, s.lh / sh) * Math.max(1, s.lz);
    const vw = s.lw / sc;
    const vh = s.lh / sc;
    const sx = sw / 2 + clamp(s.px, -1, 1) * (sw - vw) / 2 - vw / 2;
    const sy = sh / 2 + clamp(s.py, -1, 1) * (sh - vh) / 2 - vh / 2;
    return { ox, oy, ow, oh, sw, sh, sx, sy, q: vw / s.lw };
  }

  // A zoom stops where the layout changes.
  zoomEnd(z) {
    const next = this.scenes ? this.scenes.find((s) => s.t > z.a + 0.05) : null;
    return Math.min(z.b, next ? next.t : Infinity, this.duration);
  }

  zoomView(z, r) {
    const w = r.w / z.z;
    const h = r.h / z.z;
    return {
      x: clamp(z.cx * this.W - w / 2, r.x, r.x + r.w - w),
      y: clamp(z.cy * this.H - h / 2, r.y, r.y + r.h - h),
      w,
      h,
    };
  }

  // The area a zoom shows at `src`: the one it started with, then each change
  // made with the dial while recording (more or less zoom, somewhere else),
  // easing in from its moment on. Changes close together add up into one
  // continuous movement.
  zoomViewAt(z, r, src) {
    const v = this.zoomView(z, r);
    if (!z.keys || !z.keys.length || src == null) return v;
    const out = { ...v };
    let prev = v;
    for (const k of z.keys) {
      if (src <= k.t) break;
      const kv = this.zoomView(k, r);
      const e = smooth(clamp((src - k.t) / ZOOM_KEY_T, 0, 1));
      for (const f of ['x', 'y', 'w', 'h']) out[f] += (kv[f] - prev[f]) * e;
      prev = kv;
    }
    return out;
  }

  // A zoom moved as a whole: where it starts and every change after it.
  shiftZoom(z, from, rect, dx, dy) {
    const move = (s) => {
      const b = this.zoomView(s, rect);
      return {
        cx: (clamp(b.x + dx, rect.x, rect.x + rect.w - b.w) + b.w / 2) / this.W,
        cy: (clamp(b.y + dy, rect.y, rect.y + rect.h - b.h) + b.h / 2) / this.H,
      };
    };
    Object.assign(z, move(from));
    z.keys = (from.keys || []).map((k) => ({ ...k, ...move(k) }));
  }

  // More or less zoom for all of it, by the same proportion.
  scaleZoomBy(z, from, factor) {
    const fit = (v) => Math.round(clamp(v * factor, ZOOM_MIN, ZOOM_MAX) * 100) / 100;
    z.z = fit(from.z);
    z.keys = (from.keys || []).map((k) => ({ ...k, z: fit(k.z) }));
  }

  // The movement recorded with the dial is taken off: the zoom stays as it ended.
  flattenZoom(id) {
    const z = this.zooms.find((x) => x.id === id);
    if (!z || !(z.keys || []).length) return;
    this.pushHistory(this.snapshot());
    const last = z.keys[z.keys.length - 1];
    Object.assign(z, { cx: last.cx, cy: last.cy, z: last.z, keys: [] });
    this.saveSoon();
    this.renderAll();
    this.toast('Zoom fixo, do tamanho e no lugar em que terminou. Ctrl+Z traz o movimento de volta.', 'ok', 4000);
  }

  camAbove(st) {
    const cam = st.camera;
    if (!cam || !cam.v) return null;
    const o = st.order || [];
    return o.indexOf('camera') > o.indexOf('screen') ? cam : null;
  }

  // The zoom on at `src`, how far in it is (0..1, eased) and its geometry.
  // (Named apart from zoomAt(), which zooms the timeline: sharing the name
  // took the timeline zoom away.)
  zoomEffectAt(src) {
    for (const z of this.zooms) {
      const end = this.zoomEnd(z);
      if (src < z.a || src >= end) continue;
      const geo = this.zoomGeo(z.a);
      if (!geo) return null;
      const ramp = Math.min(0.5, (end - z.a) / 3);
      const e = smooth(clamp(Math.min((src - z.a) / ramp, (end - src) / ramp), 0, 1));
      return { z, e, ...geo, view: this.zoomViewAt(z, geo.rect, src) };
    }
    return null;
  }

  // Keeps the screen recording on the same moment as the picture.
  syncZoomVideo(hit) {
    const zv = this.zoomVideo;
    if (!this.zoomSource || !zv.src) return;
    const v = this.active;
    if (!hit || hit.mode !== 'screen' || !v) {
      if (!zv.paused) zv.pause();
      return;
    }
    const target = v.currentTime;
    if (!this.playing) {
      if (!zv.paused) zv.pause();
      if (Math.abs(zv.currentTime - target) > 0.02 && !zv.seeking) zv.currentTime = target;
      return;
    }
    const rate = v.playbackRate || 1;
    const drift = zv.currentTime - target;
    if (Math.abs(drift) > 0.25 || zv.paused) {
      zv.currentTime = target;
      zv.playbackRate = rate;
      zv.play().catch(() => {});
    } else {
      zv.playbackRate = rate * (1 - clamp(drift * 2, -0.1, 0.1));
    }
  }

  clearZoomCanvas() {
    const cv = this.zoomCanvas;
    if (!cv || !cv.dataset.on) return;
    cv.getContext('2d').clearRect(0, 0, cv.width, cv.height);
    delete cv.dataset.on;
  }

  // Draws the zoomed screen over the video, the camera left as it is (with
  // its shadow drawn again over the zoomed part).
  renderZoom() {
    if (!this.p || !this.zooms.length) { this.clearZoomCanvas(); return; }
    const src = this.srcOf(this.t);
    const hit = src == null ? null : this.zoomEffectAt(src);
    const editing = hit && this.zoomSel === hit.z.id && !this.playing;
    const v = this.active;
    this.syncZoomVideo(hit && !editing ? hit : null);
    if (!hit || editing || hit.e <= 0.001 || !v || !v.videoWidth) { this.clearZoomCanvas(); return; }
    const zv = this.zoomVideo;
    if (hit.mode === 'screen' && !(zv.videoWidth && zv.readyState >= 2)) return; // still loading
    const cv = this.zoomCanvas;
    const box = cv.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    const cw = Math.max(1, Math.round(box.width * dpr));
    const ch = Math.max(1, Math.round(box.height * dpr));
    if (cv.width !== cw || cv.height !== ch) { cv.width = cw; cv.height = ch; }
    const k = cw / this.W;
    const kv = v.videoWidth / this.W;
    const { rect: r, view: t, st, e } = hit;
    const cur = { x: r.x + (t.x - r.x) * e, y: r.y + (t.y - r.y) * e, w: r.w + (t.w - r.w) * e, h: r.h + (t.h - r.h) * e };
    const g = cv.getContext('2d');
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.clearRect(0, 0, cw, ch);
    g.save();
    const s = st.screen;
    const bw = s.bw || 0;
    const inner = new Path2D();
    inner.roundRect((s.x + bw) * k, (s.y + bw) * k, Math.max(1, s.w - 2 * bw) * k, Math.max(1, s.h - 2 * bw) * k, Math.max(0, (s.r || 0) - bw) * k);
    g.clip(inner);
    if (hit.mode === 'screen') {
      // the recording's pixels, through the same selection/turn/mirror/framing
      // as the screen layer: visual coords map onto the picture by `sc`
      const f = this.screenFraming(st.src);
      const vx = f.sx + (cur.x - st.src.lx) * f.q;
      const vy = f.sy + (cur.y - st.src.ly) * f.q;
      const sc = (r.w / (cur.w * f.q)) * k;
      g.setTransform(sc, 0, 0, sc, r.x * k - vx * sc, r.y * k - vy * sc);
      if (st.src.flip) g.transform(-1, 0, 0, 1, f.sw, 0);
      const t = st.src.turn;
      if (t === 90) g.transform(0, 1, -1, 0, f.oh, 0);
      else if (t === 180) g.transform(-1, 0, 0, -1, f.ow, f.oh);
      else if (t === 270) g.transform(0, -1, 1, 0, 0, f.ow);
      const kx = zv.videoWidth / st.src.fw;
      const ky = zv.videoHeight / st.src.fh;
      g.drawImage(zv, f.ox * kx, f.oy * ky, f.ow * kx, f.oh * ky, 0, 0, f.ow, f.oh);
      g.setTransform(1, 0, 0, 1, 0, 0);
    } else {
      g.drawImage(v, cur.x * kv, cur.y * kv, cur.w * kv, cur.h * kv, r.x * k, r.y * k, r.w * k, r.h * k);
    }
    const cam = this.camAbove(st);
    if (cam) {
      const cp = new Path2D();
      cp.roundRect(cam.x * k, cam.y * k, cam.w * k, cam.h * k, Math.min(cam.r || 0, cam.w / 2, cam.h / 2) * k);
      if (cam.sh) {
        g.save();
        g.shadowColor = 'rgba(0,0,0,0.55)';
        g.shadowBlur = 50 * k;
        g.shadowOffsetY = 18 * k;
        g.fillStyle = '#000';
        g.fill(cp);
        g.restore();
      }
      g.globalCompositeOperation = 'destination-out';
      g.fill(cp);
    }
    if (st.logo) {
      g.globalCompositeOperation = 'destination-out';
      g.fillRect(st.logo.x * k, st.logo.y * k, st.logo.w * k, st.logo.h * k);
    }
    g.restore();
    cv.dataset.on = '1';
  }

  // The selected zoom's box over the picture (the area that will fill the
  // screen), and the screen's frame around it.
  renderZoomBox() {
    const layer = this.zoomLayer;
    if (!layer || !this.p) return;
    const d = this.zoomDrag;
    const pct = (x, W) => `${(x / W) * 100}%`;
    const place = (r) => `left:${pct(r.x, this.W)};top:${pct(r.y, this.H)};width:${pct(r.w, this.W)};height:${pct(r.h, this.H)}`;
    let html = '';
    if (d && d.mode === 'draw' && d.rect) {
      html = `<div class="zoom-stage" style="${place(d.region)}"></div><div class="zoom-box drawing" style="${place(d.rect)}"></div>`;
    } else if (this.zoomSel && !this.playing) {
      const z = this.zooms.find((x) => x.id === this.zoomSel);
      const src = this.srcOf(this.t);
      if (z && src != null && src >= z.a && src <= this.zoomEnd(z)) {
        const geo = this.zoomGeo(z.a);
        const rect = geo && geo.rect;
        if (rect) {
          const v = this.zoomViewAt(z, rect, src); // as it is at the playhead
          html = `<div class="zoom-stage" style="${place(rect)}"></div>
            <div class="zoom-box" data-zoom="${z.id}" style="${place(v)}" title="Arraste para mover; puxe um canto para mudar o zoom">
              <span class="zl">Zoom ${Math.round((rect.w / v.w) * 100)}%</span>
              <i class="h nw" data-h="nw"></i><i class="h ne" data-h="ne"></i><i class="h sw" data-h="sw"></i><i class="h se" data-h="se"></i>
            </div>`;
        }
      }
    }
    if (layer.dataset.html !== html) {
      layer.innerHTML = html;
      layer.dataset.html = html;
    }
  }

  startZoomDraw() {
    if (!this.p) return;
    const src = this.srcOf(this.t);
    if (src == null) {
      this.toast('Pare a agulha num trecho da aula (fora da transição) para marcar o zoom.', 'info', 5000);
      return;
    }
    if (!this.zoomGeo(src)) {
      this.toast('Neste trecho a tela não aparece no layout: não há o que aproximar.', 'info', 5000);
      return;
    }
    this.pause();
    this.closePops();
    if (this.blurDrawing) this.endBlurDraw();
    this.setFxSel(null, null);
    this.zoomDrawing = true;
    this.zoomLayer.classList.add('drawing');
    this.zoomFlag.hidden = false;
    $('#cut-zoomfx').classList.add('active');
    this.renderAll();
  }

  endZoomDraw() {
    this.zoomDrawing = false;
    this.zoomLayer.classList.remove('drawing');
    this.zoomFlag.hidden = true;
    $('#cut-zoomfx').classList.remove('active');
  }

  zoomPoint(e) {
    const r = this.zoomLayer.getBoundingClientRect();
    return { x: clamp(((e.clientX - r.left) / r.width) * this.W, 0, this.W), y: clamp(((e.clientY - r.top) / r.height) * this.H, 0, this.H) };
  }

  defaultZoom() {
    try { return clamp(Number(localStorage.getItem('zoom-scale')) || 1.5, ZOOM_MIN, ZOOM_MAX); } catch { return 1.5; }
  }

  zoomDown(e) {
    if (e.button !== 0) return;
    const p = this.zoomPoint(e);
    if (this.zoomDrawing) {
      const src = this.srcOf(this.t);
      const geo = src == null ? null : this.zoomGeo(src);
      const region = geo && geo.rect;
      if (!region) return;
      this.zoomDrag = { mode: 'draw', p0: p, region, rect: null };
    } else {
      const box = e.target.closest('[data-zoom]');
      const z = box && this.zooms.find((x) => x.id === box.dataset.zoom);
      if (!z) return;
      this.zoomDrag = {
        mode: e.target.dataset.h ? 'resize' : 'move', id: z.id, p0: p, src: this.srcOf(this.t),
        orig: { ...z, keys: (z.keys || []).map((k) => ({ ...k })) }, before: this.snapshot(), moved: false,
      };
    }
    this.zoomLayer.classList.add('dragging');
    try { this.zoomLayer.setPointerCapture(e.pointerId); } catch { /* not a live pointer */ }
    e.preventDefault();
    e.stopPropagation();
  }

  zoomMove(e) {
    const d = this.zoomDrag;
    if (!d) return;
    const p = this.zoomPoint(e);
    if (d.mode === 'draw') {
      const r = d.region;
      const aspect = r.w / r.h;
      let w = Math.abs(p.x - d.p0.x);
      if (w < 8) { d.rect = null; this.renderZoomBox(); return; }
      w = clamp(Math.max(w, Math.abs(p.y - d.p0.y) * aspect), r.w / ZOOM_MAX, r.w / ZOOM_MIN);
      const h = w / aspect;
      const x = p.x >= d.p0.x ? d.p0.x : d.p0.x - w;
      const y = p.y >= d.p0.y ? d.p0.y : d.p0.y - h;
      d.rect = { x: clamp(x, r.x, r.x + r.w - w), y: clamp(y, r.y, r.y + r.h - h), w, h };
      this.renderZoomBox();
      return;
    }
    const z = this.zooms.find((x) => x.id === d.id);
    if (!z) return;
    const dx = p.x - d.p0.x;
    const dy = p.y - d.p0.y;
    if (!d.moved && Math.abs(dx) + Math.abs(dy) < 3) return;
    d.moved = true;
    const geo = this.zoomGeo(z.a);
    const rect = geo && geo.rect;
    if (!rect) return;
    // the box is the zoom as it shows at the playhead; one that changes along
    // the way (the dial, while recording) is moved and sized as a whole
    const v = this.zoomViewAt(d.orig, rect, d.src);
    if (d.mode === 'move') {
      // kept so that the box stays inside the screen
      const nx = clamp(v.x + dx, rect.x, rect.x + rect.w - v.w);
      const ny = clamp(v.y + dy, rect.y, rect.y + rect.h - v.h);
      this.shiftZoom(z, d.orig, rect, nx - v.x, ny - v.y);
    } else {
      // a corner: the size around the same center
      const cx = v.x + v.w / 2;
      const w = clamp(Math.max(Math.abs(p.x - cx), Math.abs(p.y - (v.y + v.h / 2)) * (rect.w / rect.h)) * 2, rect.w / ZOOM_MAX, rect.w / ZOOM_MIN);
      this.scaleZoomBy(z, d.orig, v.w / w);
    }
    this.renderZoomBox();
    this.renderBubble();
  }

  zoomUp(e) {
    const d = this.zoomDrag;
    if (!d) return;
    this.zoomDrag = null;
    this.zoomLayer.classList.remove('dragging');
    try { this.zoomLayer.releasePointerCapture(e.pointerId); } catch { /* released */ }
    if (d.mode === 'draw') {
      this.endZoomDraw();
      const r = d.region;
      let center;
      let scale;
      if (d.rect) {
        center = { x: d.rect.x + d.rect.w / 2, y: d.rect.y + d.rect.h / 2 };
        scale = r.w / d.rect.w;
      } else {
        center = d.p0;
        scale = this.defaultZoom();
      }
      this.addZoom(center, scale);
      return;
    }
    if (d.moved) {
      const z = this.zooms.find((x) => x.id === d.id);
      if (z) {
        for (const s of [z, ...(z.keys || [])]) {
          s.cx = Math.round(s.cx * 10000) / 10000;
          s.cy = Math.round(s.cy * 10000) / 10000;
        }
        if (d.mode === 'resize') try { localStorage.setItem('zoom-scale', String(z.z)); } catch { /* private */ }
      }
      this.pushHistory(d.before);
      this.saveSoon();
      this.renderAll();
    }
  }

  addZoom(center, scale) {
    const src = this.srcOf(this.t);
    if (src == null) return;
    let a = null;
    let b = null;
    if (this.sel) {
      a = this.srcOf(this.sel.a);
      b = this.srcOf(Math.max(this.sel.a, this.sel.b - 1e-3));
    }
    const fromSel = a != null && b != null && b - a >= 0.6;
    if (!fromSel) {
      a = src;
      b = Math.min(this.duration, src + 4);
    }
    const z = {
      id: `z${Date.now().toString(36)}`, a, b,
      cx: Math.round((center.x / this.W) * 10000) / 10000,
      cy: Math.round((center.y / this.H) * 10000) / 10000,
      z: Math.round(clamp(scale, ZOOM_MIN, ZOOM_MAX) * 100) / 100,
    };
    this.pushHistory(this.snapshot());
    this.zooms = [...this.zooms, z].sort((x, y) => x.a - y.a);
    this.setFxSel('zoom', z.id);
    this.sel = null;
    this.focus = -1;
    this.saveSoon();
    this.renderAll();
    this.toast(`Zoom de ${Math.round(z.z * 100)}% por ${fmtLen(this.zoomEnd(z) - z.a)}. Ajuste a área no vídeo e as pontas na faixa verde.`, 'ok', 5000);
  }

  deleteZoom(id) {
    if (!this.zooms.some((z) => z.id === id)) return;
    this.pushHistory(this.snapshot());
    this.zooms = this.zooms.filter((z) => z.id !== id);
    this.zoomSel = null;
    this.saveSoon();
    this.renderAll();
    this.toast('Zoom removido. Ctrl+Z desfaz.', 'ok', 2500);
  }

  scaleZoom(id, step) {
    const z = this.zooms.find((x) => x.id === id);
    if (!z) return;
    this.pushHistory(this.snapshot());
    this.scaleZoomBy(z, { ...z }, clamp(z.z + step, ZOOM_MIN, ZOOM_MAX) / z.z);
    try { localStorage.setItem('zoom-scale', String(z.z)); } catch { /* private */ }
    this.saveSoon();
    this.renderAll();
  }

  // For the export: each zoom with the screen's rectangle (in even pixels),
  // the area it ends on, and two images made here like the preview: where the
  // zoomed screen shows (not under the camera nor the logo) and the camera's
  // shadow over it.
  async exportZooms() {
    const out = [];
    const even = (v) => Math.round(v / 2) * 2;
    for (const z of this.zooms) {
      const geo = this.zoomGeo(z.a);
      const end = this.zoomEnd(z);
      if (!geo || end - z.a < 0.3) continue;
      const { st, rect, mode } = geo;
      const rx = Math.min(this.W - 16, even(rect.x));
      const ry = Math.min(this.H - 16, even(rect.y));
      const rw = Math.max(16, Math.min(this.W - rx, even(rect.w)));
      const rh = Math.max(16, Math.min(this.H - ry, even(rect.h)));
      const region = { x: rx, y: ry, w: rw, h: rh };
      const v = this.zoomView(z, region);
      const item = { id: z.id, a: z.a, b: end, cx: z.cx, cy: z.cy, z: z.z, keys: z.keys || [], rx, ry, rw, rh, ratio: v.w / rw, from: mode === 'screen' ? 'screen' : 'main' };
      // each change made with the dial, as how much the visible window grows and
      // moves (fractions of what is zoomed), from when (seconds into the zoom)
      const windowOf = (s) => {
        const q = this.zoomView(s, region);
        return { w: q.w / rw, x: (q.x - rx) / rw, y: (q.y - ry) / rh };
      };
      let before = windowOf(z);
      item.moves = [];
      item.moveT = ZOOM_KEY_T;
      for (const k of z.keys || []) {
        if (k.t <= z.a || k.t >= end) continue;
        const now = windowOf(k);
        item.moves.push({ at: k.t - z.a, dw: now.w - before.w, dx: now.x - before.x, dy: now.y - before.y });
        before = now;
      }
      // Crops are given as fractions of the frame they cut, and kept inside
      // it: a rounding (or a recording of another size) can never ask for
      // more pixels than there are. (Asking for 1018 rows of a 1016-row
      // picture stopped a whole export.)
      const fr = (v) => clamp(v, 0, 1).toFixed(6);
      const cropOf = (x, y, w, h) => `crop=w='min(iw,max(2,trunc(iw*${fr(w)}/2)*2))':h='min(ih,max(2,trunc(ih*${fr(h)}/2)*2))'`
        + `:x='min(iw-ow,trunc(iw*${fr(x)}/2)*2)':y='min(ih-oh,trunc(ih*${fr(y)}/2)*2)'`;
      if (mode === 'screen') {
        // the screen recording, cut and turned like the layer, then the
        // part of it behind the screen's rectangle
        const s = st.src;
        const f = this.screenFraming(s);
        const sel = s.crop || { x: 0, y: 0, w: 1, h: 1 };
        const turn = { 90: 'transpose=1,', 180: 'transpose=1,transpose=1,', 270: 'transpose=2,' }[s.turn] || '';
        const fw = Math.min(1, (rw * f.q) / f.sw);
        const fh = Math.min(1, (rh * f.q) / f.sh);
        const fx = clamp((f.sx + (rx - s.lx) * f.q) / f.sw, 0, 1 - fw);
        const fy = clamp((f.sy + (ry - s.ly) * f.q) / f.sh, 0, 1 - fh);
        item.pre = `${cropOf(sel.x, sel.y, sel.w, sel.h)},${turn}${s.flip ? 'hflip,' : ''}${cropOf(fx, fy, fw, fh)}`;
        Object.assign(item, await this.zoomImages(st, region));
      } else {
        item.pre = cropOf(rx / this.W, ry / this.H, rw / this.W, rh / this.H);
      }
      // where the zoomed area starts, as a fraction of what is zoomed
      item.zxf = (v.x - rx) / rw;
      item.zyf = (v.y - ry) / rh;
      out.push(item);
    }
    return out;
  }

  async zoomImages(st, r) {
    const png = async (cv) => (await cv.convertToBlob({ type: 'image/png' })).arrayBuffer();
    const s = st.screen;
    const bw = s.bw || 0;
    const screenPath = (g) => {
      g.beginPath();
      g.roundRect(s.x + bw - r.x, s.y + bw - r.y, Math.max(1, s.w - 2 * bw), Math.max(1, s.h - 2 * bw), Math.max(0, (s.r || 0) - bw));
    };
    const cam = this.camAbove(st);
    const camPath = (g) => {
      g.beginPath();
      g.roundRect(cam.x - r.x, cam.y - r.y, cam.w, cam.h, Math.min(cam.r || 0, cam.w / 2, cam.h / 2));
    };
    const m = new OffscreenCanvas(r.w, r.h);
    const g = m.getContext('2d');
    g.fillStyle = '#000';
    g.fillRect(0, 0, r.w, r.h);
    g.fillStyle = '#fff';
    screenPath(g);
    g.fill();
    g.fillStyle = '#000';
    if (cam) { camPath(g); g.fill(); }
    if (st.logo) g.fillRect(st.logo.x - r.x, st.logo.y - r.y, st.logo.w, st.logo.h);
    const mask = await png(m);
    let shadow = null;
    if (cam && cam.sh) {
      const sc = new OffscreenCanvas(r.w, r.h);
      const h = sc.getContext('2d');
      h.save();
      screenPath(h);
      h.clip();
      h.shadowColor = 'rgba(0,0,0,0.55)';
      h.shadowBlur = 50;
      h.shadowOffsetY = 18;
      h.fillStyle = '#000';
      camPath(h);
      h.fill();
      h.restore();
      h.globalCompositeOperation = 'destination-out';
      camPath(h);
      h.fill();
      if (st.logo) h.fillRect(st.logo.x - r.x, st.logo.y - r.y, st.logo.w, st.logo.h);
      shadow = await png(sc);
    }
    return { mask, shadow };
  }

  // ---------------------------------------------------------------- rendering

  renderAll() {
    this.renderTime();
    this.renderPlay();
    this.renderSelection();
    this.renderSummary();
    this.renderIntro();
    $('#cut-undo').disabled = !this.history.length;
    $('#cut-redo').disabled = !this.future.length;
    $('#cut-transition').classList.toggle('muted', !this.trans);
    if (!this.fillerPop.hidden) this.renderFillerPop(); // a selection made with it open
    this.renderBlurs(true);
    this.renderZoom();
    this.renderZoomBox();
    const marks = this.markers.filter((m) => this.outOfSrc(m) != null).length;
    $('#cut-marks-n').textContent = marks ? String(marks) : '';
    $('#cut-marks').title = marks
      ? `${marks} ${marks === 1 ? 'erro marcado' : 'erros marcados'}: N vai para o próximo e seleciona a tentativa errada`
      : 'Erros marcados: aperte Alt+Shift+M ao gravar (ou M aqui) quando errar; N vai para o próximo';
    this.requestDraw();
  }

  renderPlay() {
    $('#cut-play').innerHTML = icon(this.playing || this.reverseTimer ? 'pause' : 'play', 18);
    $('#cut-play').title = this.playing ? 'Pausar (Espaço)' : 'Reproduzir (Espaço)';
  }

  renderTime() {
    if (!this.p) return;
    $('#cut-time').textContent = `${fmt(this.introDur() + this.t)} / ${fmt(this.finalDuration())}`;
    this.renderBlurs();
  }

  renderSummary() {
    const rem = this.removed.reduce((s, [a, b]) => s + (b - a), 0);
    const nT = this.seq.filter((it) => it.t === 'x').length;
    const parts = [`Duração final <b>${fmt(this.finalDuration())}</b>`];
    if (rem > 0) parts.push(`<span class="neg">−${fmtLen(rem)} cortados</span>`);
    if (nT) parts.push(`${nT} ${nT === 1 ? 'transição' : 'transições'}`);
    if (this.introDur()) parts.push(`intro ${fmtLen(this.introDur())}`);
    if (this.zooms.length) parts.push(`${this.zooms.length} ${this.zooms.length === 1 ? 'zoom' : 'zooms'}`);
    if (this.blurs.length) parts.push(`${this.blurs.length} ${this.blurs.length === 1 ? 'desfoque' : 'desfoques'}`);
    $('#cut-summary').innerHTML = parts.join(' · ');
  }

  renderSelection() {
    $('#cut-remove').disabled = !this.sel;
    this.renderBubble();
    this.requestDraw();
  }

  renderBubble() {
    const b = this.bubble;
    const seam = this.seams && this.seams[this.focus];
    if (this.sel && !(this.drag && this.drag.mode === 'scrub')) {
      b.innerHTML = `
        <span class="bub-len">${fmtLen(this.sel.b - this.sel.a)}</span>
        <button class="bub" data-act="preview" title="Toca um pouco antes, pula o trecho e segue: como vai ficar sem ele">${icon('play', 13)} Ouvir sem o trecho <kbd>P</kbd></button>
        <button class="bub danger" data-act="remove">${icon('scissors', 14)} Remover trecho <kbd>Del</kbd></button>
        <button class="bub-x" data-act="clear" title="Cancelar seleção (Esc)">${icon('x', 14)}</button>`;
      this.placeBubble((this.xOf(this.sel.a) + this.xOf(this.sel.b)) / 2);
    } else if (seam) {
      const hasT = seam.transIdx >= 0;
      const removed = seam.removedIdx >= 0 ? this.removed[seam.removedIdx] : null;
      b.innerHTML = `
        ${removed ? `<span class="bub-len">Cortados ${fmtLen(removed[1] - removed[0])}</span>
        <button class="bub" data-act="restore">${icon('undo', 14)} Restaurar</button>` : ''}
        <button class="bub ${hasT ? '' : 'accent'}" data-act="transition">${icon(hasT ? 'x' : 'plus', 14)} ${hasT ? 'Tirar transição' : 'Transição'}</button>`;
      this.placeBubble(this.xOf(seam.o));
    } else if (this.blurSel && this.blurs.some((x) => x.id === this.blurSel)) {
      const blur = this.blurs.find((x) => x.id === this.blurSel);
      const spans = this.blurOut(blur);
      if (!spans.length) { b.hidden = true; return; }
      b.innerHTML = `
        <span class="bub-len">Desfoque · ${fmtLen(blur.b - blur.a)}</span>
        <button class="bub" data-act="blur-auto" title="Estica até quando essa área muda na tela">${icon('wand', 14)} Achar duração</button>
        <button class="bub danger" data-act="blur-del">${icon('trash', 14)} Remover <kbd>Del</kbd></button>
        <button class="bub-x" data-act="blur-off" title="Fechar (Esc)">${icon('x', 14)}</button>`;
      this.placeBubble((this.xOf(spans[0][0]) + this.xOf(spans[spans.length - 1][1])) / 2);
    } else if (this.zoomSel && this.zooms.some((x) => x.id === this.zoomSel)) {
      const z = this.zooms.find((x) => x.id === this.zoomSel);
      const spans = this.blurOut(this.fxSpan('zoom', z));
      if (!spans.length) { b.hidden = true; return; }
      b.innerHTML = `
        <span class="bub-len">Zoom ${Math.round(z.z * 100)}%${(z.keys || []).length ? ` → ${Math.round(z.keys[z.keys.length - 1].z * 100)}%` : ''} · ${fmtLen(this.zoomEnd(z) - z.a)}${(this.zoomGeo(z.a) || {}).mode === 'full' ? ' · vídeo todo' : ''}</span>
        ${(z.keys || []).length ? '<button class="bub" data-act="zoom-flat" title="Tira o movimento feito com o dial na gravação: o zoom fica fixo, como terminou">Sem movimento</button>' : ''}
        <button class="bub" data-act="zoom-out" title="Menos zoom">${icon('minus', 14)}</button>
        <button class="bub" data-act="zoom-in" title="Mais zoom">${icon('plus', 14)}</button>
        <button class="bub danger" data-act="zoom-del">${icon('trash', 14)} Remover <kbd>Del</kbd></button>
        <button class="bub-x" data-act="fx-off" title="Fechar (Esc)">${icon('x', 14)}</button>`;
      this.placeBubble((this.xOf(spans[0][0]) + this.xOf(spans[spans.length - 1][1])) / 2);
    } else {
      b.hidden = true;
    }
  }

  placeBubble(cx) {
    const b = this.bubble;
    if (cx < -20 || cx > this.viewW + 20) {
      b.hidden = true;
      return;
    }
    b.hidden = false;
    const w = b.offsetWidth || 260;
    b.style.left = `${clamp(cx - w / 2, 0, Math.max(0, this.viewW - w))}px`;
  }

  renderIntro() {
    const box = $('#cut-intro');
    if (!this.p) return;
    if (this.introApplied) {
      box.className = 'cut-intro empty';
      box.dataset.sig = '';
      box.innerHTML = `<div class="intro-add" title="A intro já faz parte deste vídeo">${icon('check', 16)}<span>Intro já incluída</span></div>`;
      return;
    }
    if (!this.intro) {
      box.className = 'cut-intro empty';
      box.dataset.sig = '';
      box.innerHTML = `<button class="intro-add" data-intro-setup title="Definir uma intro em Configurações">${icon('plus', 16)}<span>Intro</span></button>`;
      return;
    }
    const sig = `${this.intro.url}|${this.useIntro}`;
    if (box.dataset.sig === sig) return;
    box.dataset.sig = sig;
    box.className = `cut-intro ${this.useIntro ? 'on' : 'off'}`;
    const media = this.intro.isImage
      ? `<img src="${this.intro.url}" alt="" />`
      : `<video src="${this.intro.url}#t=0.5" muted preload="metadata"></video>`;
    box.innerHTML = `
      <div class="intro-media">${media}</div>
      <label class="intro-row"><input type="checkbox" class="switch sm" ${this.useIntro ? 'checked' : ''} /><span>Intro · ${fmtLen(this.intro.duration)}</span></label>`;
  }

  requestDraw(base = true) {
    if (base) this.baseDirty = true;
    if (this.drawQueued) return;
    this.drawQueued = true;
    requestAnimationFrame(() => {
      this.drawQueued = false;
      this.draw();
    });
  }

  // Static layer (ruler, waveform, seams, selection) is cached; each frame only
  // the hover line and the playhead are drawn on top.
  draw() {
    if (!this.isOpen || !this.viewW) return;
    const dpr = window.devicePixelRatio || 1;
    if (!this.base) this.base = document.createElement('canvas');
    const base = this.base;
    if (base.width !== this.canvas.width || base.height !== this.canvas.height) {
      base.width = this.canvas.width;
      base.height = this.canvas.height;
      this.baseDirty = true;
    }
    if (this.baseDirty || this.baseView !== `${this.viewStart}|${this.pps}`) {
      const bctx = base.getContext('2d');
      bctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      this.drawBase(bctx);
      this.baseDirty = false;
      this.baseView = `${this.viewStart}|${this.pps}`;
    }
    const ctx = this.ctx;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    ctx.drawImage(base, 0, 0);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const top = RULER + 4;
    const th = this.viewH - top - 6;
    if (this.hover && !this.drag) {
      ctx.fillStyle = 'rgba(255,255,255,0.28)';
      ctx.fillRect(Math.round(this.hover.x), top, 1, th);
    }
    const px = Math.round((this.t - this.viewStart) * this.pps);
    if (px >= -8 && px <= this.viewW + 8) {
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(px - 1, 2, 2, this.viewH - 4);
      ctx.beginPath();
      ctx.moveTo(px - 6, 2);
      ctx.lineTo(px + 6, 2);
      ctx.lineTo(px, 10);
      ctx.closePath();
      ctx.fill();
    }
  }

  drawBase(ctx) {
    const W = this.viewW;
    const H = this.viewH;
    const pps = this.pps;
    const v0 = this.viewStart;
    const strip = this.thumbs && this.thumbs.sheets.length ? STRIP : 0;
    const lanes = this.lanes();
    const top = RULER + 4 + strip + lanes.length * LANE;
    const th = H - top - 6;
    const mid = top + th / 2;
    const font = '"Segoe UI Variable Text", "Segoe UI", system-ui, sans-serif';
    ctx.clearRect(0, 0, W, H);

    // effect lanes: zooms (green) and blurred areas (blue); each bar's ends can be dragged
    for (const { kind, y } of lanes) {
      const ly = y + 1;
      for (const b of this.fxList(kind)) {
        const on = b.id === this.fxSelected(kind);
        for (const [o0, o1] of this.blurOut(this.fxSpan(kind, b))) {
          const x0 = (o0 - v0) * pps;
          const x1 = (o1 - v0) * pps;
          if (x1 < 0 || x0 > W) continue;
          ctx.fillStyle = kind === 'zoom' ? (on ? GREEN : 'rgba(62,224,143,0.55)') : (on ? BLUE : 'rgba(62,199,255,0.55)');
          ctx.beginPath();
          ctx.roundRect(x0, ly, Math.max(3, x1 - x0), LANE - 4, 3);
          ctx.fill();
          if (on) {
            ctx.fillStyle = '#ffffff';
            ctx.fillRect(Math.round(x0), ly, 2, LANE - 4);
            ctx.fillRect(Math.round(x1) - 2, ly, 2, LANE - 4);
          }
        }
      }
    }

    // filmstrip: a frame every few pixels, to find a moment by eye. Tiles are
    // anchored to the timeline, so they don't swim while scrolling.
    if (strip) {
      const tb = this.thumbs;
      const fh = strip - 2;
      const fw = Math.max(16, Math.round((fh * tb.w) / tb.h));
      ctx.save();
      ctx.beginPath();
      ctx.rect(0, RULER + 2, W, fh);
      ctx.clip();
      ctx.fillStyle = '#16191f';
      ctx.fillRect(0, RULER + 2, W, fh);
      for (let x = -((v0 * pps) % fw); x < W; x += fw) {
        const t = v0 + (x + fw / 2) / pps;
        if (t < 0 || t > this.outDur) continue;
        const src = this.srcOf(t);
        if (src == null) {
          ctx.fillStyle = 'rgba(123,128,255,0.35)';
          ctx.fillRect(x, RULER + 2, fw - 1, fh);
          continue;
        }
        const idx = Math.min(Math.floor(this.vt(src) / tb.interval), tb.sheets.length * 100 - 1);
        const img = this.sheetImg(Math.floor(idx / 100));
        if (!img.complete || !img.naturalWidth) continue;
        const cell = idx % 100;
        ctx.drawImage(img, (cell % 10) * tb.w, Math.floor(cell / 10) * tb.h, tb.w, tb.h, x, RULER + 2, fw - 1, fh);
      }
      ctx.restore();
    }

    // ruler (final-video time)
    const steps = [0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800];
    const step = steps.find((s) => s * pps >= 80) || 3600;
    ctx.fillStyle = '#626a7a';
    ctx.font = `11px ${font}`;
    ctx.textBaseline = 'middle';
    const first = Math.floor(v0 / step) * step;
    for (let t = first; t <= v0 + W / pps + step; t += step) {
      const x = Math.round((t - v0) * pps) + 0.5;
      if (x < -50 || x > W + 50) continue;
      ctx.fillRect(x, RULER - 7, 1, 7);
      ctx.fillText(fmt(t), x + 4, RULER / 2 - 1);
      for (let k = 1; k < 5; k++) ctx.fillRect(Math.round((t + (k * step) / 5 - v0) * pps) + 0.5, RULER - 3, 1, 3);
    }

    ctx.fillStyle = '#16191f';
    ctx.beginPath();
    ctx.roundRect(0, top, W, th, 8);
    ctx.fill();

    // pieces: waveform (mapped back to the source audio) and transition blocks.
    // The waveform is built in whole device pixels: with display scaling
    // (110%, 125%...) fractional bars are anti-aliased one by one, which made
    // every redraw take tens of milliseconds.
    const wave = new Path2D();
    const db = this.db;
    const dpr = ctx.getTransform().a;
    const midD = Math.round(mid * dpr);
    const maxH = (th / 2 - 6) * dpr;
    for (const it of this.seq) {
      const x0 = Math.max(0, Math.floor((it.o0 - v0) * pps));
      const x1 = Math.min(W, Math.ceil((it.o1 - v0) * pps));
      if (x1 <= 0 || x0 >= W) continue;
      if (it.t === 'x') {
        ctx.fillStyle = 'rgba(123,128,255,0.25)';
        ctx.beginPath();
        ctx.roundRect(x0 + 1, top + 3, Math.max(2, x1 - x0 - 2), th - 6, 6);
        ctx.fill();
        if (x1 - x0 > 50) {
          ctx.fillStyle = '#c6c8ff';
          ctx.font = `600 11px ${font}`;
          ctx.fillText('Transição', x0 + 8, mid);
        }
        continue;
      }
      if (this.waveState !== 'ready') continue;
      const step = 1 / (pps * dpr); // seconds per device pixel
      for (let X = Math.round(x0 * dpr); X < Math.round(x1 * dpr); X++) {
        const s0 = it.a + (v0 + X / dpr / pps - it.o0);
        const i0 = Math.floor(s0 / BIN);
        const i1 = Math.max(i0 + 1, Math.ceil((s0 + step) / BIN));
        let peak = -200;
        for (let i = i0; i < i1 && i < db.length; i++) if (db[i] > peak) peak = db[i];
        const h = Math.max(1, Math.round(clamp((peak + 54) / 54, 0, 1) * maxH));
        wave.rect(X, midD - h, 1, h * 2);
      }
    }
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = '#8b90ff';
    ctx.fill(wave);
    ctx.restore();
    if (this.waveState !== 'ready') {
      ctx.fillStyle = '#9aa1b1';
      ctx.font = `12px ${font}`;
      ctx.fillText(this.waveState === 'loading' ? 'Analisando o áudio…' : 'Sem áudio', 12, mid - 12);
    }

    // pause candidates (while "Remover pausas" is open)
    if (this.candidates) {
      for (const [a, b] of this.candidates) {
        const o = this.outOfSrc(a);
        if (o == null) continue;
        const x0 = (o - v0) * pps;
        const x1 = (o + (b - a) - v0) * pps;
        if (x1 < 0 || x0 > W) continue;
        ctx.fillStyle = 'rgba(245,184,74,0.24)';
        ctx.fillRect(x0, top, Math.max(1, x1 - x0), th);
        ctx.fillStyle = '#f5b84a';
        ctx.fillRect(x0, top, Math.max(1, x1 - x0), 3);
      }
    }

    // hesitations found ("ééé"), in pink
    // (strong over the sound itself, lighter over the pause cut with it)
    if (this.fillers) {
      for (const [a, b, va = a, vb = b] of this.fillers) {
        const o = this.outOfSrc(a);
        if (o == null) continue;
        const x0 = (o - v0) * pps;
        const x1 = (o + (b - a) - v0) * pps;
        if (x1 < 0 || x0 > W) continue;
        const s0 = (o + (Math.max(va, a) - a) - v0) * pps;
        const s1 = (o + (Math.min(vb, b) - a) - v0) * pps;
        ctx.fillStyle = 'rgba(255,92,200,0.12)';
        ctx.fillRect(x0, top, Math.max(2, x1 - x0), th);
        ctx.fillStyle = 'rgba(255,92,200,0.26)';
        ctx.fillRect(s0, top, Math.max(2, s1 - s0), th);
        ctx.fillStyle = '#ff5cc8';
        ctx.fillRect(x0, top + th - 3, Math.max(2, x1 - x0), 3);
      }
    }

    // marks made while recording ("errei"): amber flags
    for (const m of this.markers) {
      const o = this.outOfSrc(m);
      if (o == null) continue;
      const x = Math.round((o - v0) * pps);
      if (x < -10 || x > W + 10) continue;
      ctx.fillStyle = '#f5b84a';
      ctx.fillRect(x, top, 2, th);
      ctx.beginPath();
      ctx.moveTo(x + 2, top);
      ctx.lineTo(x + 12, top + 5);
      ctx.lineTo(x + 2, top + 10);
      ctx.closePath();
      ctx.fill();
    }

    // seams: where something was cut (red) or a transition was inserted (blue)
    this.seams.forEach((s, i) => {
      const x = Math.round((s.o - v0) * pps);
      if (x < -10 || x > W + 10) return;
      const on = i === this.focus;
      ctx.fillStyle = s.split ? '#7b80ff' : '#ff3b55';
      ctx.globalAlpha = on ? 1 : 0.85;
      ctx.fillRect(x - (on ? 1.5 : 1), top, on ? 3 : 2, th);
      ctx.beginPath();
      ctx.arc(x, top + 9, on ? 7 : 5.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.globalAlpha = 1;
      ctx.fillStyle = '#fff';
      ctx.fillRect(x - 2.5, top + 8.25, 5, 1.5);
    });

    // selection (to be removed)
    if (this.sel) {
      const x0 = (this.sel.a - v0) * pps;
      const x1 = (this.sel.b - v0) * pps;
      ctx.fillStyle = 'rgba(255,59,85,0.18)';
      ctx.fillRect(x0, top, x1 - x0, th);
      ctx.fillStyle = '#ff5c72';
      ctx.fillRect(x0 - 1, top, 2, th);
      ctx.fillRect(x1 - 1, top, 2, th);
      for (const x of [x0, x1]) {
        ctx.beginPath();
        ctx.roundRect(x - 4, mid - 12, 8, 24, 3);
        ctx.fill();
      }
    }

  }
}
