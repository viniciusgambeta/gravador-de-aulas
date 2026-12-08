// Runs inside Honk!'s window during the Mac build's test (scripts/mac-smoke.mjs):
// looks at how the app came up, records a few seconds of the composed picture
// (no camera or screen is needed for that), cuts, exports, and reports.
(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const out = { booted: false, steps: [] };
  const errors = [];
  window.addEventListener('error', (e) => errors.push(String(e.message)));
  window.addEventListener('unhandledrejection', (e) => errors.push(`rejection: ${String(e.reason && (e.reason.message || e.reason))}`));
  const step = async (name, fn) => {
    try {
      out[name] = await fn();
      out.steps.push(`${name}: ok`);
    } catch (e) {
      out[name] = { error: String(e && (e.stack || e.message || e)).slice(0, 700) };
      out.steps.push(`${name}: FAILED`);
    }
  };
  for (let i = 0; i < 240 && typeof __app === 'undefined'; i++) await sleep(250);
  if (typeof __app === 'undefined') {
    out.errors = errors;
    return out;
  }
  out.booted = true;
  const $ = (s) => document.querySelector(s);
  const toasts = () => [...document.querySelectorAll('.toast')].map((t) => t.textContent.trim().slice(0, 220));
  const r1 = (v) => Math.round(v * 10) / 10;

  await step('info', async () => ({
    ...(await api.info()),
    macClass: document.body.classList.contains('mac'),
    titlebar: getComputedStyle($('.titlebar')).padding,
    brand: $('.brand-name').textContent.trim(),
  }));
  await step('permissions', () => api.perm.status());
  await step('screens', async () => (await api.listSources()).map((s) => `${s.type} ${s.name} ${s.width}x${s.height}`).slice(0, 8));
  await step('devices', async () => (await navigator.mediaDevices.enumerateDevices()).map((d) => d.kind).join(','));
  await step('whisper', () => api.transcribe.info());
  await step('settings', async () => {
    const s = await api.getSettings();
    return { layoutsH: ((s.layoutSets && s.layoutSets.h) || []).length, outDir: __app.prefs.outDir, intro: !!(s.prefs && s.prefs.intro) };
  });
  out.startToasts = toasts();

  await step('record', async () => {
    document.querySelectorAll('.backdrop').forEach((b) => { b.hidden = true; });
    const { feeds, R, prefs } = __app;
    if (!feeds.screen) feeds.screen = { track: { readyState: 'live' }, w: 1920, h: 1080, stop() {} };
    Object.assign(prefs, { countdown: 0, openEditor: true, transcribeAuto: false, mdeAuto: false, exportFast: true });
    const run = __app.startRecording();
    await sleep(700);
    $('#name-input').value = 'Teste no Mac';
    $('#name-ok').click();
    await run;
    for (let i = 0; i < 60 && R.state !== 'recording'; i++) await sleep(250);
    if (R.state !== 'recording') throw new Error(`did not start: ${R.state} | ${toasts().join(' / ')}`);
    await sleep(2500);
    __app.controller('dial:press'); // the zoom, as the controller turns it on
    await sleep(800);
    await __app.nudgeZoom(1);
    await sleep(1200);
    const zoomOn = R.zoomOn && { z: R.zoomOn.now.z, changes: R.zoomOn.keys.length };
    await sleep(1500);
    await __app.stopRecording();
    for (let i = 0; i < 160 && !__app.cutter.isOpen; i++) await sleep(250);
    return { zoomOn, editorOpen: __app.cutter.isOpen, toasts: toasts() };
  });

  await step('edit', async () => {
    const c = __app.cutter;
    if (!c.isOpen) throw new Error('the editor did not open');
    for (let i = 0; i < 150 && c.waveState === 'loading'; i++) await sleep(200);
    await sleep(800);
    const z = c.zooms[0] || {};
    const info = { duration: r1(c.duration), wave: c.waveState, zooms: c.zooms.length, zoomChanges: (z.keys || []).length, folder: c.p.folder };
    c.useIntro = false;
    c.apply({ removed: [[1, 1.6]], inserts: [] }, null);
    info.afterCut = r1(c.outDur);
    return info;
  });

  await step('export', async () => {
    const c = __app.cutter;
    if (!c.isOpen) throw new Error('the editor is not open');
    c.exportNow();
    for (let i = 0; i < 480; i++) {
      await sleep(250);
      if (!$('#result-modal').hidden || toasts().some((t) => /Não foi possível exportar/.test(t))) break;
    }
    const res = { done: !$('#result-modal').hidden, name: $('#result-name').textContent, meta: $('#result-meta').textContent, toasts: toasts() };
    $('#result-modal').hidden = true;
    return res;
  });

  await step('gallery', async () => (await api.gallery.list(__app.prefs.outDir))
    .map((x) => ({ title: x.title, status: x.status, seconds: r1(x.duration), mb: Math.round(x.size / 1e5) / 10 })));
  out.errors = errors;
  return out;
})()
