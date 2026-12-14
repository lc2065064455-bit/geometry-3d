// 立体几何题图识图 — Cloudflare Pages Function
// POST /api/recognize  { image: "data:image/png;base64,..." }
// 识图通过 OpenAI 兼容的视觉模型接口（默认智谱免费视觉模型），
// 密钥只从环境变量 AI_API_KEY 读取，绝不写进代码或前端。
// Workers 运行时只有 Web API（无 Node Buffer/process），本文件全部用 Web API。

const MAX_IMAGE_BYTES = 8 * 1024 * 1024; // 8MB（解码后估算）

// ---------- 简单防滥用：按 IP 每日限额 ----------
// 注意：Pages Functions 实例会回收/多开，内存计数不严格、重启清零，
// 只能挡住最粗暴的刷量；正式推广时应换成 KV/D1 计数。
const usage = new Map(); // ip -> { day: 'YYYY-MM-DD', count: n }
function todayKey() {
  return new Date().toISOString().slice(0, 10);
}
function dailyLimit(env) {
  return parseInt((env && env.DAILY_LIMIT) || '20', 10);
}
function checkLimit(env, ip) {
  const day = todayKey();
  const rec = usage.get(ip);
  if (!rec || rec.day !== day) {
    usage.set(ip, { day, count: 0 });
    return { ok: true, remaining: dailyLimit(env) };
  }
  if (rec.count >= dailyLimit(env)) return { ok: false, remaining: 0 };
  return { ok: true, remaining: dailyLimit(env) - rec.count };
}
function consumeLimit(env, ip) {
  const day = todayKey();
  const rec = usage.get(ip) || { day, count: 0 };
  if (rec.day !== day) { rec.day = day; rec.count = 0; }
  rec.count += 1;
  usage.set(ip, rec);
  return Math.max(0, dailyLimit(env) - rec.count);
}
function clientIp(request) {
  return request.headers.get('cf-connecting-ip')
    || (request.headers.get('x-forwarded-for') || '').split(',')[0].trim()
    || 'unknown';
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
  '1. vertices 包含图中所有标注顶点（A、B、C、P、E、A1 等）。坐标必须按题干条件推算，不要凭图面位置估：先读题干的长度、平行、垂直、中点、等腰等条件，选一个顶点为原点、两条互相垂直的边为 x/y 轴、竖直方向为 z 轴，逐个算出每个顶点的坐标，使任意两点距离与题干给的长度一致（可整体等比例缩放，但比例不能变）。底面放在 z=0 平面。例如直角梯形 AB//CD、AB⊥BC、AB=2CD=2BC 时，设 B=(0,0,0)、C=(0,1,0) 一类坐标并保证 CD=BC、AB=2BC；中点坐标取两端点平均；等长棱 PB=PC=PD 时 P 到 B、C、D 的距离必须相等，由此解出 P 的高度，高度不能随意取 1。输出前自查：每条已知长度、平行、垂直、中点关系是否都满足，不满足就修正坐标再输出。',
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
async function callModel(env, imageDataUrl, model) {
  const apiKey = env.AI_API_KEY || '';
  const baseUrl = (env.AI_BASE_URL || 'https://open.bigmodel.cn/api/paas/v4').replace(/\/+$/, '');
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

// 免费模型高峰期会返回 429（访问量过大），自动换备用免费模型重试
async function recognize(env, imageDataUrl) {
  const models = [env.AI_MODEL || 'glm-4.6v-flash', 'glm-4.1v-thinking-flash', 'glm-4v-flash', 'glm-4.6v-flash'];
  let lastErr;
  for (const model of models) {
    try {
      return await callModel(env, imageDataUrl, model);
    } catch (e) {
      lastErr = e;
      if (e.userError) throw e;
      await new Promise(r => setTimeout(r, 1500));
    }
  }
  throw new Error('免费识图模型当前访问量过大，请等一两分钟再点一次识别。（' + (lastErr && lastErr.message ? lastErr.message.slice(0, 120) : '') + '）');
}

function jsonResponse(status, obj) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' }
  });
}

export async function onRequestPost(context) {
  const { request, env } = context;
  if (!env.AI_API_KEY) {
    return jsonResponse(503, {
      ok: false,
      code: 'AI_NOT_CONFIGURED',
      message: '识图功能尚未配置：服务器还没有设置 AI_API_KEY。你仍可使用内置示例和手动修改坐标；站长配置好密钥后，上传题图识别即可使用。'
    });
  }
  const ip = clientIp(request);
  const limit = checkLimit(env, ip);
  if (!limit.ok) {
    return jsonResponse(429, {
      ok: false,
      code: 'DAILY_LIMIT',
      message: '今天的免费识别次数已用完（每日 ' + dailyLimit(env) + ' 次），明天再来，或先用内置示例练习。'
    });
  }

  let payload;
  try {
    payload = await request.json();
  } catch (e) {
    return jsonResponse(400, { ok: false, message: '请求格式不对' });
  }

  const image = payload && payload.image;
  if (typeof image !== 'string' || !/^data:image\/(png|jpe?g|webp|gif);base64,/.test(image)) {
    return jsonResponse(400, { ok: false, message: '请上传 PNG / JPG / WebP / GIF 图片' });
  }
  // base64 长度估算解码后字节数（Web API，无需 Buffer/atob 全量解码）
  const b64 = image.slice(image.indexOf(',') + 1);
  const padding = b64.endsWith('==') ? 2 : (b64.endsWith('=') ? 1 : 0);
  const approxBytes = Math.floor(b64.length * 3 / 4) - padding;
  if (approxBytes > MAX_IMAGE_BYTES) {
    return jsonResponse(413, { ok: false, message: '图片太大了，请压缩到 8MB 以内再上传' });
  }

  try {
    const model = await recognize(env, image);
    const remaining = consumeLimit(env, ip);
    return jsonResponse(200, { ok: true, model, remaining_today: remaining });
  } catch (e) {
    return jsonResponse(e.userError ? 422 : 502, {
      ok: false,
      message: e.message || '识别失败，请稍后再试'
    });
  }
}

// 仅供本地测试
export const _internals = { extractJson, cleanModel };
