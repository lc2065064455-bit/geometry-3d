'use strict';
/**
 * 立体几何题图转 3D — 独立网站版 MVP
 * 零 npm 依赖：Node.js 原生 http 服务。
 * 识图通过 OpenAI 兼容的视觉模型接口，密钥只从环境变量读取，
 * 绝不写进代码或前端。
 */
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = parseInt(process.env.PORT || '3000', 10);
const AI_API_KEY = process.env.AI_API_KEY || '';
const AI_BASE_URL = (process.env.AI_BASE_URL || 'https://open.bigmodel.cn/api/paas/v4').replace(/\/+$/, '');
const AI_MODEL = process.env.AI_MODEL || 'glm-4.6v-flash';
const DAILY_LIMIT = parseInt(process.env.DAILY_LIMIT || '20', 10);
const MAX_IMAGE_BYTES = 8 * 1024 * 1024; // 8MB（解码后）
const MAX_BODY_BYTES = 12 * 1024 * 1024; // base64 膨胀后上限

const PUBLIC_DIR = __dirname;

// ---------- 简单防滥用：按 IP 每日限额（内存计数，重启清零） ----------
const usage = new Map(); // ip -> { day: 'YYYY-MM-DD', count: n }
function todayKey() {
  return new Date().toISOString().slice(0, 10);
}
function checkLimit(ip) {
  const day = todayKey();
  const rec = usage.get(ip);
  if (!rec || rec.day !== day) {
    usage.set(ip, { day, count: 0 });
    return { ok: true, remaining: DAILY_LIMIT };
  }
  if (rec.count >= DAILY_LIMIT) return { ok: false, remaining: 0 };
  return { ok: true, remaining: DAILY_LIMIT - rec.count };
}
function consumeLimit(ip) {
  const day = todayKey();
  const rec = usage.get(ip) || { day, count: 0 };
  if (rec.day !== day) { rec.day = day; rec.count = 0; }
  rec.count += 1;
  usage.set(ip, rec);
  return Math.max(0, DAILY_LIMIT - rec.count);
}
function clientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.length) return fwd.split(',')[0].trim();
  return req.socket.remoteAddress || 'unknown';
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
  const resp = await fetch(AI_BASE_URL + '/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': 'Bearer ' + AI_API_KEY
    },
    body: JSON.stringify({
      model: AI_MODEL,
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
  const model = cleanModel(parsed);
  if (!model) throw new Error('模型返回内容无法解析为几何结构，请换一张更清晰的图重试');
  if (model.error) {
    const err = new Error(model.error);
    err.userError = true;
    throw err;
  }
  return model;
}

// ---------- HTTP 服务 ----------
function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body)
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('图片太大了，请压缩到 8MB 以内再上传'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function handleRecognize(req, res) {
  if (!AI_API_KEY) {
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
      message: '今天的免费识别次数已用完（每日 ' + DAILY_LIMIT + ' 次），明天再来，或先用内置示例练习。'
    });
  }

  let payload;
  try {
    payload = JSON.parse(await readBody(req));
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

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon'
};

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    if (req.method === 'POST' && url.pathname === '/api/recognize') {
      return await handleRecognize(req, res);
    }
    if (req.method === 'GET' && url.pathname === '/api/status') {
      return sendJson(res, 200, {
        ok: true,
        ai_configured: Boolean(AI_API_KEY),
        daily_limit: DAILY_LIMIT
      });
    }
    if (req.method !== 'GET') {
      return sendJson(res, 405, { ok: false, message: 'Method Not Allowed' });
    }
    if (url.pathname !== '/' && url.pathname !== '/index.html') {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('404 未找到');
    }
    const filePath = path.join(PUBLIC_DIR, 'index.html');
    if (!filePath.startsWith(PUBLIC_DIR)) {
      res.writeHead(403); return res.end('Forbidden');
    }
    fs.readFile(filePath, (err, data) => {
      if (err) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('404 未找到'); }
      res.writeHead(200, {
        'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream',
        'Cache-Control': 'no-cache'
      });
      res.end(data);
    });
  } catch (e) {
    sendJson(res, 500, { ok: false, message: '服务器内部错误' });
  }
});

if (require.main === module) {
  server.listen(PORT, () => {
    console.log('立体几何图转3D 已启动: http://localhost:' + PORT);
    console.log(AI_API_KEY ? '识图接口: 已配置 (' + AI_MODEL + ')' : '识图接口: 未配置 AI_API_KEY，仅示例/手动模式可用');
  });
}

module.exports = { extractJson, cleanModel };
