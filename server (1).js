// BlueprintCheck AI — сервер без внешних зависимостей (нужен Node.js 18+).
// Раздаёт страницу и проксирует анализ чертежей в Gemini.
// Ключ API берётся из .env и НИКОГДА не попадает в браузер.

import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { SYSTEM_PROMPT, buildUserPrompt } from './review-prompt.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ---------- загрузка .env ----------
try {
  const envPath = path.join(__dirname, '.env');
  if (fs.existsSync(envPath)) {
    for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/i);
      if (!m || line.trim().startsWith('#')) continue;
      const val = m[2].replace(/^['"]|['"]$/g, '');
      if (process.env[m[1]] === undefined) process.env[m[1]] = val;
    }
  }
} catch (e) { console.error('Не удалось прочитать .env:', e.message); }

const PORT = Number(process.env.PORT) || 3000;
const API_KEY = process.env.GEMINI_API_KEY || '';
// Можно указать несколько моделей через запятую: сервер пробует их по порядку,
// если Google сообщает, что модель недоступна (404).
const MODELS = (process.env.GEMINI_MODEL || 'gemini-3.7-flash,gemini-3.6-flash,gemini-3.5-flash-lite')
  .split(',').map(m => m.trim()).filter(Boolean);
const API_BASE = (process.env.GEMINI_API_BASE || 'https://generativelanguage.googleapis.com/v1beta').replace(/\/$/, '');
const MAX_BODY_BYTES = (Number(process.env.MAX_BODY_MB) || 30) * 1024 * 1024;
const RATE_LIMIT = Number(process.env.RATE_LIMIT_PER_HOUR) || 30; // проверок в час с одного IP
const DAILY_CAP = Number(process.env.MAX_ANALYSES_PER_DAY) || 150; // общий потолок в сутки: защита бесплатной квоты Gemini от чужих запросов

// ---------- схема ответа Gemini ----------
const S = { STRING: 'STRING', INT: 'INTEGER', OBJ: 'OBJECT', ARR: 'ARRAY', BOOL: 'BOOLEAN' };
const RESPONSE_SCHEMA = {
  type: S.OBJ,
  properties: {
    isDrawing: { type: S.BOOL },
    notDrawingReason: { type: S.STRING },
    documentType: { type: S.STRING },
    score: { type: S.INT },
    scoreLabel: { type: S.STRING },
    summary: { type: S.STRING },
    limitations: { type: S.STRING },
    issues: {
      type: S.ARR,
      items: {
        type: S.OBJ,
        properties: {
          id: { type: S.STRING },
          severity: { type: S.STRING, enum: ['critical', 'warning', 'missing'] },
          category: { type: S.STRING },
          title: { type: S.STRING },
          location: { type: S.STRING },
          explanation: { type: S.STRING },
          risks: { type: S.STRING },
          recommendation: { type: S.STRING },
          normRef: { type: S.STRING },
          confidence: { type: S.STRING, enum: ['high', 'medium', 'low'] },
          page: { type: S.INT },
          bbox: { type: S.ARR, items: { type: S.INT } },
          evidence: { type: S.STRING }
        },
        required: ['id', 'severity', 'category', 'title', 'location', 'explanation', 'recommendation', 'normRef', 'confidence']
      }
    },
    checklist: {
      type: S.ARR,
      items: {
        type: S.OBJ,
        properties: {
          id: { type: S.STRING },
          label: { type: S.STRING },
          status: { type: S.STRING, enum: ['ok', 'warn', 'fail'] },
          note: { type: S.STRING }
        },
        required: ['id', 'label', 'status', 'note']
      }
    }
  },
  required: ['isDrawing', 'documentType', 'score', 'scoreLabel', 'summary', 'limitations', 'issues', 'checklist']
};

// ---------- утилиты ----------
class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const hits = new Map(); // ip -> [timestamps]
let dayKey = '', dayCount = 0;
// Не чертёж — не наказываем пользователя часовым лимитом (суточный потолок сайта остаётся: он защищает квоту Gemini)
function refundHourly(ip) { const arr = hits.get(ip); if (arr && arr.length) arr.pop(); }
function checkRateLimit(ip) {
  const now = Date.now();
  const today = new Date().toISOString().slice(0, 10);
  if (today !== dayKey) { dayKey = today; dayCount = 0; }
  if (dayCount >= DAILY_CAP) throw new HttpError(429, 'Сегодня сервис достиг суточного лимита проверок. Попробуйте завтра.');
  const arr = (hits.get(ip) || []).filter(t => now - t < 3600_000);
  if (arr.length >= RATE_LIMIT) throw new HttpError(429, `Лимит проверок исчерпан (${RATE_LIMIT} в час). Попробуйте позже.`);
  arr.push(now);
  hits.set(ip, arr);
  dayCount++;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > MAX_BODY_BYTES) { reject(new HttpError(413, 'Файл слишком большой для проверки.')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

const str = (v, max) => String(v ?? '').slice(0, max);

function validateInput(raw) {
  let b;
  try { b = JSON.parse(raw); } catch { throw new HttpError(400, 'Некорректный JSON.'); }
  const fileExt = String(b.fileExt || '').toLowerCase();
  if (!['pdf', 'dxf', 'dwg'].includes(fileExt)) throw new HttpError(400, 'Поддерживаются только PDF, DXF, DWG.');
  const images = (Array.isArray(b.images) ? b.images : []).slice(0, 5).map(i => ({
    pageNum: Number.isInteger(i.pageNum) ? i.pageNum : 1,
    mime: i.mime === 'image/png' ? 'image/png' : 'image/jpeg',
    data: String(i.data || ''),
    label: str(i.label, 80)
  })).filter(i => i.data.length > 100 && /^[A-Za-z0-9+/=]+$/.test(i.data.slice(0, 2000)));
  // Исходный DWG/DXF для серверного преобразования (только если сервер это умеет)
  let cadBuf = null;
  if (b.cad && typeof b.cad.data === 'string' && (fileExt === 'dwg' || fileExt === 'dxf') && cad[fileExt]) {
    cadBuf = Buffer.from(b.cad.data, 'base64');
    if (cadBuf.length < 100) throw new HttpError(400, 'Файл пустой или повреждён.');
    if (fileExt === 'dwg' && cadBuf.subarray(0, 2).toString('latin1') !== 'AC') throw new HttpError(400, 'Этот файл не похож на DWG.');
  }
  return {
    fileName: str(b.fileName, 200) || 'drawing',
    fileExt,
    text: str(b.text, 60000),
    images,
    cad: cadBuf,
    totalPages: Number.isInteger(b.totalPages) ? b.totalPages : 0,
    grid: b.grid === true
  };
}

// ---------- вызов Gemini (потоковый режим) ----------
// Почему раньше было «150 секунд и локальный движок»:
//  1) Gemini 3.x по умолчанию «размышляет» на уровне medium (долго до первого токена);
//  2) ответ приходил одним куском: пока он не готов целиком, соединение «молчит»;
//  3) ответ был очень объёмным (до 40 замечаний с длинными текстами);
//  4) хостинги обрывают HTTP-запрос, который висит дольше ~60–100 с.
// Теперь: стриминг (видим, что модель жива), thinking=low, короткий ответ,
// фоновая задача + опрос статуса (браузер не держит один длинный запрос).

const FIRST_BYTE_MS = (Number(process.env.GEMINI_FIRST_BYTE_SEC) || 100) * 1000; // ждать первый кусочек ответа
const IDLE_MS = (Number(process.env.GEMINI_IDLE_SEC) || 60) * 1000;              // пауза между кусочками
const TOTAL_BUDGET_MS = (Number(process.env.GEMINI_TOTAL_SEC) || 420) * 1000;    // весь анализ, включая запасные модели
const THINKING = String(process.env.GEMINI_THINKING || 'low').toLowerCase();     // off | minimal | low | medium | high
const MAX_OUTPUT_TOKENS = Number(process.env.GEMINI_MAX_OUTPUT_TOKENS) || 12000;

const unavailable = new Set();   // модели, которые вернули 404
const noThinkingCfg = new Set(); // модели, которые не приняли thinkingConfig

function thinkingConfigFor(model) {
  if (THINKING === 'default' || noThinkingCfg.has(model)) return null;
  if (/gemini-2\.5/.test(model)) {
    // 2.5 использует бюджет токенов; Flash-Lite по умолчанию не думает
    if (/flash-lite/.test(model)) return null;
    const budget = { off: model.includes('pro') ? 128 : 0, minimal: 128, low: 1024, medium: 4096, high: -1 }[THINKING];
    return budget === undefined ? null : { thinkingBudget: budget };
  }
  if (/gemini-3/.test(model)) {
    let level = THINKING === 'off' ? 'minimal' : THINKING;
    // у Gemini 3.7/3.8 Flash уровень minimal не поддерживается (будет ошибка)
    if (level === 'minimal' && /gemini-3\.[78]/.test(model)) level = 'low';
    return ['minimal', 'low', 'medium', 'high'].includes(level) ? { thinkingLevel: level } : null;
  }
  return null;
}

function mapHttpError(status, detail, retryAfterSec) {
  console.error(`[gemini] HTTP ${status}: ${detail}`);
  if (status === 400 && /API key|API_KEY/i.test(detail)) return new HttpError(502, 'Gemini отклонил API-ключ. Проверьте GEMINI_API_KEY в .env.');
  if (status === 400 && /thinking/i.test(detail)) { const e = new HttpError(502, 'Модель не поддерживает выбранный режим thinking.'); e.thinkingUnsupported = true; return e; }
  if (status === 401 || status === 403) return new HttpError(502, 'Gemini отказал в доступе: ключ недействителен, не включён API или регион не поддерживается.');
  if (status === 404) { const e = new HttpError(502, `Модель недоступна для этого ключа.`); e.modelUnavailable = true; return e; }
  if (status === 429) {
    const e = new HttpError(429, 'Превышена квота Gemini (бесплатный тариф: лимит запросов/токенов в минуту или в сутки).');
    e.quota = true; e.retryAfterSec = retryAfterSec || 0;
    return e;
  }
  if (status === 500 || status === 503) { const e = new HttpError(503, 'Серверы Gemini перегружены.'); e.retryable = true; return e; }
  return new HttpError(502, `Ошибка Gemini (${status}). ${String(detail).slice(0, 200)}`);
}

// Достаём JSON из ответа; если ответ обрезан (MAX_TOKENS) — сохраняем всё, что успело сформироваться.
function parseModelJson(text) {
  const clean = text.replace(/^\s*```(?:json)?\s*|\s*```\s*$/g, '');
  try { return JSON.parse(clean); } catch {}
  const cuts = []; const stack = []; let inStr = false, esc = false;
  for (let i = 0; i < clean.length; i++) {
    const c = clean[i];
    if (inStr) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false; continue; }
    if (c === '"') inStr = true;
    else if (c === '{' || c === '[') stack.push(c);
    else if (c === '}' || c === ']') { stack.pop(); cuts.push({ i: i + 1, stack: stack.slice() }); }
  }
  for (let k = cuts.length - 1, tries = 0; k >= 0 && tries < 60; k--, tries++) {
    const closers = cuts[k].stack.reverse().map(s => (s === '{' ? '}' : ']')).join('');
    try { return JSON.parse(clean.slice(0, cuts[k].i) + closers); } catch {}
  }
  return null;
}

async function callGeminiModel(input, model, deadline, job) {
  const parts = [];
  for (const img of input.images) {
    parts.push({ text: `Лист ${img.pageNum}${img.label ? ' (' + img.label + ')' : ''}${input.grid ? ' (на изображении нанесена координатная сетка 0–1000)' : ''}:` });
    parts.push({ inlineData: { mimeType: img.mime, data: img.data } });
  }
  parts.push({ text: buildUserPrompt(input) });

  const generationConfig = {
    responseMimeType: 'application/json',
    responseSchema: RESPONSE_SCHEMA,
    maxOutputTokens: MAX_OUTPUT_TOKENS
  };
  const tc = thinkingConfigFor(model);
  if (tc) generationConfig.thinkingConfig = tc;

  const body = {
    systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
    contents: [{ role: 'user', parts }],
    generationConfig
  };

  const ctrl = new AbortController();
  let timer, abortReason = '';
  const left = () => Math.max(1000, deadline - Date.now());
  const arm = (ms, reason) => {
    clearTimeout(timer);
    timer = setTimeout(() => { abortReason = reason; ctrl.abort(); }, Math.min(ms, left()));
  };

  let text = '', finish = '', blockReason = '';
  try {
    arm(FIRST_BYTE_MS, 'first');
    let r;
    try {
      r = await fetch(`${API_BASE}/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': API_KEY },
        body: JSON.stringify(body),
        signal: ctrl.signal
      });
    } catch (e) {
      if (abortReason) throw e;
      throw new HttpError(502, 'Не удалось связаться с Gemini: ' + (e.cause?.code || e.message));
    }

    if (!r.ok) {
      let detail = '';
      try { detail = (await r.json())?.error?.message || ''; } catch {}
      const ra = Number(r.headers.get('retry-after')) || Number((detail.match(/retry in ([\d.]+)s/i) || [])[1]) || 0;
      throw mapHttpError(r.status, detail, ra);
    }

    if (job) job.stage = 'Gemini анализирует чертёж…';
    const dec = new TextDecoder();
    let buf = '';
    const handleEvent = (ev) => {
      const data = ev.split('\n').filter(l => l.startsWith('data:')).map(l => l.slice(5).trim()).join('');
      if (!data) return;
      let j; try { j = JSON.parse(data); } catch { return; }
      if (j.error) throw mapHttpError(j.error.code || 500, j.error.message || '', 0);
      if (j.promptFeedback?.blockReason) blockReason = j.promptFeedback.blockReason;
      const cand = j.candidates?.[0];
      for (const p of cand?.content?.parts || []) if (p.text && !p.thought) text += p.text;
      if (cand?.finishReason) finish = cand.finishReason;
      if (job) { job.chars = text.length; if (text.length) job.stage = 'Gemini формирует отчёт…'; }
    };
    arm(IDLE_MS, 'idle');
    for await (const chunk of r.body) {
      arm(IDLE_MS, 'idle');
      buf = (buf + dec.decode(chunk, { stream: true })).replace(/\r\n/g, '\n');
      let idx;
      while ((idx = buf.indexOf('\n\n')) >= 0) { const ev = buf.slice(0, idx); buf = buf.slice(idx + 2); handleEvent(ev); }
    }
    if (buf.trim()) handleEvent(buf);
  } catch (e) {
    if (abortReason) {
      const err = new HttpError(504, abortReason === 'first'
        ? `Gemini не начал отвечать за ${Math.round(FIRST_BYTE_MS / 1000)} с.`
        : 'Gemini перестал присылать ответ (завис).');
      err.timeout = true;
      throw err;
    }
    throw e;
  } finally { clearTimeout(timer); }

  if (!text.trim()) {
    const why = blockReason || finish || 'пустой ответ';
    const err = new HttpError(502, `Gemini не вернул результат (${why}).`);
    if (finish === 'MAX_TOKENS') err.badJson = true;
    throw err;
  }
  const parsed = parseModelJson(text);
  if (!parsed || typeof parsed !== 'object') {
    const err = new HttpError(502, 'Gemini вернул некорректный JSON (возможно, ответ обрезан).');
    err.badJson = true;
    throw err;
  }
  if (finish === 'MAX_TOKENS') console.warn(`[gemini] ${model}: ответ обрезан по лимиту токенов, сохранено то, что успело сформироваться`);
  return parsed;
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function callGemini(input, job) {
  const deadline = Date.now() + TOTAL_BUDGET_MS;
  let order = MODELS.filter(m => !unavailable.has(m));
  if (!order.length) { unavailable.clear(); order = [...MODELS]; }
  const errors = [];
  for (const model of order) {
    for (let attempt = 1; attempt <= 2; attempt++) {
      if (deadline - Date.now() < 8000) break;
      try {
        if (job) { job.model = model; job.chars = 0; job.stage = `Отправка в ${model}…`; }
        return await callGeminiModel(input, model, deadline, job);
      } catch (e) {
        if (!e.status) e.status = 502;
        if (e.thinkingUnsupported && !noThinkingCfg.has(model)) { noThinkingCfg.add(model); attempt--; continue; }
        if (e.modelUnavailable) unavailable.add(model);
        const last = attempt === 2;
        console.error(`[gemini] ${model} (попытка ${attempt}): ${e.message}`);
        errors.push({ model, e });
        if (e.quota && e.retryAfterSec && e.retryAfterSec <= 20 && !last) { await sleep(e.retryAfterSec * 1000 + 500); continue; }
        if ((e.retryable || e.badJson) && !last) { await sleep(4000); continue; }
        if (e.modelUnavailable || e.retryable || e.timeout || e.quota || e.badJson) break; // следующая модель
        throw e; // ключ/доступ: смысла пробовать другие модели нет
      }
    }
  }
  if (!errors.length) throw new HttpError(504, 'Время анализа вышло.');
  const first = errors[0].e;
  const summary = [...new Map(errors.map(x => [x.model, x.e.message])).entries()].map(([m, msg]) => `${m}: ${msg}`).join(' | ');
  const err = new HttpError(first.status, summary);
  throw err;
}

// ---------- фоновые задачи ----------
const jobs = new Map();
const MAX_PARALLEL_JOBS = Number(process.env.MAX_PARALLEL_JOBS) || 2;

function runningJobs() { let n = 0; for (const j of jobs.values()) if (j.status === 'running') n++; return n; }

// ---------- преобразование DWG/DXF в картинки для ИИ ----------
// DWG -> DXF: LibreDWG (dwg2dxf); DXF -> JPEG: ezdxf + matplotlib (converter/dxf_render.py).
// Gemini не читает DWG/DXF напрямую, поэтому чертёж превращается в изображения, как PDF.
const PYTHON = process.env.PYTHON_BIN || 'python3';
const DWG2DXF = process.env.DWG2DXF_BIN || 'dwg2dxf';
const CONVERTER = process.env.CAD_CONVERTER || path.join(__dirname, 'converter', 'dxf_render.py');
const CONVERT_TIMEOUT_MS = (Number(process.env.CAD_TIMEOUT_SEC) || 120) * 1000;
const CAD_MEM_MB = Number(process.env.CAD_MEM_MB) || 700;
const cad = { dxf: false, dwg: false };

function run(cmd, args, timeoutMs) {
  return new Promise(resolve => {
    let out = '', err = '', timedOut = false;
    let p;
    try { p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] }); }
    catch (e) { return resolve({ code: -1, out, err: e.message, timedOut, missing: true }); }
    const t = setTimeout(() => { timedOut = true; p.kill('SIGKILL'); }, timeoutMs);
    p.stdout.on('data', d => { if (out.length < 8e6) out += d; });
    p.stderr.on('data', d => { if (err.length < 2e5) err += d; });
    p.on('error', e => { clearTimeout(t); resolve({ code: -1, out, err: e.message, timedOut, missing: e.code === 'ENOENT' }); });
    p.on('close', code => { clearTimeout(t); resolve({ code, out, err, timedOut }); });
  });
}

if (process.env.CAD_ENABLED !== '0') {
  (async () => {
    const r = await run(PYTHON, ['-c', 'import ezdxf, matplotlib'], 30000);
    cad.dxf = r.code === 0;
    if (cad.dxf) { const d = await run(DWG2DXF, ['--version'], 10000); cad.dwg = d.code === 0 && !d.missing; }
    console.log(`[cad] DXF: ${cad.dxf ? 'да' : 'нет'} | DWG: ${cad.dwg ? 'да' : 'нет'}${cad.dxf ? '' : ' (нет python/ezdxf/matplotlib — CAD-файлы идут по упрощённой схеме)'}`);
  })();
}

let convertChain = Promise.resolve(); // тяжёлая конвертация идёт по одному файлу за раз
const withConvertLock = fn => { const p = convertChain.then(() => fn()); convertChain = p.catch(() => {}); return p; };

async function convertCad(input, job) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'bpc-'));
  try {
    const dxfPath = path.join(dir, 'in.dxf');
    if (input.fileExt === 'dwg') {
      const dwgPath = path.join(dir, 'in.dwg');
      await fsp.writeFile(dwgPath, input.cad);
      job.stage = 'Преобразование DWG → DXF…';
      // Каскад попыток: сначала как есть, затем с явным указанием версии DXF (помогает с «капризными» DWG)
      const attempts = process.env.DWG2DXF_AS ? [process.env.DWG2DXF_AS] : ['', 'r2000', 'r2013'];
      let ok = false, lastErr = '';
      for (const as of attempts) {
        await fsp.rm(dxfPath, { force: true }).catch(() => {});
        const args = ['-y', ...(as ? ['--as', as] : []), '-o', dxfPath, dwgPath];
        const r = await run(DWG2DXF, args, CONVERT_TIMEOUT_MS);
        if (r.timedOut) throw new HttpError(422, 'Преобразование DWG заняло слишком много времени. Сохраните чертёж в PDF и загрузите его.');
        ok = fs.existsSync(dxfPath) && fs.statSync(dxfPath).size > 200;
        if (ok) { if (as) console.log(`[cad] DWG прочитан с --as ${as}`); break; }
        lastErr = (r.err || '').slice(0, 300);
      }
      if (!ok) {
        console.error('[cad] dwg2dxf не дал результата:', lastErr);
        throw new HttpError(422, 'Не удалось прочитать этот DWG (версия или объекты не поддерживаются конвертером). Сохраните чертёж в PDF и загрузите его.');
      }
    } else {
      await fsp.writeFile(dxfPath, input.cad);
    }
    job.stage = 'Отрисовка чертежа…';
    // Две попытки отрисовки: полная, затем облегчённая (меньше картинка, без фрагментов, упрощённый рисовальщик)
    let res = null, timedOut = false, lastOut = '';
    for (const mode of [{ px: '2200', lite: '' }, { px: '1400', lite: 'lite' }]) {
      const r = await run(PYTHON, [CONVERTER, dxfPath, dir, String(CAD_MEM_MB), mode.px, mode.lite], CONVERT_TIMEOUT_MS);
      lastOut = (r.err || r.out || '').slice(0, 400);
      if (r.timedOut) { timedOut = true; break; } // слишком долго: повтор только затянет ожидание
      try { res = JSON.parse(r.out); } catch { res = null; }
      if (res && res.ok) break;
      console.error(`[cad] отрисовка (${mode.lite || 'полная'}) не удалась:`, res ? res.error : lastOut);
      job.stage = 'Повторная отрисовка упрощённым способом…';
    }
    if (timedOut) throw new HttpError(422, 'Чертёж слишком сложный: отрисовка не уложилась по времени. Сохраните его в PDF и загрузите PDF.');
    if (!res) throw new HttpError(422, 'Не удалось отрисовать чертёж (возможно, не хватило памяти). Сохраните его в PDF и загрузите PDF.');
    if (!res.ok) throw new HttpError(422, `Не удалось преобразовать чертёж: ${res.error}. Сохраните его в PDF и загрузите PDF.`);
    const images = [];
    for (const [i, im] of res.images.entries()) {
      const data = (await fsp.readFile(path.join(dir, path.basename(im.file)))).toString('base64');
      images.push({ pageNum: i + 1, mime: 'image/jpeg', data, label: str(im.label, 80), width: im.width, height: im.height });
    }
    return { images, text: str(res.text, 60000) };
  } finally {
    fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

const MAX_QUEUE = Number(process.env.MAX_QUEUE) || 10;
const queue = []; // ожидающие задачи: { job, input }

function updateQueuePositions() {
  queue.forEach((q, i) => { q.job.stage = `В очереди: вы ${i + 1}-й, ждите освобождения ИИ…`; q.job.position = i + 1; });
}

function pump() {
  while (runningJobs() < MAX_PARALLEL_JOBS && queue.length) {
    const { job, input } = queue.shift();
    runJob(job, input);
  }
  updateQueuePositions();
}

async function runJob(job, input) {
  job.status = 'running';
  job.position = 0;
  job.stage = 'Подготовка…';
  job.startedAt = Date.now(); // время ожидания в очереди не считаем
  const wasCad = !!input.cad;
  try {
    let preview = null;
    if (input.cad) {
      const conv = await withConvertLock(() => convertCad(input, job));
      input.images = conv.images;
      input.text = conv.text;
      input.totalPages = 1;
      preview = conv.images;
      input.cad = null; // освобождаем память
      console.log(`[cad] ${input.fileName}: преобразован в ${conv.images.length} изобр.`);
    }
    const raw = await callGemini(input, job);
    job.report = normalize(raw, input);
    if (job.report.notDrawing) refundHourly(job.ip);
    if (preview && !job.report.notDrawing) job.report.previewPages = preview; // чтобы браузер нарисовал скриншоты замечаний
    job.status = 'done';
    job.stage = 'Готово';
    console.log(`[analyze] ${input.fileName}: готово за ${((Date.now() - job.startedAt) / 1000).toFixed(1)} с (${job.model}), ${job.report.notDrawing ? 'НЕ ЧЕРТЁЖ: ' + job.report.reason : 'замечаний: ' + job.report.issues.length}`);
  } catch (e) {
    job.status = 'error';
    job.error = { status: e.status || 500, message: e.message || 'Внутренняя ошибка' };
    if (wasCad && e.status === 422) refundHourly(job.ip); // файл не прочитался: попытку не засчитываем
    console.error(`[analyze] ${input.fileName}: ошибка — ${job.error.message}`);
  } finally {
    job.finishedAt = Date.now();
    pump();
  }
}

function startJob(input, ip) {
  if (queue.length >= MAX_QUEUE) throw new HttpError(429, 'Сейчас очень много проверок. Повторите через пару минут.');
  const job = { ip, id: crypto.randomUUID(), status: 'queued', position: 0, stage: 'В очереди…', model: '', chars: 0, createdAt: Date.now(), startedAt: Date.now(), finishedAt: 0, report: null, error: null };
  jobs.set(job.id, job);
  queue.push({ job, input });
  pump();
  return job;
}

setInterval(() => {
  const now = Date.now();
  for (const [id, j] of jobs) if ((j.finishedAt && now - j.finishedAt > 30 * 60_000) || now - j.createdAt > 60 * 60_000) jobs.delete(id);
}, 5 * 60_000).unref();

// ---------- нормализация ответа ----------
function normalize(raw, input) {
  // Файл не является чертежом: отчёт не строим, пользователю показываем объяснение
  if (raw.isDrawing === false) {
    return {
      notDrawing: true,
      documentType: str(raw.documentType, 120),
      reason: str(raw.notDrawingReason, 400) || str(raw.summary, 400) || 'Файл не похож на чертёж.'
    };
  }
  const sev = new Set(['critical', 'warning', 'missing']);
  const conf = new Set(['high', 'medium', 'low']);
  const issues = (Array.isArray(raw.issues) ? raw.issues : []).slice(0, 40).map((i, n) => {
    let bbox = Array.isArray(i.bbox) && i.bbox.length === 4 ? i.bbox.map(Number) : null;
    if (bbox && (!bbox.every(Number.isFinite) || bbox[2] <= bbox[0] || bbox[3] <= bbox[1])) bbox = null;
    if (bbox) bbox = bbox.map(v => Math.max(0, Math.min(1000, Math.round(v))));
    return {
      id: str(i.id, 20) || `ERR-${String(n + 1).padStart(2, '0')}`,
      severity: sev.has(i.severity) ? i.severity : 'warning',
      category: str(i.category, 80) || 'Нормоконтроль',
      title: str(i.title, 160),
      location: str(i.location, 200) || 'Чертёж',
      explanation: str(i.explanation, 1500),
      risks: str(i.risks, 600),
      recommendation: str(i.recommendation, 1200),
      normRef: str(i.normRef, 250),
      confidence: conf.has(i.confidence) ? i.confidence : 'medium',
      page: Number.isInteger(i.page) ? i.page : undefined,
      bbox,
      evidence: str(i.evidence, 80)
    };
  });

  const checklist = (Array.isArray(raw.checklist) ? raw.checklist : []).slice(0, 30).map((c, n) => ({
    id: str(c.id, 20) || `CHK-${String(n + 1).padStart(2, '0')}`,
    label: str(c.label, 200),
    status: ['ok', 'warn', 'fail'].includes(c.status) ? c.status : 'warn',
    note: str(c.note, 300)
  }));

  // Балл считаем сами, по числу и тяжести замечаний (не доверяем числу от модели)
  const crit = issues.filter(i => i.severity === 'critical').length;
  const warn = issues.filter(i => i.severity === 'warning').length;
  const miss = issues.filter(i => i.severity === 'missing').length;
  const score = Math.max(5, Math.min(100, 100 - crit * 12 - warn * 5 - miss * 4));
  const scoreLabel = crit > 0 ? 'Требуется доработка' : score >= 90 ? 'Готов к выпуску' : score >= 70 ? 'Нужны правки' : 'Много замечаний';

  let limitations = str(raw.limitations, 600);
  if (input.fileExt === 'dwg' && !/dwg/i.test(limitations)) {
    limitations = ('Содержимое DWG не читается напрямую, проверка выполнена по метаданным. Для полной проверки загрузите PDF или DXF. ' + limitations).trim();
  }

  return {
    documentType: str(raw.documentType, 120),
    score,
    scoreLabel,
    coverage: input.fileExt === 'pdf' ? { analyzed: input.images.length, total: Math.max(input.totalPages || 0, input.images.length) } : null,
    summary: str(raw.summary, 1500) || `Найдено замечаний: ${issues.length}. Краткое резюме модель сформировать не успела.`,
    limitations,
    issues,
    checklist
  };
}

// ---------- маршруты ----------
const PUBLIC_DIR = path.join(__dirname, 'public');

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');

    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      // index.html ищем в public/, а если файлы загрузили в репозиторий «плоско» — рядом с server.js
      const htmlPath = [path.join(PUBLIC_DIR, 'index.html'), path.join(__dirname, 'index.html')].find(f => fs.existsSync(f));
      if (!htmlPath) throw new HttpError(500, 'Не найден index.html: положите его в папку public/ (public/index.html) в репозитории.');
      const html = fs.readFileSync(htmlPath);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(html);
    }

    if (req.method === 'GET' && url.pathname === '/api/health') {
      return sendJson(res, 200, { ok: true, aiConfigured: Boolean(API_KEY), cad, models: MODELS.filter(m => !unavailable.has(m)), thinking: THINKING });
    }

    if (req.method === 'GET' && url.pathname.startsWith('/demo/')) {
      const m = url.pathname.match(/^\/demo\/([A-Za-z0-9_.-]+\.(jpg|png|pdf))$/);
      const file = m && path.join(PUBLIC_DIR, 'demo', m[1]);
      if (!file || !fs.existsSync(file)) throw new HttpError(404, 'Файл не найден');
      const types = { jpg: 'image/jpeg', png: 'image/png', pdf: 'application/pdf' };
      res.writeHead(200, { 'Content-Type': types[m[2]], 'Cache-Control': 'public, max-age=3600', 'X-Content-Type-Options': 'nosniff' });
      return res.end(fs.readFileSync(file));
    }

    if (req.method === 'POST' && url.pathname === '/api/analyze') {
      if (!API_KEY) throw new HttpError(500, 'На сервере не задан GEMINI_API_KEY (файл .env).');
      const ip = req.headers['x-forwarded-for']?.split(',')[0].trim() || req.socket.remoteAddress || 'unknown';
      checkRateLimit(ip);
      const input = validateInput(await readBody(req));
      console.log(`[analyze] ${input.fileName} (${input.fileExt}), изображений: ${input.images.length}, текст: ${input.text.length} симв.`);
      const job = startJob(input, ip); // отвечаем сразу, анализ идёт в фоне
      return sendJson(res, 202, { jobId: job.id });
    }

    if (req.method === 'GET' && url.pathname.startsWith('/api/job/')) {
      const job = jobs.get(url.pathname.slice('/api/job/'.length));
      if (!job) throw new HttpError(404, 'Задача не найдена (возможно, сервер перезапускали). Запустите проверку заново.');
      const out = { status: job.status, stage: job.stage, position: job.position || 0, model: job.model, chars: job.chars, elapsedSec: Math.round(((job.finishedAt || Date.now()) - (job.status === 'queued' ? job.createdAt : job.startedAt)) / 1000) };
      if (job.status === 'done') out.report = job.report;
      if (job.status === 'error') out.error = job.error;
      return sendJson(res, 200, out);
    }

    sendJson(res, 404, { error: 'Не найдено' });
  } catch (e) {
    const status = e.status || 500;
    if (!e.status) console.error(e);
    sendJson(res, status, { error: e.message || 'Внутренняя ошибка сервера' });
  }
});

server.listen(PORT, () => {
  console.log(`BlueprintCheck AI запущен: http://localhost:${PORT}`);
  console.log(`Модели: ${MODELS.join(' → ')} | thinking: ${THINKING} | Ключ Gemini: ${API_KEY ? 'задан' : 'НЕ ЗАДАН (см. .env)'}`);
});
