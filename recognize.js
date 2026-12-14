'use strict';
/**
 * 立体几何题图识图 — Vercel Serverless 函数
 * POST /api/recognize  { image: "data:image/png;base64,..." }
 * 识图通过 OpenAI 兼容的视觉模型接口（默认智谱免费视觉模型），
 * 密钥只从环境变量 AI_API_KEY 读取，绝不写进代码或前端。
 */

// 允许较大的 base64 图片请求体（Vercel 平台本身对请求体有上限，
// 超大图片请先压缩；前端已提示 8MB 以内）
module.exports.config = {
  api: { bodyParser: { sizeLimit: '12mb' } }
};

const MAX_IMAGE_BYTES = 8 * 1024 * 1024; // 8MB（解码后）

// ---------- 简单防滥用：按 IP 每日限额 ----------
// 注意：Serverless 函数实例会回收/多开，内存计数不严格、重启清零，
// 只能挡住最粗暴的刷量；正式推广时应换成数据库/Redis 计数。
const usage = new Map(); // ip -> { day: 'YYYY-MM-DD', count: n }
function todayKey() {
  return new Date().toISOString().slice(0, 10);
}
function dailyLimit() {
  return parseInt(process.env.DAILY_LIMIT || '20', 10);
}
function checkLimit(ip) {
  const day = todayKey();
  const rec = usage.get(ip);
  if (!rec || rec.day !== day) {
    usage.set(ip, { day, count: 0 });
    return { ok: true, remaining: dailyLimit() };
  }
  if (rec.count >= dailyLimit()) return { ok: false, remaining: 0 };
  return { ok: true, remaining: dailyLimit() - rec.count };
}
function consumeLimit(ip) {
  const day = todayKey();
  const rec = usage.get(ip) || { day, count: 0 };
  if (rec.day !== day) { rec.day = day; rec.count = 0; }
  rec.count += 1;
  usage.set(ip, rec);
  return Math.max(0, dailyLimit() - rec.count);
}
function clientIp(req) {
  const fwd = req.headers && req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.length) return fwd.split(',')[0].trim();
  return (req.socket && req.socket.remoteAddress) || 'unknown';
}

// ---------- 识图提示词 ----------
const RECOGNIZE_PROMPT = [
  '你是一个立体几何题图识别助手。用户上传一张二维平面上的立体几何图形（棱柱、棱锥、正方体、长方体、圆台、圆锥、球等课本图，可能带顶点字母标注、虚线、辅助线和题干）。',
  '请识别图形并只返回一个 JSON 对象，不要输出任何解释文字，不要用 markdown 代码块包裹。JSON 结构如下：',
  '{"solid_type":"图形类型，如四棱锥/正方体/三棱柱/圆锥",',
  '"vertices":[{"label":"A","x":0,"y":0,"z":0}],',
  '"edges":[{"a":"A","b":"B","type":"solid"}],',
  '"faces":[["A","B","C","D"]],',
  '"known_conditions":["题干已知条件，如 PA垂直底面ABCD"],',
  '"notes":"识别说明或不确定之处"}',
  '要求：',
  '1. vertices 包含图中所有标注顶点（A、B、C、P、E、A1 等），坐标为三维空间坐标，单位任意但比例尽量符合题意：底面放在 z=0 平面，竖直方向为 z 轴。',
  '2. edges 的 type：solid=实线棱，dashed=虚线（被遮挡的棱），aux=辅助线。',
  '3. faces 为各个面的顶点标签数组，按顺序绕面一周。曲面体（圆锥/圆柱）用多边形近似底面，并在 notes 中说明。',
  '4. known_conditions 抄录图中题干的已知条件，没有题干则为空数组。',
  '5. 如果图片不是立体几何图形，返回 {"error":"不是立体几何图形"}。'
].join('\n');

// ---------- JSON 提取与清洗 ----------
function extractJson(text) {
  if (!text) return null;
  let t = String(text).trim();
  t = t.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try { return JSON.parse(t); } catch (e) { /* fall through */ }
  const start = t.indexOf('{');
  const end = t.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try { return JSON.parse(t.slice(start, end + 1)); } catch (e) { return null; }
  }
  return null;
}

function cleanModel(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (raw.error) return { error: String(raw.error) };

  const vertices = [];
  const seen = new Set();
  for (const v of Array.isArray(raw.vertices) ? raw.vertices : []) {
    if (!v || typeof v.label !== 'string' || !v.label.trim()) continue;
    const label = v.label.trim().slice(0, 8);
    if (seen.has(label)) continue;
    const x = Number(v.x), y = Number(v.y), z = Number(v.z);
    if (![x, y, z].every(Number.isFinite)) continue;
    seen.add(label);
    vertices.push({ label, x, y, z });
  }
  if (vertices.length < 3) return null;

  const edges = [];
  const edgeSeen = new Set();
  for (const e of Array.isArray(raw.edges) ? raw.edges : []) {
    if (!e || !seen.has(e.a) || !seen.has(e.b) || e.a === e.b) continue;
    const type = ['solid', 'dashed', 'aux'].includes(e.type) ? e.type : 'solid';
    const key = [e.a, e.b].sort().join('|') + '|' + type;
    if (edgeSeen.has(key)) continue;
    edgeSeen.add(key);
    edges.push({ a: e.a, b: e.b, type });
  }

  const faces = [];
  for (const f of Array.isArray(raw.faces) ? raw.faces : []) {
    if (!Array.isArray(f)) continue;
    const face = f.filter(l => typeof l === 'string' && seen.has(l));
    if (face.length >= 3) faces.push(face);
  }

  const known = (Array.isArray(raw.known_conditions) ? raw.known_conditions : [])
    .filter(s => typeof s === 'string' && s.trim())
    .map(s => s.trim().slice(0, 200))
    .slice(0, 20);

  return {
    solid_type: typeof raw.solid_type === 'string' ? raw.solid_type.slice(0, 50) : '立体图形',
    vertices,
    edges,
    faces,
    known_conditions: known,
    notes: typeof raw.notes === 'string' ? raw.notes.slice(0, 500) : ''
  };
}

// ---------- 调用视觉模型 ----------
async function recognize(imageDataUrl) {
  const apiKey = process.env.AI_API_KEY || '';
  const baseUrl = (process.env.AI_BASE_URL || 'https://open.bigmodel.cn/api/paas/v4').replace(/\/+$/, '');
  const model = process.env.AI_MODEL || 'glm-4.6v-flash';
  const resp = await fetch(baseUrl + '/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': 'Bearer ' + apiKey
    },
    body: JSON.stringify({
      model,
      temperature: 0,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: RECOGNIZE_PROMPT },
            { type: 'image_url', image_url: { url: imageDataUrl } }
          ]
        }
      ]
    })
  });
  if (!resp.ok) {
    const body = await resp.text().catch(() => '');
    throw new Error('识图接口返回 ' + resp.status + (body ? '：' + body.slice(0, 200) : ''));
  }
  const data = await resp.json();
  const text = data && data.choices && data.choices[0] && data.choices[0].message
    ? data.choices[0].message.content
    : '';
  const parsed = extractJson(text);
  const cleaned = cleanModel(parsed);
  if (!cleaned) throw new Error('模型返回内容无法解析为几何结构，请换一张更清晰的图重试');
  if (cleaned.error) {
    const err = new Error(cleaned.error);
    err.userError = true;
    throw err;
  }
  return cleaned;
}

// ---------- 请求体读取（兼容 Vercel 已解析 body 与原始流） ----------
function readBody(req) {
  if (req.body !== undefined && req.body !== null) {
    if (typeof req.body === 'object') return Promise.resolve(req.body);
    try { return Promise.resolve(JSON.parse(String(req.body))); }
    catch (e) { return Promise.reject(new Error('请求格式不对')); }
  }
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > 12 * 1024 * 1024) {
        reject(new Error('图片太大了，请压缩到 8MB 以内再上传'));
        if (req.destroy) req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch (e) { reject(new Error('请求格式不对')); }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, obj) {
  if (typeof res.status === 'function' && typeof res.json === 'function') {
    return res.status(status).json(obj);
  }
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body)
  });
  res.end(body);
}

async function handler(req, res) {
  if (req.method !== 'POST') {
    return sendJson(res, 405, { ok: false, message: 'Method Not Allowed' });
  }
  if (!process.env.AI_API_KEY) {
    return sendJson(res, 503, {
      ok: false,
      code: 'AI_NOT_CONFIGURED',
      message: '识图功能尚未配置：服务器还没有设置 AI_API_KEY。你仍可使用内置示例和手动修改坐标；站长配置好密钥后，上传题图识别即可使用。'
    });
  }
  const ip = clientIp(req);
  const limit = checkLimit(ip);
  if (!limit.ok) {
    return sendJson(res, 429, {
      ok: false,
      code: 'DAILY_LIMIT',
      message: '今天的免费识别次数已用完（每日 ' + dailyLimit() + ' 次），明天再来，或先用内置示例练习。'
    });
  }

  let payload;
  try {
    payload = await readBody(req);
  } catch (e) {
    return sendJson(res, 400, { ok: false, message: e.message || '请求格式不对' });
  }

  const image = payload && payload.image;
  if (typeof image !== 'string' || !/^data:image\/(png|jpe?g|webp|gif);base64,/.test(image)) {
    return sendJson(res, 400, { ok: false, message: '请上传 PNG / JPG / WebP / GIF 图片' });
  }
  const approxBytes = Math.floor((image.length - image.indexOf(',') - 1) * 3 / 4);
  if (approxBytes > MAX_IMAGE_BYTES) {
    return sendJson(res, 413, { ok: false, message: '图片太大了，请压缩到 8MB 以内再上传' });
  }

  try {
    const model = await recognize(image);
    const remaining = consumeLimit(ip);
    return sendJson(res, 200, { ok: true, model, remaining_today: remaining });
  } catch (e) {
    return sendJson(res, e.userError ? 422 : 502, {
      ok: false,
      message: e.message || '识别失败，请稍后再试'
    });
  }
}

module.exports = handler;
module.exports.config = {
  api: { bodyParser: { sizeLimit: '12mb' } }
};
module.exports._internals = { extractJson, cleanModel };
