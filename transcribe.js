// Lesson transcription and the texts written from it.
//
// Transcription runs Whisper on this computer (Python with faster-whisper,
// scripts/transcrever.py), on the NVIDIA card when there is one. From the
// transcript, the OpenAI API writes 10 title ideas, a description (up to 450
// characters) and a summary (up to 100). Both go into .txt files in the
// lesson's folder; the state lives in projeto.json under "transcricao".
// One lesson at a time, below normal priority; a recording pauses it (it
// starts that lesson over afterwards).

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const fsp = fs.promises;
const TRANSCRIPT_FILE = 'Transcrição.txt';
const TEXTS_FILE = 'Títulos, descrição e resumo.txt';
const DESC_MAX = 450;
// (the address can be pointed at a local stand-in for tests)
const OPENAI = process.env.GRAVADOR_OPENAI_URL || 'https://api.openai.com/v1';
const SUMMARY_MAX = 100;

function lastLine(text) {
  return String(text || '').trim().split(/\r?\n/).filter(Boolean).pop() || '';
}

// Runs a command; resolves with its output (never rejects).
function run(cmd, args, { timeout = 0, low = false, onLine = null, onSpawn = null } = {}) {
  return new Promise((resolve) => {
    let out = '';
    let err = '';
    let buf = '';
    let done = false;
    const finish = (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code, out, err });
    };
    let proc;
    try {
      proc = spawn(cmd, args, { windowsHide: true });
    } catch (e) {
      resolve({ code: -1, out: '', err: e.message });
      return;
    }
    onSpawn?.(proc);
    if (low) try { os.setPriority(proc.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* exited */ }
    const timer = timeout ? setTimeout(() => { proc.kill(); err += '\n(tempo esgotado)'; }, timeout) : null;
    proc.stdout.on('data', (d) => {
      const s = d.toString();
      out += s;
      if (!onLine) return;
      buf += s;
      const lines = buf.split(/\r?\n/);
      buf = lines.pop();
      for (const l of lines) if (l.trim()) onLine(l);
    });
    proc.stderr.on('data', (d) => { err += d.toString(); });
    proc.on('error', (e) => { err += e.message; finish(-1); });
    proc.on('close', (code) => finish(code));
  });
}

// ---------------------------------------------------------------- text

// Paragraphs: a new one after a pause, or when one gets long and a sentence ends.
function toParagraphs(segments) {
  const out = [];
  let cur = [];
  let len = 0;
  let lastEnd = 0;
  for (const s of segments) {
    const gap = s.s - lastEnd;
    if (cur.length && (gap > 2 || (len > 600 && /[.!?…]$/.test(cur[cur.length - 1])))) {
      out.push(cur.join(' '));
      cur = [];
      len = 0;
    }
    cur.push(s.t);
    len += s.t.length;
    lastEnd = s.e;
  }
  if (cur.length) out.push(cur.join(' '));
  return `${out.join('\n\n')}\n`;
}

// No emojis, no markdown, no list markers or decorative quotes.
function plain(s) {
  return String(s || '')
    .replace(/\p{Extended_Pictographic}|‍|️/gu, '')
    .replace(/\*\*|__|`/g, '')
    .replace(/^\s*#+\s*/, '')
    .replace(/^\s*(?:[-•*]|\d+[.)])\s+/, '')
    .replace(/^["“”'«»]+|["“”'«»]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

// Last resort when the model still went over: cut at a word, end it cleanly.
function fit(s, max) {
  if (s.length <= max) return s;
  let t = s.slice(0, max - 1);
  const end = Math.max(t.lastIndexOf('. '), t.lastIndexOf('! '), t.lastIndexOf('? '));
  if (end > max * 0.6) return t.slice(0, end + 1);
  t = t.slice(0, t.lastIndexOf(' ')).replace(/[,;:\s-]+$/, '');
  return `${t}…`;
}

// ---------------------------------------------------------------- OpenAI

const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['titulos', 'descricao', 'resumo', 'citados'],
  properties: {
    titulos: { type: 'array', items: { type: 'string' } },
    descricao: { type: 'string' },
    resumo: { type: 'string' },
    // everything mentioned that the students may need a link to
    citados: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['nome', 'tipo', 'detalhe', 'prometido'],
        properties: {
          nome: { type: 'string' },
          tipo: { type: 'string', enum: ['ferramenta', 'site', 'material', 'prompt', 'outro'] },
          detalhe: { type: 'string' },
          prometido: { type: 'boolean' },
        },
      },
    },
  },
};

const SYSTEM = 'Você escreve os textos de apresentação de aulas em vídeo de uma comunidade online, em português do Brasil. '
  + 'O tom é sempre leve, coloquial e bem-humorado, sem exagero. Nunca use emojis, hashtags nem formatação de qualquer tipo '
  + '(nada de markdown, asteriscos, listas, aspas decorativas ou palavras inteiras em maiúsculas). '
  + 'Fale só do que está na aula, sem inventar.';

class AiError extends Error {}

async function chat(apiKey, model, messages) {
  const body = {
    model,
    messages,
    response_format: { type: 'json_schema', json_schema: { name: 'textos_da_aula', strict: true, schema: SCHEMA } },
  };
  if (/^(gpt-5|o\d)/.test(model)) body.reasoning_effort = 'low';
  let res;
  try {
    res = await fetch(`${OPENAI}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(240000),
    });
  } catch {
    throw new AiError('Sem conexão com a OpenAI. Tente gerar os textos de novo depois.');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = (data.error && data.error.message) || `erro ${res.status}`;
    if (res.status === 401) throw new AiError('A OpenAI recusou a chave. Confira a chave em Configurações → Transcrição.');
    if (res.status === 404) throw new AiError(`O modelo "${model}" não está disponível para essa chave. Troque o modelo em Configurações → Transcrição.`);
    if (res.status === 429) throw new AiError(`A OpenAI recusou por limite de uso ou falta de crédito. (${msg})`);
    throw new AiError(`A OpenAI respondeu com erro: ${msg}`);
  }
  const m = data.choices && data.choices[0] && data.choices[0].message;
  if (!m || m.refusal) throw new AiError('A OpenAI não quis escrever os textos desta aula.');
  try {
    return JSON.parse(m.content);
  } catch {
    throw new AiError('A resposta da OpenAI veio num formato inesperado.');
  }
}

// 10 titles, a description (<= 450) and a summary (<= 100), from the transcript.
async function writeTexts({ apiKey, model, transcript, title }) {
  const text = transcript.length > 150000 ? `${transcript.slice(0, 120000)}\n[…]\n${transcript.slice(-30000)}` : transcript;
  const ask = [
    'Leia a transcrição da aula e escreva:',
    '- titulos: 10 ideias de título diferentes entre si, curtas e chamativas;',
    `- descricao: uma descrição da aula com no máximo ${DESC_MAX} caracteres, contando espaços;`,
    `- resumo: um resumo de uma frase só, com no máximo ${SUMMARY_MAX} caracteres, contando espaços;`,
    '- citados: a lista de tudo o que foi mencionado e que o aluno pode precisar acessar: ferramentas e apps, sites e links, '
      + 'materiais (arquivos, planilhas, templates, documentos, livros, cursos, comunidades), prompts e modelos de IA. '
      + 'Inclua até o que foi citado de passagem, na ordem em que aparece. Para cada um: nome (como foi dito), '
      + 'tipo (ferramenta, site, material, prompt ou outro), detalhe (para que serve ou o que foi dito sobre ele, em poucas palavras; '
      + 'para um prompt, diga qual é e para que serve, sem o texto do prompt) e prometido (true quando a aula diz que vai deixar '
      + 'disponível: link na descrição, material para baixar, prompt para copiar, etc.). Não invente nada que não foi dito; '
      + 'se nada foi citado, a lista fica vazia.',
    '',
    title ? `Nome provisório da aula: ${title}` : '',
    'Transcrição:',
    text,
  ].filter((l) => l !== '').join('\n');
  const messages = [{ role: 'system', content: SYSTEM }, { role: 'user', content: ask }];
  let r = await chat(apiKey, model, messages);
  const tidy = (x) => {
    const seen = new Set();
    const citados = (Array.isArray(x.citados) ? x.citados : [])
      .map((it) => ({
        nome: plain(it && it.nome),
        tipo: ['ferramenta', 'site', 'material', 'prompt'].includes(it && it.tipo) ? it.tipo : 'outro',
        detalhe: plain(it && it.detalhe),
        prometido: !!(it && it.prometido),
      }))
      .filter((it) => it.nome && !seen.has(it.nome.toLowerCase()) && seen.add(it.nome.toLowerCase()));
    return {
      titulos: (Array.isArray(x.titulos) ? x.titulos : []).map(plain).filter(Boolean),
      descricao: plain(x.descricao),
      resumo: plain(x.resumo),
      citados,
    };
  };
  let t = tidy(r);
  // Over the limits (or short of titles)? Ask once more, then cut.
  if (t.titulos.length < 10 || t.descricao.length > DESC_MAX || t.resumo.length > SUMMARY_MAX) {
    const fix = [
      t.titulos.length < 10 ? `Preciso de exatamente 10 títulos (vieram ${t.titulos.length}).` : '',
      t.descricao.length > DESC_MAX ? `A descrição tem ${t.descricao.length} caracteres: reescreva com no máximo ${DESC_MAX}.` : '',
      t.resumo.length > SUMMARY_MAX ? `O resumo tem ${t.resumo.length} caracteres: reescreva com no máximo ${SUMMARY_MAX}.` : '',
      'Mantenha o mesmo tom e responda no mesmo formato.',
    ].filter(Boolean).join(' ');
    try {
      r = await chat(apiKey, model, [...messages, { role: 'assistant', content: JSON.stringify(r) }, { role: 'user', content: fix }]);
      const again = tidy(r);
      t = {
        ...again,
        titulos: again.titulos.length >= t.titulos.length ? again.titulos : t.titulos,
        // the list is not what was being fixed: keep the fuller one
        citados: again.citados.length >= t.citados.length ? again.citados : t.citados,
      };
    } catch { /* keep the first answer, cut below */ }
  }
  return {
    titulos: t.titulos.slice(0, 10),
    descricao: fit(t.descricao, DESC_MAX),
    resumo: fit(t.resumo, SUMMARY_MAX),
    citados: t.citados,
  };
}

async function checkKey(apiKey) {
  try {
    const res = await fetch(`${OPENAI}/models`, {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(15000),
    });
    if (res.ok) return { ok: true, message: 'Chave da OpenAI conferida.' };
    if (res.status === 401) return { ok: false, message: 'A OpenAI recusou essa chave.' };
    return { ok: false, message: `A OpenAI respondeu com erro ${res.status}.` };
  } catch {
    return { ok: false, message: 'Sem conexão com a OpenAI agora. A chave foi guardada; ela é conferida no próximo uso.' };
  }
}

// ---------------------------------------------------------------- queue

class Transcriber {
  // opts: ffmpegPath(), scriptPath, getConfig() -> { python, model, apiKey, aiModel },
  //       readProject, writeProject, notify(status)
  constructor(opts) {
    Object.assign(this, opts);
    this.queue = [];
    this.current = null; // { folder, proc, stopped }
    this.paused = false;
    this.found = null; // what was found of Python + faster-whisper
    this.renamed = new Map(); // old folder -> new one (a lesson renamed mid-way)
  }

  // Where a lesson's folder is now.
  where(folder) {
    let f = folder;
    for (let i = 0; i < 10 && this.renamed.has(f); i++) f = this.renamed.get(f);
    return f;
  }

  // A lesson was renamed (its folder moved): follow it.
  moved(from, to) {
    if (!from || !to || from === to) return;
    this.renamed.set(from, to);
    for (const j of this.queue) if (j.folder === from) j.folder = to;
  }

  // Which Python has faster-whisper (the one set in Configurações, else the usual ones).
  async detect(force = false) {
    if (this.found && !force) return this.found;
    const { python } = this.getConfig();
    // a Mac's apps do not see the terminal's PATH: the usual places are tried by name
    const tries = process.platform === 'darwin'
      ? [python, 'python3', '/opt/homebrew/bin/python3', '/usr/local/bin/python3', '/usr/bin/python3', 'python'].filter(Boolean)
      : [python, 'python', 'py'].filter(Boolean);
    const code = 'import json,faster_whisper,ctranslate2;print(json.dumps({"fw":faster_whisper.__version__,"gpu":ctranslate2.get_cuda_device_count()}))';
    for (const cmd of [...new Set(tries)]) {
      const r = await run(cmd, cmd === 'py' ? ['-3', '-c', code] : ['-c', code], { timeout: 30000 });
      const m = /\{.*\}/.exec(r.out);
      if (r.code === 0 && m) {
        const info = JSON.parse(m[0]);
        this.found = { ok: true, python: cmd, version: info.fw, gpu: info.gpu > 0 };
        return this.found;
      }
    }
    this.found = { ok: false, message: 'Não encontrei o Python com o faster-whisper neste computador.' };
    return this.found;
  }

  enqueue(folder, { force = false } = {}) {
    if (!folder) return;
    if (this.current && this.current.folder === folder) return;
    if (!this.queue.some((j) => j.folder === folder)) this.queue.push({ folder, force });
    this.mark(folder, { state: 'queued' }).catch(() => {});
    this.pump();
  }

  // A recording is starting: the lesson being transcribed starts over later.
  pause() {
    this.paused = true;
    const cur = this.current;
    if (cur) {
      cur.stopped = true;
      if (cur.proc) cur.proc.kill();
      this.queue.unshift({ folder: cur.folder, force: false });
    }
  }

  resume() {
    this.paused = false;
    this.pump();
  }

  async mark(folder, patch) {
    for (let i = 0; ; i++) {
      const at = this.where(folder);
      const proj = await this.readProject(at);
      try {
        if (!proj) throw Object.assign(new Error('projeto.json not found'), { code: 'ENOENT' });
        const transcricao = { ...(proj.transcricao || {}), ...patch, at: new Date().toISOString() };
        await this.writeProject(at, { transcricao });
        return { proj, transcricao };
      } catch (err) {
        // the folder was being renamed: once more at its new place
        if (i >= 2 || err.code !== 'ENOENT') throw err;
        await new Promise((r) => setTimeout(r, 800));
      }
    }
  }

  async pump() {
    if (this.paused || this.current || !this.queue.length) return;
    const job = this.queue.shift();
    this.current = { folder: job.folder, proc: null, stopped: false };
    try {
      await this.process(job);
    } catch (err) {
      if (!this.current.stopped) {
        const message = String(err.message || err).slice(0, 400);
        await this.mark(job.folder, { state: 'error', message }).catch(() => {});
        this.notify({ folder: job.folder, state: 'error', message });
      }
    } finally {
      this.current = null;
      setTimeout(() => this.pump(), 50);
    }
  }

  async process(job) {
    const { force } = job;
    let { folder } = job;
    folder = this.where(folder);
    const proj = await this.readProject(folder);
    if (!proj) throw new Error('A pasta da aula não foi encontrada.');
    const title = proj.title || path.basename(folder);
    const say = (s) => this.notify({ folder: this.where(folder), title, ...s });
    // (the folder may be renamed meanwhile: its paths are looked up when used)
    const transcriptPath = () => path.join(this.where(folder), TRANSCRIPT_FILE);
    const transcriptFile = transcriptPath();
    const cur = this.current;

    // ---- the transcript
    if (force || !fs.existsSync(transcriptFile) || (proj.transcricao || {}).step !== 'textos') {
      if (proj.hasAudio === false) {
        await this.mark(folder, { state: 'skipped', step: 'sem-audio', message: 'A gravação não tem áudio.' });
        say({ state: 'skipped' });
        return;
      }
      // (looked up when used: the lesson may be renamed while this runs)
      const sourceNow = () => {
        const base = this.where(folder);
        const abs = (p) => (p ? path.join(base, p) : null);
        return [abs(proj.originals && proj.originals.main), abs(proj.exports && proj.exports.main)].find((f) => f && fs.existsSync(f));
      };
      if (!sourceNow()) throw new Error('O vídeo da aula não foi encontrado.');
      const found = await this.detect();
      if (!found.ok) throw new Error(`${found.message} Instale o faster-whisper (pip install faster-whisper) ou indique o Python em Configurações → Transcrição.`);
      await this.mark(folder, { state: 'running', step: 'audio', message: '' });
      say({ state: 'running', step: 'audio', pct: 0 });

      const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'gravador-transcricao-'));
      try {
        const wav = path.join(tmp, 'audio.wav');
        const extract = (source) => run(this.ffmpegPath(), ['-y', '-v', 'error', '-i', source, '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', wav], {
          low: true, onSpawn: (p) => { cur.proc = p; },
        });
        let source = sourceNow();
        let a = await extract(source);
        if (a.code !== 0 && !cur.stopped) {
          // renamed just as it started? give the rename a moment, then read it at its new place
          await new Promise((r) => setTimeout(r, 1500));
          const again = sourceNow();
          if (again && again !== source) {
            source = again;
            a = await extract(source);
          }
        }
        if (cur.stopped) return;
        if (a.code !== 0) throw new Error(`Não foi possível ler o áudio da aula. ${lastLine(a.err)}`);
        const json = path.join(tmp, 'transcricao.json');
        const { model } = this.getConfig();
        let device = 'auto';
        for (;;) {
          await this.mark(folder, { state: 'running', step: 'transcricao' });
          let last = Date.now();
          let started = false;
          // A stuck graphics card shows as no progress for a long while: the processor then.
          const watchdog = setInterval(() => {
            if (Date.now() - last > (started ? 4 : 10) * 60000 && cur.proc) { cur.stalled = true; cur.proc.kill(); }
          }, 15000);
          const r = await run(found.python, [...(found.python === 'py' ? ['-3'] : []), '-X', 'utf8', this.scriptPath, wav, json, model || 'medium', device], {
            low: true,
            onSpawn: (p) => { cur.proc = p; },
            onLine: (l) => {
              let m;
              try { m = JSON.parse(l); } catch { return; }
              last = Date.now();
              if (m.stage === 'run') started = true;
              if (m.p != null && m.d) say({ state: 'running', step: 'transcricao', pct: Math.min(0.99, m.p / m.d), device: m.device });
              else if (m.stage) say({ state: 'running', step: 'transcricao', pct: 0, device: m.device });
            },
          });
          clearInterval(watchdog);
          if (cur.stopped) return;
          if (r.code === 0 && fs.existsSync(json)) break;
          if (device === 'auto' && cur.stalled) { cur.stalled = false; device = 'cpu'; continue; }
          throw new Error(`O Whisper não conseguiu transcrever. ${lastLine(r.err) || lastLine(r.out)}`.slice(0, 400));
        }
        const data = JSON.parse(await fsp.readFile(json, 'utf8'));
        await fsp.writeFile(transcriptPath(), toParagraphs(data.segments || []), 'utf8');
        await this.mark(folder, { state: 'running', step: 'textos', file: TRANSCRIPT_FILE, device: data.device, model: data.model });
      } finally {
        await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
      }
    }

    // ---- the texts (titles, description, summary)
    const { apiKey, aiModel } = this.getConfig();
    if (!apiKey) {
      await this.mark(folder, { state: 'done', step: 'sem-textos', message: 'Transcrição pronta. Para os títulos e a descrição, cadastre a chave da OpenAI em Configurações.' });
      say({ state: 'done', texts: false, file: transcriptPath() });
      return;
    }
    say({ state: 'running', step: 'textos', pct: 1 });
    const transcript = await fsp.readFile(transcriptPath(), 'utf8');
    if (transcript.trim().length < 40) {
      await this.mark(folder, { state: 'done', step: 'sem-textos', message: 'A transcrição ficou curta demais para escrever títulos.' });
      say({ state: 'done', texts: false, file: transcriptPath() });
      return;
    }
    let t;
    try {
      t = await writeTexts({ apiKey, model: aiModel || 'gpt-5-mini', transcript, title: /^Aula \d{4}-/.test(title) ? '' : title });
    } catch (err) {
      // The transcript is kept; only the texts are missing.
      await this.mark(folder, { state: 'error', step: 'textos', message: err.message });
      say({ state: 'error', message: err.message, file: transcriptPath() });
      return;
    }
    if (cur.stopped) return;
    const textsFile = path.join(this.where(folder), TEXTS_FILE);
    const body = [
      'Títulos',
      ...t.titulos.map((x, i) => `${i + 1}. ${x}`),
      '',
      `Descrição (${t.descricao.length} caracteres)`,
      t.descricao,
      '',
      `Resumo (${t.resumo.length} caracteres)`,
      t.resumo,
      '',
      'Ferramentas, sites, materiais e prompts citados (para pôr os links na aula)',
      ...(t.citados.length
        ? t.citados.map((c) => `- ${c.nome} (${c.tipo})${c.detalhe ? `: ${c.detalhe}` : ''}${c.prometido ? ' · prometido na aula' : ''}`)
        : ['Nada citado.']),
      '',
    ].join('\n');
    await fsp.writeFile(textsFile, body, 'utf8');
    await this.mark(folder, { state: 'done', step: 'pronto', textsFile: TEXTS_FILE, aiModel: aiModel || 'gpt-5-mini', message: '' });
    say({ state: 'done', texts: true, file: transcriptPath(), textsFile });
  }
}

module.exports = { Transcriber, writeTexts, checkKey, toParagraphs, plain, fit, TRANSCRIPT_FILE, TEXTS_FILE };
