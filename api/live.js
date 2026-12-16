// Real-time voice talk ("คุยสด"): hands the page a one-time ephemeral token for the Gemini Live API.
// The page then streams the child's voice straight to Gemini and plays MIMO's voice as it comes back.
// The real API key never leaves this server. The token works for one session, must be used within a minute,
// and has MIMO's character and the robot's coaching guide locked into it, so the page cannot change them.
//
// Env: GEMINI_API_KEY (required), GEMINI_LIVE_MODEL (optional; otherwise the newest Live model the key can use),
//      GEMINI_LIVE_VOICE (optional prebuilt voice), MIMO_LIVE_DAILY_CAP (sessions per instance per day, default 300).

const { SYSTEM, MODES, PLAY, GAMES, GAME_RULES } = require('./_prompt.js');

// In a game, MIMO puts choices on screen for the child to tap.
const TOOLS = [{ functionDeclarations: [{
  name: 'show_choices',
  description: 'แสดงตัวเลือก 2–4 ข้อบนจอให้เด็กแตะเลือก',
  parameters: { type: 'OBJECT', properties: { choices: { type: 'ARRAY', items: { type: 'OBJECT', properties: { emoji: { type: 'STRING' }, label: { type: 'STRING' } }, required: ['emoji', 'label'] } } }, required: ['choices'] }
}] }];
const API = 'https://generativelanguage.googleapis.com/v1beta';
const VOICE = process.env.GEMINI_LIVE_VOICE || 'Leda';
const DAILY_CAP = +process.env.MIMO_LIVE_DAILY_CAP || 300;
// Per network address. At an event every visitor may share one Wi-Fi address, so these are generous;
// the daily cap and the spending limit in Google AI Studio are the real brakes.
const PER_MIN = +process.env.MIMO_LIVE_PER_MIN || 8, PER_DAY = +process.env.MIMO_LIVE_PER_IP_DAY || 200;
const SESSION_MIN = 5; // the page hangs up after this many minutes; the token dies a little later

// Preferred Live models, best first. Only ones the key can actually use are taken.
const PREFER = [/^gemini-4-live$/, /^gemini-3\.8-live$/, /^gemini-3\.\d+-flash-live/, /native-audio/, /live/];
let modelCache = null, modelAt = 0;
async function liveModel(key) {
  if (process.env.GEMINI_LIVE_MODEL) return process.env.GEMINI_LIVE_MODEL;
  if (modelCache && Date.now() - modelAt < 3600e3) return modelCache;
  const names = [];
  let page = '';
  for (let i = 0; i < 5; i++) {
    const r = await fetch(`${API}/models?pageSize=200${page ? '&pageToken=' + page : ''}`, { headers: { 'x-goog-api-key': key } });
    const j = await r.json().catch(() => ({}));
    (j.models || []).forEach(m => {
      if ((m.supportedGenerationMethods || []).includes('bidiGenerateContent') && !/translate|thinking/.test(m.name)) names.push(m.name.replace(/^models\//, ''));
    });
    if (!j.nextPageToken) break; page = j.nextPageToken;
  }
  for (const re of PREFER) { const hit = names.filter(n => re.test(n)).sort().reverse()[0]; if (hit) { modelCache = hit; modelAt = Date.now(); return hit; } }
  return null;
}

const hits = new Map();
let day = '', dayCount = 0;
function limited(ip) {
  const now = Date.now(), today = new Date().toISOString().slice(0, 10);
  if (today !== day) { day = today; dayCount = 0; hits.clear(); }
  if (dayCount >= DAILY_CAP) return 'วันนี้ MIMO คุยสดครบโควตาแล้ว ลองพิมพ์คุยแทนได้นะ';
  const h = hits.get(ip) || { min: [], n: 0 };
  h.min = h.min.filter(t => now - t < 60000);
  if (h.min.length >= PER_MIN) return 'เพิ่งวางสายไป รอแป๊บนึงแล้วค่อยโทรหา MIMO ใหม่นะ';
  if (h.n >= PER_DAY) return 'วันนี้คุยสดกันเยอะแล้ว พรุ่งนี้มาคุยกันใหม่นะ';
  h.min.push(now); h.n++; hits.set(ip, h); dayCount++;
  return null;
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
  const game = GAMES[b && b.game] ? b.game : null;
  const mode = game ? GAMES[game][1] : MODES[b && b.mode] ? b.mode : 'logic';
  const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'x';
  const stop = limited(ip);
  if (stop) return send(429, { error: 'limit', text: stop });

  try {
    const model = await liveModel(key);
    if (!model) return send(502, { error: 'no_live_model' });
    const speechConfig = { voiceConfig: { prebuiltVoiceConfig: { voiceName: VOICE } } };
    if (/^gemini-(4|3\.8)-live/.test(model)) speechConfig.languageCode = 'th-TH';
    const setup = {
      model: 'models/' + model,
      generationConfig: { responseModalities: ['AUDIO'], speechConfig },
      systemInstruction: { parts: [{ text: SYSTEM + '\n\n' + MODES[mode] + PLAY +
        (game ? '\n\nเกมที่กำลังเล่น: "' + GAMES[game][0] + '" ' + GAMES[game][2] + GAME_RULES : '') +
        '\nนี่คือการคุยด้วยเสียงแบบสด พูดเป็นภาษาไทยเสมอ ตอบสั้น ๆ เป็นธรรมชาติ ทีละ 1–2 ประโยค แล้วรอฟังเด็ก ถ้าได้ยินไม่ชัด ให้ถามซ้ำอย่างใจดี เด็กอาจพูดช้า หยุดคิด หรือพูดไม่ชัด ให้รอและเดาความหมายอย่างใจดี' +
        (game ? '' : ' เริ่มด้วยการทักทายสั้น ๆ แล้วถามว่าวันนี้อยากคุยหรือเล่นอะไร พร้อมเสนอไอเดียหนึ่งอย่างจากความถนัดของตัวเอง') }] },
      inputAudioTranscription: {},
      outputAudioTranscription: {},
      ...(game ? { tools: TOOLS } : {}),
      // children pause to think: wait a little longer before deciding they have finished
      realtimeInputConfig: { automaticActivityDetection: { endOfSpeechSensitivity: 'END_SENSITIVITY_LOW', silenceDurationMs: 900 } }
    };
    const now = Date.now();
    const r = await fetch(`${API}/auth_tokens`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify({
        uses: 1,
        expireTime: new Date(now + (SESSION_MIN + 2) * 60e3).toISOString(),
        newSessionExpireTime: new Date(now + 60e3).toISOString(),
        bidiGenerateContentSetup: setup
      })
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.name) return send(502, { error: 'token', status: r.status, detail: ((j.error || {}).message || '').slice(0, 200) });
    return send(200, { token: j.name, setup, minutes: SESSION_MIN });
  } catch (e) {
    return send(502, { error: 'live' });
  }
};
