// The Mac build's own test, run on the Mac that built it (GitHub's):
//   node scripts/mac-smoke.mjs "dist/mac-arm64/Honk!.app"
// Checks the app's signature and the ffmpeg that travels with it, starts the app,
// and inside it records a few seconds, cuts and exports (scripts/mac-smoke-page.js).
// Leaves smoke/report.json, smoke/app.log and screenshots; prints the report.
// What it cannot do: use a real camera, capture a real screen (that needs a
// person to allow it in the system's settings) or hear the computer's sound.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const app = process.argv[2];
const here = path.dirname(fileURLToPath(import.meta.url));
const outDir = 'smoke';
fs.mkdirSync(outDir, { recursive: true });
const report = { app, node: process.version, arch: os.arch(), macos: os.release() };
const sh = (cmd, args) => {
  const r = spawnSync(cmd, args, { encoding: 'utf8' });
  return `${r.stdout || ''}${r.stderr || ''}`.trim() || `(exit ${r.status})`;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const macos = path.join(app, 'Contents', 'MacOS');
const exe = path.join(macos, fs.readdirSync(macos)[0]);
const ffmpeg = path.join(app, 'Contents', 'Resources', 'app.asar.unpacked', 'node_modules', 'ffmpeg-static', 'ffmpeg');
report.signature = sh('codesign', ['-dv', '--verbose=2', app]).split('\n').filter((l) => /Signature|Identifier|Format|flags|TeamIdentifier/.test(l));
report.signatureValid = sh('codesign', ['--verify', '--deep', '--strict', app]) || 'valid';
report.plist = sh('plutil', ['-extract', 'NSCameraUsageDescription', 'raw', path.join(app, 'Contents', 'Info.plist')]);
report.ffmpegFile = sh('file', [ffmpeg]);
report.ffmpegRuns = sh(ffmpeg, ['-version']).split('\n')[0];

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'honk-smoke-'));
const log = fs.openSync(path.join(outDir, 'app.log'), 'w');
const child = spawn(exe, ['--remote-debugging-port=9333', `--user-data-dir=${userData}`], { stdio: ['ignore', log, log] });
child.on('exit', (code, signal) => { report.appExit = { code, signal }; });

let target = null;
for (let i = 0; i < 120 && !target; i++) {
  await sleep(500);
  try {
    const list = await (await fetch('http://127.0.0.1:9333/json/list')).json();
    target = list.find((x) => x.type === 'page' && x.url.includes('index.html')) || null;
  } catch { /* not up yet */ }
}
if (!target) {
  report.page = { booted: false, reason: 'the window never appeared' };
} else {
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let id = 0;
  const pending = new Map();
  const consoleErrors = [];
  ws.onmessage = (m) => {
    const msg = JSON.parse(m.data);
    if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
    if (msg.method === 'Runtime.exceptionThrown') consoleErrors.push(String((msg.params.exceptionDetails.exception || {}).description || msg.params.exceptionDetails.text).slice(0, 400));
    if (msg.method === 'Log.entryAdded' && msg.params.entry.level === 'error') consoleErrors.push(String(msg.params.entry.text).slice(0, 300));
  };
  const send = (method, params = {}) => new Promise((r) => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
  await send('Runtime.enable');
  await send('Log.enable');
  const shot = async (name) => {
    const res = await Promise.race([send('Page.captureScreenshot', { format: 'png' }), sleep(15000).then(() => null)]);
    if (res && res.result && res.result.data) fs.writeFileSync(path.join(outDir, name), Buffer.from(res.result.data, 'base64'));
  };
  await sleep(6000);
  await shot('1-estudio.png');
  spawnSync('screencapture', ['-x', path.join(outDir, '1-tela-inteira.png')]);
  const expression = fs.readFileSync(path.join(here, 'mac-smoke-page.js'), 'utf8');
  const res = await Promise.race([
    send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }),
    sleep(6 * 60000).then(() => ({ timeout: true })),
  ]);
  if (res.timeout) report.page = { booted: false, reason: 'the test inside the app took more than 6 minutes' };
  else if (res.result.exceptionDetails) report.page = { booted: false, reason: JSON.stringify(res.result.exceptionDetails).slice(0, 1200) };
  else report.page = res.result.result.value;
  await shot('2-depois.png');
  spawnSync('screencapture', ['-x', path.join(outDir, '2-tela-inteira.png')]);
  report.consoleErrors = consoleErrors.slice(0, 20);
  ws.close();
}

// what the test recording left on disk
const movies = path.join(os.homedir(), 'Movies', 'Honk');
report.files = sh('find', [movies, '-type', 'f']).split('\n').slice(0, 30);
const made = report.files.find((f) => /Teste no Mac\.mp4$/.test(f));
if (made) report.exported = sh(ffmpeg, ['-hide_banner', '-i', made]).split('\n').filter((l) => /Duration|Stream/.test(l));

child.kill();
await sleep(1500);
fs.closeSync(log);
report.appLog = fs.readFileSync(path.join(outDir, 'app.log'), 'utf8').split('\n').filter((l) => l.trim()).slice(0, 40);
fs.writeFileSync(path.join(outDir, 'report.json'), JSON.stringify(report, null, 1));
console.log('=== HONK MAC TEST REPORT ===');
console.log(JSON.stringify(report, null, 1));
console.log('=== END OF REPORT ===');
process.exit(report.page && report.page.booted ? 0 : 1);
