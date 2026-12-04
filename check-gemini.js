// Диагностика Gemini: node check-gemini.js   (или: npm run check)
// Показывает: 1) какие модели доступны вашему ключу, 2) отвечает ли каждая из ваших
// моделей из GEMINI_MODEL и за сколько секунд, 3) в чём проблема, если не отвечает.
// Ключ в вывод не печатается.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = path.dirname(fileURLToPath(import.meta.url));
try {
  for (const line of fs.readFileSync(path.join(dir, '.env'), 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/i);
    if (!m || line.trim().startsWith('#')) continue;
    if (process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
  }
} catch {}

const KEY = process.env.GEMINI_API_KEY;
const BASE = (process.env.GEMINI_API_BASE || 'https://generativelanguage.googleapis.com/v1beta').replace(/\/$/, '');
const MODELS = (process.env.GEMINI_MODEL || 'gemini-3.7-flash,gemini-3.6-flash,gemini-3.5-flash-lite').split(',').map(s => s.trim()).filter(Boolean);
if (!KEY || KEY === 'your_key_here') { console.error('GEMINI_API_KEY не задан в .env'); process.exit(1); }

const headers = { 'Content-Type': 'application/json', 'x-goog-api-key': KEY };

async function timed(url, init, ms) {
  const t0 = Date.now();
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    const r = await fetch(url, { ...init, signal: ctrl.signal });
    const j = await r.json().catch(() => ({}));
    return { ok: r.ok, status: r.status, json: j, sec: (Date.now() - t0) / 1000 };
  } catch (e) {
    return { ok: false, status: 0, json: {}, sec: (Date.now() - t0) / 1000, err: e.name === 'AbortError' ? `нет ответа за ${ms / 1000} с` : (e.cause?.code || e.message) };
  } finally { clearTimeout(t); }
}

console.log('1) Модели, доступные вашему ключу (generateContent):');
const list = await timed(`${BASE}/models?pageSize=200`, { headers }, 20000);
let available = null;
if (list.ok) {
  available = (list.json.models || []).filter(m => (m.supportedGenerationMethods || []).includes('generateContent')).map(m => m.name.replace(/^models\//, ''));
  console.log('   ' + available.filter(n => /flash|pro/.test(n)).join('\n   '));
} else {
  console.log(`   Не удалось получить список: HTTP ${list.status} ${list.err || list.json?.error?.message || ''}`);
  if (list.status === 400 || list.status === 403) console.log('   → Ключ неверный/отозван или в проекте не включён Generative Language API.');
  if (!list.status) console.log('   → Нет связи с Google (интернет, VPN, регион, прокси).');
}

console.log('\n2) Тест ваших моделей (короткий запрос, thinking=low):');
for (const model of MODELS) {
  if (available && !available.includes(model)) { console.log(`   ✗ ${model}: такой модели нет у вашего ключа — исправьте GEMINI_MODEL`); continue; }
  const level = /gemini-3/.test(model) ? { thinkingConfig: { thinkingLevel: 'low' } } : {};
  const r = await timed(`${BASE}/models/${model}:generateContent`, {
    method: 'POST', headers,
    body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'Ответь одним словом: готов' }] }], generationConfig: { maxOutputTokens: 50, ...level } })
  }, 60000);
  if (r.ok) console.log(`   ✓ ${model}: ответил за ${r.sec.toFixed(1)} с`);
  else {
    const msg = r.err || r.json?.error?.message || '';
    console.log(`   ✗ ${model}: HTTP ${r.status || '—'} ${msg.slice(0, 160)} (${r.sec.toFixed(1)} с)`);
    if (r.status === 429) console.log('     → Исчерпана бесплатная квота этой модели (в минуту или в сутки). Подождите, смените модель или включите billing.');
    if (r.status === 503) console.log('     → Модель перегружена на стороне Google. Помогает запасная модель и повтор.');
  }
}
console.log('\nГотово. Лимиты вашего проекта: https://aistudio.google.com/usage');
