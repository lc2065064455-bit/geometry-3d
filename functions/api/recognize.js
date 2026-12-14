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

// ---------- 两步识别提示词 ----------
// 第一步：视觉模型只提取结构，不给坐标（免费视觉模型算坐标常出错）
const EXTRACT_PROMPT = [
  '你是一个立体几何题图识别助手。用户上传一张二维平面上的立体几何图形（棱柱、棱锥、正方体、长方体、圆台、圆锥、球等课本图，可能带顶点字母标注、虚线、辅助线和题干）。',
  '这一步只提取结构，不要给任何坐标，坐标由下一步专门计算。只返回一个 JSON 对象，不要输出任何解释文字，不要用 markdown 代码块包裹。JSON 结构如下：',
  '{"solid_type":"图形类型，如四棱锥/正方体/三棱柱/圆锥",',
  '"vertices":["A","B","C","D","P"],',
  '"edges":[{"a":"A","b":"B","type":"solid"}],',
  '"faces":[["A","B","C","D"]],',
  '"known_conditions":["题干已知条件，逐条抄全"],',
  '"notes":"识别说明或不确定之处"}',
  '要求：',
  '1. vertices 只列图中所有标注顶点的标签（A、B、C、P、E、O、A1 等，中点、垂足等辅助点也要列），不要坐标。曲面体（圆锥/圆柱）用多边形近似底面，底面近似顶点也列入，并在 notes 中说明。',
  '2. edges 的 type：solid=实线棱，dashed=虚线（被遮挡的棱），aux=辅助线。图中每条线都要列，不要漏虚线和辅助线。',
  '3. faces 为各个面的顶点标签数组，按顺序绕面一周。',
  '4. known_conditions 必须把题干条件逐条抄全，一条一个字符串：所有长度数值（如 BD=4、PB=PC=PD=√5）、长度比例（如 AB=2CD=2BC）、平行（如 AB//CD）、垂直（如 AB⊥BC、PA⊥底面ABCD）、中点（如 O为BD的中点）、等长、图形形状（如底面ABCD为直角梯形、正方体棱长为2）等，一个都不要漏。没有题干则为空数组。',
  '5. 如果图片不是立体几何图形，返回 {"error":"不是立体几何图形"}。'
].join('\n');

// 第二步：文本模型只解坐标
function buildSolvePrompt(structure) {
  return [
    '你是一个立体几何坐标计算助手。下面是一个立体几何图形的结构信息（JSON），请根据已知条件推算每个顶点的三维坐标。',
    JSON.stringify(structure),
    '只返回一个 JSON 对象，不要输出任何解释文字，不要用 markdown 代码块包裹。结构如下：',
    '{"vertices":[{"label":"A","x":0,"y":0,"z":0}]}',
    '要求：',
    '1. vertices 必须包含上面列出的每一个顶点标签，一个不能少、不能改名。',
    '2. 建坐标系：选一个底面顶点为原点，两条互相垂直的边为 x/y 轴，竖直方向为 z 轴，底面放在 z=0 平面。',
    '3. 坐标必须按已知条件逐个推算，不要凭感觉估：长度数值和比例要满足（可整体等比例缩放，但比例不能变）；平行边方向向量平行；垂直关系点积为零；中点坐标取两端点平均；等长条件（如 PB=PC=PD）意味着该点到各端点距离相等，由此解出高度，高度不能随意取 1；直角梯形、矩形、正方形等底面形状的角度和边长关系要满足。',
    '4. 条件不足以唯一确定时，按图形类型取最常见的规整形状（如正棱锥顶点投影在底面中心、正方体各边相等），比例尽量接近题图。',
    '5. 输出前自查：逐条核对已知条件中的长度、比例、平行、垂直、中点、等长关系是否都满足，不满足就修正坐标再输出。坐标用普通数字（可带小数），不要用根号等表达式。'
  ].join('\n');
}

// 三步识别第二步：文本模型把条件翻译成结构化约束，不要坐标（坐标由服务端代码求解验算）
function buildConstraintPrompt(structure) {
  return [
    '你是一个立体几何条件翻译助手。下面是一个立体几何图形的结构信息（JSON），请把已知条件逐条翻译成结构化约束。不要给任何坐标，坐标由程序根据约束数值求解。',
    JSON.stringify(structure),
    '只返回一个 JSON 对象，不要解释，不要 markdown 代码块。结构：{"constraints":[约束,...]}',
    '约束类型（a/b/c/d/p 都是顶点标签，必须用上面出现过的标签）：',
    '- {"type":"distance","a":"B","b":"D","value":4} 表示 |BD|=4（绝对长度，数值用小数，如 √5 写 2.236）',
    '- {"type":"ratio","a":"A","b":"B","c":"C","d":"D","value":2} 表示 |AB|/|CD|=2',
    '- {"type":"parallel","a":"A","b":"B","c":"C","d":"D"} 表示 AB//CD',
    '- {"type":"perpendicular","a":"A","b":"B","c":"B","d":"C"} 表示 AB⊥BC',
    '- {"type":"midpoint","p":"O","a":"B","b":"D"} 表示 O 为 BD 中点',
    '- {"type":"coplanar","points":["A","B","C","D"]} 表示这些点共面（底面一定要加）',
    '- {"type":"vertical","a":"P","b":"A"} 表示 P 在 A 正上方（PA 垂直底面且 A 在底面时用这个）',
    '- {"type":"equal_distance","p":"P","points":["B","C","D"]} 表示 PB=PC=PD',
    '完整示例：四棱锥 P-ABCD，底面 ABCD 为直角梯形，AB//CD，AB⊥BC，AB=2CD=2BC，O 为 BD 中点，BD=4，PB=PC=PD=√5，应翻译为：',
    '{"constraints":[{"type":"parallel","a":"A","b":"B","c":"C","d":"D"},{"type":"perpendicular","a":"A","b":"B","c":"B","d":"C"},{"type":"ratio","a":"A","b":"B","c":"C","d":"D","value":2},{"type":"ratio","a":"A","b":"B","c":"B","d":"C","value":2},{"type":"midpoint","p":"O","a":"B","b":"D"},{"type":"distance","a":"B","b":"D","value":4},{"type":"distance","a":"P","b":"B","value":2.236},{"type":"equal_distance","p":"P","points":["B","C","D"]},{"type":"coplanar","points":["A","B","C","D"]}]}',
    '要求：',
    '1. 已知条件一条不漏地翻译：每个长度、比例、平行、垂直、中点、等长、共面都要有对应约束；复合条件拆开（如 AB=2CD=2BC 拆成两个 ratio；PB=PC=PD=√5 拆成一个 distance 加一个 equal_distance）。',
    '2. 图形形状隐含的约束也要补：正方体/长方体补相邻棱垂直和棱长比例；矩形/正方形底面补对边平行、邻边垂直；正棱锥补顶点到各底面顶点等距；直棱柱/正方体每条侧棱都补 vertical，并补侧棱等长 ratio；底面各点补 coplanar。',
    '3. 数值一律用小数（√2≈1.414，√3≈1.732，√5≈2.236）。没有给出的长度不要编造，用 ratio 表达比例即可。',
    '4. 只用上面出现过的顶点标签，不要发明新点。'
  ].join('\n');
}

// ---------- JSON 提取与清洗 ----------
function extractJson(text) {
  if (!text) return null;
  let t = String(text).trim();
  t = t.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try { return JSON.parse(t); } catch (e) { /* fall through */ }
  const start = t.indexOf('{');
  const end = t.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try { return JSON.parse(t.slice(start, end + 1)); } catch (e) { /* fall through */ }
  }
  const aStart = t.indexOf('[');
  const aEnd = t.lastIndexOf(']');
  if (aStart >= 0 && aEnd > aStart) {
    try { return JSON.parse(t.slice(aStart, aEnd + 1)); } catch (e) { return null; }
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

// ---------- 约束数值求解（纯 JS，Levenberg-Marquardt + 多起点） ----------
// 参考人工解题：读条件 -> 翻译成方程 -> 数值求解 -> 逐条验算残差。
function sanitizeConstraints(raw, labels) {
  const labelSet = new Set(labels);
  const ok = l => typeof l === 'string' && labelSet.has(l);
  const out = [];
  for (const c of Array.isArray(raw) ? raw : []) {
    if (!c || typeof c.type !== 'string') continue;
    const v = Number(c.value);
    switch (c.type) {
      case 'distance':
      case 'ratio':
        if (c.type === 'distance' && ok(c.a) && ok(c.b) && c.a !== c.b && Number.isFinite(v) && v > 0) {
          out.push({ type: c.type, a: c.a, b: c.b, value: v });
        } else if (c.type === 'ratio' && ok(c.a) && ok(c.b) && ok(c.c) && ok(c.d) && Number.isFinite(v) && v > 0) {
          out.push({ type: c.type, a: c.a, b: c.b, c: c.c, d: c.d, value: v });
        }
        break;
      case 'parallel':
      case 'perpendicular':
        if (ok(c.a) && ok(c.b) && ok(c.c) && ok(c.d)) out.push({ type: c.type, a: c.a, b: c.b, c: c.c, d: c.d });
        break;
      case 'midpoint':
        if (ok(c.p) && ok(c.a) && ok(c.b)) out.push({ type: c.type, p: c.p, a: c.a, b: c.b });
        break;
      case 'vertical':
        if (ok(c.a) && ok(c.b) && c.a !== c.b) out.push({ type: c.type, a: c.a, b: c.b });
        break;
      case 'coplanar': {
        const pts = (Array.isArray(c.points) ? c.points : []).filter(ok);
        if (pts.length >= 4) out.push({ type: c.type, points: [...new Set(pts)] });
        break;
      }
      case 'equal_distance': {
        const pts = (Array.isArray(c.points) ? c.points : []).filter(ok);
        if (ok(c.p) && pts.length >= 2) out.push({ type: c.type, p: c.p, points: [...new Set(pts)] });
        break;
      }
    }
  }
  return out;
}

// 残差向量：每条约束贡献若干残差，全部为 0 即完全满足
function constraintResiduals(pos, idx, constraints, anchors) {
  const P = l => pos[idx[l]];
  const sub = (u, v) => [u[0] - v[0], u[1] - v[1], u[2] - v[2]];
  const norm = u => Math.hypot(u[0], u[1], u[2]);
  const dist = (a, b) => norm(sub(P(a), P(b)));
  const unit = (a, b) => { const u = sub(P(b), P(a)); const n = norm(u) || 1e-9; return [u[0] / n, u[1] / n, u[2] / n]; };
  const r = [];
  for (const c of constraints) {
    switch (c.type) {
      case 'distance':
        r.push(3 * (dist(c.a, c.b) - c.value) / Math.max(1, c.value));
        break;
      case 'ratio': {
        const cd = dist(c.c, c.d);
        r.push(2 * (dist(c.a, c.b) - c.value * cd) / Math.max(1, cd));
        break;
      }
      case 'parallel': {
        const u = unit(c.a, c.b), v = unit(c.c, c.d);
        r.push(2 * (u[1] * v[2] - u[2] * v[1]), 2 * (u[2] * v[0] - u[0] * v[2]), 2 * (u[0] * v[1] - u[1] * v[0]));
        break;
      }
      case 'perpendicular': {
        const u = unit(c.a, c.b), v = unit(c.c, c.d);
        r.push(2 * (u[0] * v[0] + u[1] * v[1] + u[2] * v[2]));
        break;
      }
      case 'midpoint': {
        const p = P(c.p), a = P(c.a), b = P(c.b);
        for (let k = 0; k < 3; k++) r.push(3 * (p[k] - (a[k] + b[k]) / 2));
        break;
      }
      case 'vertical': {
        const a = P(c.a), b = P(c.b);
        r.push(3 * (a[0] - b[0]), 3 * (a[1] - b[1]));
        r.push(Math.max(0, b[2] - a[2] + 0.1)); // a 应在 b 上方
        break;
      }
      case 'coplanar': {
        const [p0, p1, p2] = [P(c.points[0]), P(c.points[1]), P(c.points[2])];
        const u = sub(p1, p0), v = sub(p2, p0);
        const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
        const nn = norm(n);
        if (nn < 1e-6) { r.push(1); break; } // 前三点共线，惩罚
        for (let i = 3; i < c.points.length; i++) {
          const w = sub(P(c.points[i]), p0);
          r.push(2 * (w[0] * n[0] + w[1] * n[1] + w[2] * n[2]) / nn);
        }
        break;
      }
      case 'equal_distance': {
        const ds = c.points.map(pt => dist(c.p, pt));
        const avg = ds.reduce((s, x) => s + x, 0) / ds.length;
        for (const d of ds) r.push(2 * (d - avg) / Math.max(1, avg));
        break;
      }
    }
  }
  // 锚点：固定刚体自由度（平移+旋转），防漂移
  if (anchors) {
    const [a0, a1, a2] = anchors;
    if (a0) { const p = P(a0); r.push(10 * p[0], 10 * p[1], 10 * p[2]); }
    if (a1) { const p = P(a1); r.push(10 * p[1], 10 * p[2]); }
    if (a2) { const p = P(a2); r.push(10 * p[2]); }
  }
  // 弱尺度正则：无绝对长度时防止整体缩成一点
  const labels = Object.keys(idx);
  if (labels.length >= 2) r.push(0.01 * (dist(labels[0], labels[1]) - 2));
  // 多条 vertical（棱柱/正方体侧棱）默认等高，弱约束，真实长度条件可覆盖
  const verts = constraints.filter(c => c.type === 'vertical');
  if (verts.length >= 2) {
    const h0 = P(verts[0].a)[2] - P(verts[0].b)[2];
    for (let i = 1; i < verts.length; i++) {
      r.push(0.5 * ((P(verts[i].a)[2] - P(verts[i].b)[2]) - h0));
    }
  }
  // 弱偏好 z>=0：避免整体镜像到基面下方
  for (const l of labels) r.push(0.2 * Math.max(0, -P(l)[2]));
  // 弱排斥：防止不同顶点重合塌缩
  for (let i = 0; i < labels.length; i++) {
    for (let j = i + 1; j < labels.length; j++) {
      const d = dist(labels[i], labels[j]);
      if (d < 0.2) r.push(0.5 * (0.2 - d));
    }
  }
  return r;
}

// 逐条验算误差（原始量纲），用于 notes 和可靠性判定
function constraintErrors(pos, idx, constraints) {
  const P = l => pos[idx[l]];
  const sub = (u, v) => [u[0] - v[0], u[1] - v[1], u[2] - v[2]];
  const norm = u => Math.hypot(u[0], u[1], u[2]);
  const dist = (a, b) => norm(sub(P(a), P(b)));
  const unit = (a, b) => { const u = sub(P(b), P(a)); const n = norm(u) || 1e-9; return [u[0] / n, u[1] / n, u[2] / n]; };
  return constraints.map(c => {
    switch (c.type) {
      case 'distance': return Math.abs(dist(c.a, c.b) - c.value);
      case 'ratio': return Math.abs(dist(c.a, c.b) / (dist(c.c, c.d) || 1e-9) - c.value);
      case 'parallel': {
        const u = unit(c.a, c.b), v = unit(c.c, c.d);
        return norm([u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]]);
      }
      case 'perpendicular': {
        const u = unit(c.a, c.b), v = unit(c.c, c.d);
        return Math.abs(u[0] * v[0] + u[1] * v[1] + u[2] * v[2]);
      }
      case 'midpoint': {
        const p = P(c.p), a = P(c.a), b = P(c.b);
        return norm([p[0] - (a[0] + b[0]) / 2, p[1] - (a[1] + b[1]) / 2, p[2] - (a[2] + b[2]) / 2]);
      }
      case 'vertical': {
        const a = P(c.a), b = P(c.b);
        return Math.hypot(a[0] - b[0], a[1] - b[1]);
      }
      case 'coplanar': {
        const [p0, p1, p2] = [P(c.points[0]), P(c.points[1]), P(c.points[2])];
        const u = sub(p1, p0), v = sub(p2, p0);
        const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
        const nn = norm(n) || 1e-9;
        let m = 0;
        for (let i = 3; i < c.points.length; i++) {
          const w = sub(P(c.points[i]), p0);
          m = Math.max(m, Math.abs(w[0] * n[0] + w[1] * n[1] + w[2] * n[2]) / nn);
        }
        return m;
      }
      case 'equal_distance': {
        const ds = c.points.map(pt => dist(c.p, pt));
        return Math.max(...ds) - Math.min(...ds);
      }
      default: return 0;
    }
  });
}

function solveLinear(A, b) {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let col = 0; col < n; col++) {
    let piv = col;
    for (let row = col + 1; row < n; row++) if (Math.abs(M[row][col]) > Math.abs(M[piv][col])) piv = row;
    if (Math.abs(M[piv][col]) < 1e-12) continue;
    [M[col], M[piv]] = [M[piv], M[col]];
    for (let row = 0; row < n; row++) {
      if (row === col) continue;
      const f = M[row][col] / M[col][col];
      for (let k = col; k <= n; k++) M[row][k] -= f * M[col][k];
    }
  }
  return M.map((row, i) => (Math.abs(row[i]) < 1e-12 ? 0 : row[n] / row[i]));
}

// LM 优化单次运行
function lmOptimize(labels, idx, constraints, anchors, init) {
  const nVar = labels.length * 3;
  let x = init.flat();
  const unpack = v => labels.map((_, i) => [v[i * 3], v[i * 3 + 1], v[i * 3 + 2]]);
  const residuals = v => constraintResiduals(unpack(v), idx, constraints, anchors);
  let r = residuals(x);
  let cost = r.reduce((s, v) => s + v * v, 0);
  let lambda = 1e-3;
  for (let iter = 0; iter < 300 && cost > 1e-14; iter++) {
    // 数值雅可比
    const J = r.map(() => new Array(nVar).fill(0));
    for (let j = 0; j < nVar; j++) {
      const h = 1e-6 * Math.max(1, Math.abs(x[j]));
      const xp = [...x]; xp[j] += h;
      const rp = residuals(xp);
      for (let i = 0; i < r.length; i++) J[i][j] = (rp[i] - r[i]) / h;
    }
    // 正规方程 (J^T J + λI) δ = -J^T r
    const A = Array.from({ length: nVar }, () => new Array(nVar).fill(0));
    const g = new Array(nVar).fill(0);
    for (let i = 0; i < r.length; i++) {
      for (let j = 0; j < nVar; j++) {
        g[j] += J[i][j] * r[i];
        for (let k = j; k < nVar; k++) A[j][k] += J[i][j] * J[i][k];
      }
    }
    for (let j = 0; j < nVar; j++) for (let k = 0; k < j; k++) A[j][k] = A[k][j];
    let improved = false;
    for (let trial = 0; trial < 8; trial++) {
      const Ad = A.map((row, j) => row.map((v, k) => v + (j === k ? lambda * (A[j][j] + 1e-9) : 0)));
      const delta = solveLinear(Ad, g.map(v => -v));
      const xn = x.map((v, j) => v + delta[j]);
      if (!xn.every(Number.isFinite)) { lambda *= 10; continue; }
      const rn = residuals(xn);
      const cn = rn.reduce((s, v) => s + v * v, 0);
      if (cn < cost) {
        x = xn; r = rn; cost = cn;
        lambda = Math.max(lambda / 5, 1e-12);
        improved = true;
        break;
      }
      lambda *= 10;
      if (lambda > 1e12) break;
    }
    if (!improved) break;
  }
  return { pos: unpack(x), cost };
}

// 约束求解入口：多起点，选残差最小；返回 {vertices, maxError, constraintCount} 或抛错
function solveConstraints(labels, constraints, faces) {
  if (!labels || labels.length < 3) throw new Error('顶点不足，无法约束求解');
  if (!constraints || constraints.length < 2) throw new Error('约束太少，无法约束求解');
  const idx = {};
  labels.forEach((l, i) => { idx[l] = i; });

  // 面共面自动补约束（四边形面必须共面）
  const all = [...constraints];
  for (const f of Array.isArray(faces) ? faces : []) {
    const pts = (Array.isArray(f) ? f : []).filter(l => idx[l] !== undefined);
    if (pts.length >= 4) all.push({ type: 'coplanar', points: [...new Set(pts)] });
  }

  // 锚点选择：优先共面（底面）前三点；有 vertical 时锚其足点
  let base = null;
  const cop = all.find(c => c.type === 'coplanar');
  if (cop) base = cop.points.slice(0, 3);
  else {
    const face = (Array.isArray(faces) ? faces : []).find(f => Array.isArray(f) && f.length >= 3);
    base = face ? face.slice(0, 3) : labels.slice(0, 3);
  }
  const vert = all.find(c => c.type === 'vertical');
  if (vert && base.includes(vert.b)) {
    base = [vert.b, ...base.filter(l => l !== vert.b)].slice(0, 3);
  }
  const anchors = base;

  // 尺度估计
  const distVals = all.filter(c => c.type === 'distance').map(c => c.value);
  const scale = distVals.length ? Math.max(...distVals) : 3;

  // 确定性伪随机，多起点
  let seed = 42;
  const rand = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  const baseSet = new Set(base);
  const starts = [];
  // 起点1：底面点排布在 z=0 圆周，其余点抬高
  starts.push(labels.map((l, i) => baseSet.has(l)
    ? [scale * Math.cos(i * 2.1), scale * Math.sin(i * 2.1), 0]
    : [scale * 0.3 * Math.cos(i * 1.7), scale * 0.3 * Math.sin(i * 1.7), scale * 0.6]));
  for (let s = 0; s < 7; s++) {
    starts.push(labels.map(l => baseSet.has(l)
      ? [(rand() - 0.5) * scale * 1.6, (rand() - 0.5) * scale * 1.6, 0]
      : [(rand() - 0.5) * scale * 1.6, (rand() - 0.5) * scale * 1.6, rand() * scale * 0.9]));
  }

  let best = null;
  for (const init of starts) {
    try {
      const res = lmOptimize(labels, idx, all, anchors, init);
      if (!best || res.cost < best.cost) best = res;
      if (best.cost < 1e-12) break;
    } catch (e) { /* 单个起点失败不影响其他 */ }
  }
  if (!best) throw new Error('约束求解失败');

  const errors = constraintErrors(best.pos, idx, constraints);
  const maxError = errors.length ? Math.max(...errors) : 0;
  if (maxError > 0.08) {
    throw new Error('约束求解残差过大（最大误差 ' + maxError.toFixed(3) + '），判定不可靠');
  }
  // 防塌缩检查：任意两顶点不能重合
  for (let i = 0; i < labels.length; i++) {
    for (let j = i + 1; j < labels.length; j++) {
      const a = best.pos[i], b = best.pos[j];
      if (Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]) < 0.05) {
        throw new Error('约束求解出现顶点重合，判定不可靠');
      }
    }
  }
  return {
    vertices: labels.map((l, i) => ({ label: l, x: best.pos[i][0], y: best.pos[i][1], z: best.pos[i][2] })),
    maxError,
    constraintCount: constraints.length
  };
}

// ---------- 调用模型（OpenAI 兼容接口，视觉/文本共用） ----------
async function callChat(env, model, messages) {
  const apiKey = env.AI_API_KEY || '';
  const baseUrl = (env.AI_BASE_URL || 'https://open.bigmodel.cn/api/paas/v4').replace(/\/+$/, '');
  const resp = await fetch(baseUrl + '/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': 'Bearer ' + apiKey
    },
    body: JSON.stringify({ model, temperature: 0, messages })
  });
  if (!resp.ok) {
    const body = await resp.text().catch(() => '');
    throw new Error('识图接口返回 ' + resp.status + (body ? '：' + body.slice(0, 200) : ''));
  }
  const data = await resp.json();
  return data && data.choices && data.choices[0] && data.choices[0].message
    ? data.choices[0].message.content
    : '';
}

function visionMessages(prompt, imageDataUrl) {
  return [{
    role: 'user',
    content: [
      { type: 'text', text: prompt },
      { type: 'image_url', image_url: { url: imageDataUrl } }
    ]
  }];
}

function throwIfError(parsed) {
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.error) {
    const err = new Error(String(parsed.error));
    err.userError = true;
    throw err;
  }
}

// 单步旧逻辑：视觉模型直接给坐标（两步失败时保底）
async function callModel(env, imageDataUrl, model) {
  const text = await callChat(env, model, visionMessages(RECOGNIZE_PROMPT, imageDataUrl));
  const parsed = extractJson(text);
  throwIfError(parsed);
  const cleaned = cleanModel(parsed);
  if (!cleaned) throw new Error('模型返回内容无法解析为几何结构，请换一张更清晰的图重试');
  return cleaned;
}

// 第一步：视觉模型只提取结构（顶点标签/棱/面/条件），不要坐标
async function callExtract(env, imageDataUrl, model) {
  const text = await callChat(env, model, visionMessages(EXTRACT_PROMPT, imageDataUrl));
  const parsed = extractJson(text);
  throwIfError(parsed);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('结构提取结果无法解析');
  }
  // 顶点标签：兼容 ["A",...] 和 [{"label":"A"},...] 两种返回
  const labels = [];
  const seen = new Set();
  for (const v of Array.isArray(parsed.vertices) ? parsed.vertices : []) {
    const label = typeof v === 'string' ? v.trim()
      : (v && typeof v.label === 'string' ? v.label.trim() : '');
    if (!label || seen.has(label)) continue;
    seen.add(label);
    labels.push(label.slice(0, 8));
  }
  if (labels.length < 3) throw new Error('结构提取结果顶点不足');
  return {
    solid_type: typeof parsed.solid_type === 'string' ? parsed.solid_type : '立体图形',
    vertices: labels,
    edges: Array.isArray(parsed.edges) ? parsed.edges : [],
    faces: Array.isArray(parsed.faces) ? parsed.faces : [],
    known_conditions: Array.isArray(parsed.known_conditions) ? parsed.known_conditions : [],
    notes: typeof parsed.notes === 'string' ? parsed.notes : ''
  };
}

// 第二步：文本模型根据结构和条件解坐标，只返回 vertices
async function callSolve(env, structure) {
  const model = env.AI_TEXT_MODEL || 'glm-4-flash';
  const text = await callChat(env, model, [{ role: 'user', content: buildSolvePrompt(structure) }]);
  const parsed = extractJson(text);
  throwIfError(parsed);
  const vertices = Array.isArray(parsed) ? parsed
    : (parsed && Array.isArray(parsed.vertices) ? parsed.vertices : null);
  if (!vertices || vertices.length < 3) throw new Error('坐标求解结果无法解析');
  return vertices;
}

// 第一步提取结构（视觉模型轮换防 429）
async function extractStructure(env, imageDataUrl, visionModels) {
  let lastErr;
  for (const model of visionModels) {
    try {
      return await callExtract(env, imageDataUrl, model);
    } catch (e) {
      lastErr = e;
      if (e.userError) throw e;
      await new Promise(r => setTimeout(r, 1500));
    }
  }
  throw lastErr || new Error('结构提取失败');
}

// 三步识别第二步：文本模型把条件翻译成约束 JSON
async function callConstraints(env, structure) {
  const model = env.AI_TEXT_MODEL || 'glm-4-flash';
  const text = await callChat(env, model, [{ role: 'user', content: buildConstraintPrompt(structure) }]);
  const parsed = extractJson(text);
  throwIfError(parsed);
  const raw = Array.isArray(parsed) ? parsed
    : (parsed && Array.isArray(parsed.constraints) ? parsed.constraints : null);
  if (!raw) throw new Error('约束翻译结果无法解析');
  const constraints = sanitizeConstraints(raw, structure.vertices);
  if (constraints.length < 2) throw new Error('约束翻译有效约束太少');
  return constraints;
}

// 三步：提取结构 -> 翻译约束 -> 代码数值求解+验算
async function recognizeThreeStep(env, structure) {
  const constraints = await callConstraints(env, structure);
  const solved = solveConstraints(structure.vertices, constraints, structure.faces);
  const cleaned = cleanModel({ ...structure, vertices: solved.vertices });
  if (!cleaned || cleaned.vertices.length < structure.vertices.length) {
    throw new Error('约束求解未覆盖全部顶点');
  }
  const note = '坐标由约束求解（' + solved.constraintCount + ' 条约束，最大误差 ' + solved.maxError.toFixed(3) + '）';
  cleaned.notes = cleaned.notes ? cleaned.notes + '；' + note : note;
  return cleaned;
}

// 两步：提取结构 -> 文本模型解坐标 -> 合并清洗（三步失败时回退）
async function recognizeTwoStep(env, structure) {
  const vertices = await callSolve(env, structure);
  const cleaned = cleanModel({ ...structure, vertices });
  // 坐标必须覆盖全部顶点标签，缺了说明求解不可靠，回退单步
  if (!cleaned || cleaned.vertices.length < structure.vertices.length) {
    throw new Error('坐标求解未覆盖全部顶点');
  }
  return cleaned;
}

// 免费模型高峰期会返回 429（访问量过大），自动换备用免费模型重试
// 顺序：三步（约束求解）-> 两步（文本解坐标）-> 单步（视觉直接给坐标），逐级保底
async function recognize(env, imageDataUrl) {
  const models = [env.AI_MODEL || 'glm-4.6v-flash', 'glm-4.1v-thinking-flash', 'glm-4v-flash', 'glm-4.6v-flash'];
  let structure = null;
  try {
    structure = await extractStructure(env, imageDataUrl, models);
  } catch (e) {
    if (e.userError) throw e;
    // 提取失败直接走单步保底
  }
  if (structure) {
    try {
      return await recognizeThreeStep(env, structure);
    } catch (e) {
      if (e.userError) throw e;
      // 三步失败回退两步
    }
    try {
      return await recognizeTwoStep(env, structure);
    } catch (e) {
      if (e.userError) throw e;
      // 两步失败回退单步
    }
  }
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
export const _internals = { extractJson, cleanModel, recognize, buildSolvePrompt, buildConstraintPrompt, sanitizeConstraints, solveConstraints, constraintErrors };
