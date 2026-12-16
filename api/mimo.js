// "Talk to MIMO": the page sends what the child said, Gemini answers as MIMO, and Gemini TTS reads the answer aloud.
// The API key stays here on the server (Vercel env GEMINI_API_KEY); the page never sees it.
// Nothing is stored: each request carries the last few turns and is forgotten once answered.
//
// Env (Vercel → Project → Settings → Environment Variables):
//   GEMINI_API_KEY     required
//   GEMINI_MODEL       optional, text model (default below, then gemini-flash-latest if that one is gone)
//   GEMINI_TTS_MODEL   optional, speech model ('off' = no Gemini voice; the page then uses the device voice)
//   GEMINI_TTS_VOICE   optional, prebuilt voice name
//   MIMO_DAILY_CAP     optional, answers per server instance per day (default 1500)

const TEXT_MODELS = [process.env.GEMINI_MODEL || 'gemini-3.7-flash', 'gemini-flash-latest'];
const TTS_MODEL = process.env.GEMINI_TTS_MODEL || 'gemini-3.8-flash-lite-tts';
const TTS_VOICE = process.env.GEMINI_TTS_VOICE || 'Leda';
const DAILY_CAP = +process.env.MIMO_DAILY_CAP || 1500;
// per network address; visitors at an event may all share one Wi-Fi address
const PER_MIN = 30, PER_DAY = 600, MAX_IN = 300, MAX_TURNS = 8, MAX_OUT = 320;

const { SYSTEM, MODES, PLAY } = require('./_prompt.js');

const SAFETY = ['HARM_CATEGORY_HARASSMENT', 'HARM_CATEGORY_HATE_SPEECH', 'HARM_CATEGORY_SEXUALLY_EXPLICIT', 'HARM_CATEGORY_DANGEROUS_CONTENT']
  .map(category => ({ category, threshold: 'BLOCK_LOW_AND_ABOVE' }));
const FALLBACK = 'เรื่องนี้ MIMO ขอให้หนูไปถามพ่อแม่หรือคุณครูนะ มาคุยเรื่องอื่นที่สนุก ๆ กันดีกว่า หนูชอบสัตว์อะไรที่สุด?';

// Best-effort limits. They live in this instance's memory, so a cold start resets them;
// set a spending limit in Google AI Studio as the hard stop.
const hits = new Map();
let day = '', dayCount = 0;
function limited(ip) {
  const now = Date.now(), today = new Date().toISOString().slice(0, 10);
  if (today !== day) { day = today; dayCount = 0; hits.clear(); }
  if (dayCount >= DAILY_CAP) return 'วันนี้ MIMO คุยครบโควตาแล้ว พรุ่งนี้มาคุยกันใหม่นะ';
  const h = hits.get(ip) || { min: [], n: 0 };
  h.min = h.min.filter(t => now - t < 60000);
  if (h.min.length >= PER_MIN) return 'MIMO ขอพักหายใจแป๊บนึงนะ อีกสักนาทีค่อยคุยต่อ';
  if (h.n >= PER_DAY) return 'วันนี้เราคุยกันเยอะมากแล้ว พรุ่งนี้มาคุยกันใหม่นะ';
  h.min.push(now); h.n++; hits.set(ip, h); dayCount++;
  if (hits.size > 5000) hits.delete(hits.keys().next().value);
  return null;
}

const clean = s => String(s || '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, MAX_IN);

async function gemini(model, body, key) {
  const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': key }, body: JSON.stringify(body)
  });
  const j = await r.json().catch(() => ({}));
  return { ok: r.ok, status: r.status, j };
}

async function answer(contents, key, mode) {
  const body = {
    systemInstruction: { parts: [{ text: SYSTEM + "\n\n" + (MODES[mode] || MODES.logic) + PLAY }] }, contents, safetySettings: SAFETY,
    generationConfig: { temperature: 0.8, maxOutputTokens: 1024 }
  };
  for (const model of TEXT_MODELS) {
    const r = await gemini(model, body, key);
    if (r.status === 404) continue; // model name not offered (any more): try the next one
    if (!r.ok) throw Object.assign(new Error('gemini ' + r.status), { status: r.status });
    const c = (r.j.candidates || [])[0];
    const text = ((c && c.content && c.content.parts) || []).map(p => p.thought ? '' : p.text || '').join('').trim();
    return text || FALLBACK; // empty = blocked by the safety filter
  }
  throw Object.assign(new Error('no text model'), { status: 404 });
}

// Gemini TTS returns raw 16-bit PCM; wrap it in a WAV header so any browser can play it.
function wav(pcm, rate) {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + pcm.length, 4); h.write('WAVE', 8); h.write('fmt ', 12);
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

async function speech(text, key) {
  if (TTS_MODEL === 'off') return null;
  const r = await gemini(TTS_MODEL, {
    contents: [{ parts: [{ text: 'พูดด้วยน้ำเสียงร่าเริง อบอุ่น แบบพี่ที่คุยกับเด็กเล็ก: ' + text }] }],
    generationConfig: { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: TTS_VOICE } } } }
  }, key);
  if (!r.ok) return null;
  const part = (((r.j.candidates || [])[0] || {}).content || { parts: [] }).parts.find(p => p.inlineData);
  if (!part) return null;
  const mime = part.inlineData.mimeType || '', rate = +(mime.match(/rate=(\d+)/) || [])[1] || 24000;
  const raw = Buffer.from(part.inlineData.data, 'base64');
  return /wav/i.test(mime) ? raw.toString('base64') : wav(raw, rate).toString('base64');
}

module.exports = async (req, res) => {
  res.setHeader('cache-control', 'no-store');
  const send = (code, o) => res.status(code).json(o);
  if (req.method !== 'POST') return send(405, { error: 'method' });
  const origin = req.headers.origin;
  if (origin && origin.replace(/^https?:\/\//, '') !== req.headers.host) return send(403, { error: 'origin' });
  const key = process.env.GEMINI_API_KEY;
  if (!key) return send(503, { error: 'no_key' });

  let b = req.body;
  if (typeof b === 'string') { try { b = JSON.parse(b); } catch { b = {}; } }
  const msg = clean(b && b.message);
  if (!msg) return send(400, { error: 'empty' });
  const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'x';
  const stop = limited(ip);
  if (stop) return send(429, { error: 'limit', text: stop });

  const past = (Array.isArray(b.history) ? b.history : []).slice(-MAX_TURNS)
    .map(t => ({ role: t && t.role === 'mimo' ? 'model' : 'user', parts: [{ text: clean(t && t.text) }] }))
    .filter(t => t.parts[0].text);
  while (past.length && past[0].role !== 'user') past.shift();

  try {
    let text = await answer([...past, { role: 'user', parts: [{ text: msg }] }], key, String(b.mode || ''));
    text = text.replace(/[*#_`>]/g, '').replace(/\s+/g, ' ').trim();
    if (text.length > MAX_OUT) text = text.slice(0, MAX_OUT).replace(/[^ ]*$/, '').trim() || text.slice(0, MAX_OUT);
    let audio = null;
    if (b.voice !== false) { try { audio = await speech(text, key); } catch { audio = null; } }
    return send(200, { text, audio });
  } catch (e) {
    return send(502, { error: 'gemini', status: e.status || 0 });
  }
};
