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
  '2. edges 包含图中线段：solid=实线棱，dashed=虚线（被遮挡的棱），aux=辅助线（对角线、中线、高线、截面线等非棱线段，虚线画的辅助线也用 aux）。aux 必须保守：只写图中明确画出的线段，逐条对照原图线条，确认两端点之间真有一条线再写；不要因为某个侧面或底面存在对角线就自动补全，图中没画的对角线一律不要写（例如只画了 AB1 就只写 AB1，不要顺手补 A1B、AC1、CA1、BC1），宁可少写不要多写。特别注意连到中点、垂足等辅助点的线（如 D 为 CC1 中点时图中的 A1D、BD），这类线容易漏，逐个辅助点核对它连了哪几条线。输出前逐条复核 aux：每条都要能在原图指出对应线条，指不出来的删掉。',
  '3. faces 为各个面的顶点标签数组，按顺序绕面一周。曲面体（圆锥/圆柱）用多边形近似底面，并在 notes 中说明。',
  '4. known_conditions 抄录图中题干的已知条件，求证/求解结论必须单独一条原样抄录（如“求证 AB1⊥平面 A1BD”），题干最后一行也不要漏；没有题干则为空数组。',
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
  '2. edges 包含图中线段：solid=实线棱，dashed=虚线（被遮挡的棱），aux=辅助线（对角线、中线、高线、截面线等非棱线段，虚线画的辅助线也用 aux，前端橙色显示）。aux 必须保守：只提取图中明确画出的线段，逐条对照原图线条，确认两端点之间真有一条线再写；不要因为某个侧面或底面存在对角线就自动补全所有对角线，图中没画的对角线一律不要写（例如正三棱柱图只画了 AB1 就只写 AB1，不要顺手补 A1B、AC1、CA1、BC1；四棱锥图只画了 BD 就不要补 AC），宁可少写不要多写。特别注意连到中点、垂足等辅助点的线（如 D 为 CC1 中点时图中的 A1D、BD），这类线容易漏，逐个辅助点核对它连了哪几条线。输出前逐条复核 aux 并数一遍：每条 aux 都要能在原图指出对应线条，指不出来的删掉；edges 条数应与图中实际线段条数一致，多了说明误报。',
  '3. faces 为各个面的顶点标签数组，按顺序绕面一周。',
  '4. known_conditions 必须把题干条件逐条抄全，一条一个字符串：所有长度数值（如 BD=4、PB=PC=PD=√5）、长度比例（如 AB=2CD=2BC）、平行（如 AB//CD）、垂直（如 AB⊥BC、PA⊥底面ABCD）、中点（如 O为BD的中点）、等长、图形形状（如底面ABCD为直角梯形、正方体棱长为2）等，一个都不要漏；求证/求解结论必须单独一条原样抄进 known_conditions（如“求证 AB1⊥平面 A1BD”“求平面 PAD 与平面 PBC 所成二面角”），题干最后一行也不要漏，服务端靠它补辅助线。没有题干则为空数组。',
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
    '- {"type":"angle","a":"A","b":"P","c":"B","value":60} 表示 ∠APB=60°（b 为角的顶点，value 是度数）',
    '- {"type":"angle_between_planes","plane1":["P","A","D"],"plane2":["P","B","C"],"value":60} 表示平面 PAD 与平面 PBC 所成锐二面角为 60°（plane 数组按顺序列平面上的点，至少 3 个；题目给余弦值时先换算成角度，如 cos=0.5 写 value:60；钝二面角写钝角数值）',
    '- {"type":"line_plane_angle","line":["P","A"],"plane":["A","B","C"],"value":60} 表示直线 PA 与平面 ABC 所成角为 60°（如“PA 与底面所成角 60°”；线面角在 0~90° 之间）',
    '- {"type":"height","point":"P","plane":["A","B","C","D"],"value":3} 表示点 P 到平面 ABCD 的距离为 3（棱锥的高、棱台的高都用这个，不要用斜棱长代替）',
    '- {"type":"division","p":"E","a":"P","b":"C","ratio":0.5} 表示 E 在 PC 上且 PE:EC=0.5（ratio 统一定义为 AP/PB，即 p 到 a 的距离除以 p 到 b 的距离；PE:EC=1:2 写 ratio:0.5，PE=2EC 写 ratio:2，中点写 ratio:1 或用 midpoint）',
    '- {"type":"point_on_segment","p":"E","a":"A","b":"B"} 表示 E 在线段 AB 上（截面点、动点在棱上用这个，再配合 distance/division 定位置）',
    '- {"type":"point_on_plane","p":"E","plane":["A","B","C"]} 表示 E 在平面 ABC 上（截面点、动点在面上用这个）',
    '球：球心 O、半径 R 时，对每个球面点 X 加 distance O-X=R；球内接正方体再加正方体棱长约束和球心为体对角线中点 midpoint。',
    '完整示例：四棱锥 P-ABCD，底面 ABCD 为直角梯形，AB//CD，AB⊥BC，AB=2CD=2BC，O 为 BD 中点，BD=4，PB=PC=PD=√5，应翻译为：',
    '{"constraints":[{"type":"parallel","a":"A","b":"B","c":"C","d":"D"},{"type":"perpendicular","a":"A","b":"B","c":"B","d":"C"},{"type":"ratio","a":"A","b":"B","c":"C","d":"D","value":2},{"type":"ratio","a":"A","b":"B","c":"B","d":"C","value":2},{"type":"midpoint","p":"O","a":"B","b":"D"},{"type":"distance","a":"B","b":"D","value":4},{"type":"distance","a":"P","b":"B","value":2.236},{"type":"equal_distance","p":"P","points":["B","C","D"]},{"type":"coplanar","points":["A","B","C","D"]}]}',
    '完整示例2：正三棱柱 ABC-A1B1C1 的所有棱长都为 2，D 为 CC1 的中点，应翻译为：底面三边 AB/BC/CA 各 distance=2，顶面三边 A1B1/B1C1/C1A1 各 distance=2，侧棱 AA1/BB1/CC1 各 distance=2 且各加 vertical（AA1 在 A 正上方、BB1 在 B 正上方、CC1 在 C 正上方），侧棱与底面垂直（如 AA1⊥AB、AA1⊥AC），D 为 CC1 中点加 midpoint，底面 ABC 与顶面 A1B1C1 各加 coplanar。“所有棱长都为 2”必须拆成每条棱一条 distance，不能只写一条。',
    '要求：',
    '1. 已知条件一条不漏地翻译：每个长度、比例、平行、垂直、中点、等长、共面都要有对应约束；复合条件拆开（如 AB=2CD=2BC 拆成两个 ratio；PB=PC=PD=√5 拆成一个 distance 加一个 equal_distance）。',
    '2. 图形形状隐含的约束也要补：正方体/长方体补相邻棱垂直和棱长比例；矩形/正方形底面补对边平行、邻边垂直；正棱锥补顶点到各底面顶点等距；直棱柱/正方体每条侧棱都补 vertical，并补侧棱等长 ratio；底面各点补 coplanar。',
    '3. 数值一律用小数（√2≈1.414，√3≈1.732，√5≈2.236）。没有给出的长度不要编造，用 ratio 表达比例即可。',
    '4. 只用上面出现过的顶点标签，不要发明新点。圆台/圆锥的母线是倾斜的，不要给母线加 vertical 或与轴 parallel；斜棱柱侧棱倾斜，只加 parallel 和等长，不要加 vertical。',
    '5. 角度条件不要丢、不要转成猜测的距离：普通角用 angle，二面角用 angle_between_planes，线面角用 line_plane_angle，高用 height，分点比例用 division，点在棱上/面上用 point_on_segment/point_on_plane。折叠问题把折痕两侧平面夹角写 angle_between_planes；截面问题把截面点写 point_on_segment 并补截面各点 coplanar。',
    '6. edges 中 type=aux 的是辅助线/对角线，不是棱：不要给 aux 边编造棱长 distance 约束，除非已知条件明确给出它的长度或它参与垂直/平行/角度等条件。'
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

// 从题干文本解析辅助线保底：视觉模型常漏提取对角线/辅助线，
// 但题干求证里提到的线段（如“求证 AB1⊥平面 A1BD”）可确定补出。
// 保守规则防误报：
// - 恰好两个顶点标签连写的序列（如 AB1、BD、CC1）视为线段提及；
// - “平面”后跟 3 个以上标签（如平面 A1BD）视为该平面三角形/多边形的边；
//   三角形平面（如 A1BD）即使被视觉模型列进了 faces 也要补三边——
//   它的边是图中画出的辅助线，不是几何体的面（实测曾因此漏补 BD、A1D）；
//   4 个以上点且正好是一个已识别的面（如平面 ABCD 是底面）才不补对角线；
// - 文本先去掉全部空白，兼容“平面 A1 B D”“AB1 ⊥ 平面 A1BD”等带空格抄法；
// - 其他 3 个以上标签连写（如 ABC-A1B1C1、底面ABCD）不解析，避免把面名拆成对角线。
function parseAuxEdges(texts, labels, faces) {
  const labelSet = new Set(labels);
  const sorted = [...labels].sort((x, y) => y.length - x.length);
  const faceKeys = new Set((Array.isArray(faces) ? faces : [])
    .map(f => [...new Set((Array.isArray(f) ? f : []).filter(l => labelSet.has(l)))].sort().join('|'))
    .filter(k => k));
  const out = [];
  const seenPair = new Set();
  const addPair = (a, b) => {
    if (!a || !b || a === b) return;
    const key = [a, b].sort().join('|');
    if (seenPair.has(key)) return;
    seenPair.add(key);
    out.push({ a, b, type: 'aux' });
  };
  const subDigits = { '₀': '0', '₁': '1', '₂': '2', '₃': '3', '₄': '4', '₅': '5', '₆': '6', '₇': '7', '₈': '8', '₉': '9' };
  for (const rawText of Array.isArray(texts) ? texts : []) {
    if (typeof rawText !== 'string') continue;
    const text = rawText.replace(/[₀-₉]/g, ch => subDigits[ch]).replace(/[′’]/g, "'").replace(/\s+/g, '');
    let i = 0;
    while (i < text.length) {
      // 在位置 i 尝试匹配一个顶点标签（长标签优先，A1 先于 A）
      const matchAt = pos => {
        for (const l of sorted) {
          if (l && text.startsWith(l, pos)) {
            // 标签后紧跟数字/撇号说明是更长标签的一部分且未匹配上，跳过
            const next = text[pos + l.length];
            if (next && /[0-9']/.test(next) && !/[0-9']$/.test(l)) continue;
            return l;
          }
        }
        return null;
      };
      const first = matchAt(i);
      if (!first) { i += 1; continue; }
      // 收集连写的标签序列
      const seq = [first];
      let j = i + first.length;
      while (j < text.length) {
        const nxt = matchAt(j);
        if (!nxt) break;
        seq.push(nxt);
        j += nxt.length;
      }
      const before = text.slice(Math.max(0, i - 6), i);
      const isPlane = /平面\s*$/.test(before);
      if (seq.length === 2) {
        addPair(seq[0], seq[1]);
      } else if (seq.length >= 3 && isPlane) {
        const uniq = [...new Set(seq)];
        // 三角形平面三边必补（辅助面常被模型误列为 faces）；多边形已有面才跳过对角线
        if (uniq.length === 3 || !faceKeys.has([...uniq].sort().join('|'))) {
          for (let x = 0; x < uniq.length; x++) {
            for (let y = x + 1; y < uniq.length; y++) addPair(uniq[x], uniq[y]);
          }
        }
      }
      i = j;
    }
  }
  return out;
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
  const edgeByPair = new Map();
  const pushEdge = (a, b, type) => {
    const key = [a, b].sort().join('|');
    const prev = edgeByPair.get(key);
    if (prev) {
      // 同一对顶点只保留一条；棱（solid/dashed）优先于 aux
      if (prev.type === 'aux' && type !== 'aux') prev.type = type;
      return;
    }
    const edge = { a, b, type };
    edgeByPair.set(key, edge);
    edges.push(edge);
  };
  for (const e of Array.isArray(raw.edges) ? raw.edges : []) {
    if (!e || !seen.has(e.a) || !seen.has(e.b) || e.a === e.b) continue;
    const type = ['solid', 'dashed', 'aux'].includes(e.type) ? e.type : 'solid';
    pushEdge(e.a, e.b, type);
  }

  const faces = [];
  for (const f of Array.isArray(raw.faces) ? raw.faces : []) {
    if (!Array.isArray(f)) continue;
    const face = f.filter(l => typeof l === 'string' && seen.has(l));
    if (face.length >= 3) faces.push(face);
  }

  const rawKnown = (Array.isArray(raw.known_conditions) ? raw.known_conditions : [])
    .filter(s => typeof s === 'string' && s.trim());
  const known = rawKnown.map(s => s.trim().slice(0, 200)).slice(0, 20);

  // 辅助线保底：从题干/求证文本解析线段名补 aux 边（两端顶点须存在、边不存在才补）。
  // 用未截断的 rawKnown 解析，避免求证句排在后面被条数/长度上限截掉而漏补。
  const auxTexts = [...rawKnown.slice(0, 50), typeof raw.notes === 'string' ? raw.notes : ''];
  for (const e of parseAuxEdges(auxTexts, [...seen], faces)) {
    if (seen.has(e.a) && seen.has(e.b)) pushEdge(e.a, e.b, 'aux');
  }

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
      case 'angle':
        if (ok(c.a) && ok(c.b) && ok(c.c) && c.a !== c.b && c.c !== c.b
          && Number.isFinite(v) && v > 0 && v < 180) {
          out.push({ type: c.type, a: c.a, b: c.b, c: c.c, value: v });
        }
        break;
      case 'angle_between_planes': {
        const p1 = [...new Set((Array.isArray(c.plane1) ? c.plane1 : []).filter(ok))];
        const p2 = [...new Set((Array.isArray(c.plane2) ? c.plane2 : []).filter(ok))];
        if (p1.length >= 3 && p2.length >= 3 && Number.isFinite(v) && v > 0 && v < 180) {
          out.push({ type: c.type, plane1: p1, plane2: p2, value: v });
        }
        break;
      }
      case 'line_plane_angle': {
        const line = (Array.isArray(c.line) ? c.line : []).filter(ok);
        const plane = [...new Set((Array.isArray(c.plane) ? c.plane : []).filter(ok))];
        if (line.length >= 2 && line[0] !== line[1] && plane.length >= 3
          && Number.isFinite(v) && v >= 0 && v <= 90) {
          out.push({ type: c.type, line: line.slice(0, 2), plane, value: v });
        }
        break;
      }
      case 'height': {
        const plane = [...new Set((Array.isArray(c.plane) ? c.plane : []).filter(ok))];
        if (ok(c.point) && plane.length >= 3 && Number.isFinite(v) && v > 0) {
          out.push({ type: c.type, point: c.point, plane, value: v });
        }
        break;
      }
      case 'division': {
        const ratio = Number(c.ratio);
        if (ok(c.p) && ok(c.a) && ok(c.b) && c.a !== c.b
          && Number.isFinite(ratio) && ratio > 0) {
          out.push({ type: c.type, p: c.p, a: c.a, b: c.b, ratio });
        }
        break;
      }
      case 'point_on_segment':
        if (ok(c.p) && ok(c.a) && ok(c.b) && c.a !== c.b) {
          out.push({ type: c.type, p: c.p, a: c.a, b: c.b });
        }
        break;
      case 'point_on_plane': {
        const plane = [...new Set((Array.isArray(c.plane) ? c.plane : []).filter(ok))];
        if (ok(c.p) && plane.length >= 3) out.push({ type: c.type, p: c.p, plane });
        break;
      }
    }
  }
  return out;
}

// 残差向量：每条约束贡献若干残差，全部为 0 即完全满足
function constraintResiduals(pos, idx, constraints, anchors, opts) {
  const P = l => pos[idx[l]];
  const sub = (u, v) => [u[0] - v[0], u[1] - v[1], u[2] - v[2]];
  const norm = u => Math.hypot(u[0], u[1], u[2]);
  const dist = (a, b) => norm(sub(P(a), P(b)));
  const unit = (a, b) => { const u = sub(P(b), P(a)); const n = norm(u) || 1e-9; return [u[0] / n, u[1] / n, u[2] / n]; };
  const dot = (u, v) => u[0] * v[0] + u[1] * v[1] + u[2] * v[2];
  // 平面法向（Newell 法，对顶点顺序不敏感于起始点）；退化时返回零向量
  const planeNormal = pts => {
    const n = [0, 0, 0];
    for (let i = 0; i < pts.length; i++) {
      const p = P(pts[i]), q = P(pts[(i + 1) % pts.length]);
      n[0] += (p[1] - q[1]) * (p[2] + q[2]);
      n[1] += (p[2] - q[2]) * (p[0] + q[0]);
      n[2] += (p[0] - q[0]) * (p[1] + q[1]);
    }
    const nn = norm(n);
    return nn < 1e-12 ? [0, 0, 0] : [n[0] / nn, n[1] / nn, n[2] / nn];
  };
  const planeDist = (point, pts) => {
    const n = planeNormal(pts);
    return dot(sub(P(point), P(pts[0])), n);
  };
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
      case 'angle': {
        const cos = dot(unit(c.b, c.a), unit(c.b, c.c));
        r.push(2 * (cos - Math.cos(c.value * Math.PI / 180)));
        break;
      }
      case 'angle_between_planes': {
        // 平面夹角取锐角/补角等价：用法向 cos 绝对值与目标 cos 绝对值比
        const cos = Math.abs(dot(planeNormal(c.plane1), planeNormal(c.plane2)));
        r.push(2 * (cos - Math.abs(Math.cos(c.value * Math.PI / 180))));
        break;
      }
      case 'line_plane_angle': {
        // sin(线面角) = |线方向 · 平面法向|
        const s = Math.abs(dot(unit(c.line[0], c.line[1]), planeNormal(c.plane)));
        r.push(2 * (s - Math.sin(c.value * Math.PI / 180)));
        break;
      }
      case 'height':
        r.push(3 * (Math.abs(planeDist(c.point, c.plane)) - c.value) / Math.max(1, c.value));
        break;
      case 'division': {
        // AP:PB = ratio => P = (A + ratio*B) / (1 + ratio)
        const p = P(c.p), a = P(c.a), b = P(c.b), t = c.ratio / (1 + c.ratio);
        for (let k = 0; k < 3; k++) r.push(3 * (p[k] - (a[k] + t * (b[k] - a[k]))));
        break;
      }
      case 'point_on_segment': {
        const p = P(c.p), a = P(c.a), ab = sub(P(c.b), a);
        const len2 = dot(ab, ab) || 1e-12;
        let t = dot(sub(p, a), ab) / len2;
        t = Math.min(1, Math.max(0, t));
        for (let k = 0; k < 3; k++) r.push(3 * (p[k] - (a[k] + t * ab[k])));
        break;
      }
      case 'point_on_plane':
        r.push(2 * planeDist(c.p, c.plane));
        break;
    }
  }
  // 锚点：固定刚体自由度（平移+旋转），防漂移
  if (anchors) {
    const [a0, a1, a2] = anchors;
    if (a0) { const p = P(a0); r.push(10 * p[0], 10 * p[1], 10 * p[2]); }
    // a1 只锚 z=0，不锚 y：把第二个底面点强压到 x 轴会让多边形相邻顶点塌缩重合
    if (a1) { const p = P(a1); r.push(10 * p[2]); }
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
  // 高度奖励（防塌缩重解时启用）：z 跨度不足目标值时惩罚
  if (opts && opts.heightWeight) {
    const zs = labels.map(l => P(l)[2]);
    const zSpan = Math.max(...zs) - Math.min(...zs);
    r.push(opts.heightWeight * Math.max(0, (opts.heightTarget || 1) - zSpan));
  }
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
  const dot = (u, v) => u[0] * v[0] + u[1] * v[1] + u[2] * v[2];
  const planeNormal = pts => {
    const n = [0, 0, 0];
    for (let i = 0; i < pts.length; i++) {
      const p = P(pts[i]), q = P(pts[(i + 1) % pts.length]);
      n[0] += (p[1] - q[1]) * (p[2] + q[2]);
      n[1] += (p[2] - q[2]) * (p[0] + q[0]);
      n[2] += (p[0] - q[0]) * (p[1] + q[1]);
    }
    const nn = norm(n);
    return nn < 1e-12 ? [0, 0, 0] : [n[0] / nn, n[1] / nn, n[2] / nn];
  };
  const planeDist = (point, pts) => dot(sub(P(point), P(pts[0])), planeNormal(pts));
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
      // 角度类误差用 cos/sin 差（无量纲，与 perpendicular 的 cos 误差同口径）
      case 'angle':
        return Math.abs(dot(unit(c.b, c.a), unit(c.b, c.c)) - Math.cos(c.value * Math.PI / 180));
      case 'angle_between_planes':
        return Math.abs(Math.abs(dot(planeNormal(c.plane1), planeNormal(c.plane2)))
          - Math.abs(Math.cos(c.value * Math.PI / 180)));
      case 'line_plane_angle':
        return Math.abs(Math.abs(dot(unit(c.line[0], c.line[1]), planeNormal(c.plane)))
          - Math.sin(c.value * Math.PI / 180));
      case 'height':
        return Math.abs(Math.abs(planeDist(c.point, c.plane)) - c.value);
      case 'division': {
        const p = P(c.p), a = P(c.a), b = P(c.b), t = c.ratio / (1 + c.ratio);
        return norm([p[0] - (a[0] + t * (b[0] - a[0])),
          p[1] - (a[1] + t * (b[1] - a[1])), p[2] - (a[2] + t * (b[2] - a[2]))]);
      }
      case 'point_on_segment': {
        const p = P(c.p), a = P(c.a), ab = sub(P(c.b), a);
        const len2 = dot(ab, ab) || 1e-12;
        let t = dot(sub(p, a), ab) / len2;
        t = Math.min(1, Math.max(0, t));
        return norm([p[0] - (a[0] + t * ab[0]), p[1] - (a[1] + t * ab[1]), p[2] - (a[2] + t * ab[2])]);
      }
      case 'point_on_plane':
        return Math.abs(planeDist(c.p, c.plane));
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
function lmOptimize(labels, idx, constraints, anchors, init, opts) {
  const nVar = labels.length * 3;
  let x = init.flat();
  const unpack = v => labels.map((_, i) => [v[i * 3], v[i * 3 + 1], v[i * 3 + 2]]);
  const residuals = v => constraintResiduals(unpack(v), idx, constraints, anchors, opts);
  let r = residuals(x);
  let cost = r.reduce((s, v) => s + v * v, 0);
  let lambda = 1e-3;
  const maxIter = nVar > 42 ? 150 : 300;
  for (let iter = 0; iter < maxIter && cost > 1e-14; iter++) {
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


// ---------- 形状模板约束（代码自动补，不依赖文本模型） ----------
// 文本模型常漏侧棱垂直/等高等隐含约束，缺了求解器会找到压扁的退化解
// （棱长都满足但模型成平面）。这里按顶点命名和图形类型确定性补全。
function templateConstraints(labels, faces, solidType) {
  const labelSet = new Set(labels);
  const out = [];
  const type = String(solidType || '');
  // 配对：A1<->A、B1<->B 等（也兼容 A' 写法；下标 2 等仅棱柱/正方体类认，
  // 避免把辅助点 E2 之类误配对；圆柱多边形近似 A1..A8 的基名 A 不存在，不会误配）
  const pairs = [];
  for (const l of labels) {
    const m = l.match(/^(.+?)([0-9]+|')$/);
    if (!m || !labelSet.has(m[1])) continue;
    const suffix = m[2];
    if (suffix !== '1' && suffix !== "'" && !/棱柱|正方体|长方体|圆柱|圆台/.test(type)) continue;
    pairs.push({ base: m[1], top: l });
  }
  const baseLabels = pairs.map(p => p.base);
  const topLabels = pairs.map(p => p.top);
  const isOblique = type.includes('斜');
  const isFrustum = type.includes('棱台') || type.includes('圆台');
  // 配对点：直棱柱/正方体 vertical（在正上方）；斜棱柱侧棱倾斜只加平行；
  // 棱台上下底大小不同，配对点不可能竖直对齐，加 vertical 会让约束矛盾
  for (const pr of pairs) {
    if (!isOblique && !isFrustum) out.push({ type: 'vertical', a: pr.top, b: pr.base });
  }
  if (isFrustum && pairs.length >= 3) {
    out.unshift({ type: 'coplanar', points: [...topLabels] });
    out.unshift({ type: 'coplanar', points: [...baseLabels] });
    // 上下底对应边平行
    for (let i = 0; i < pairs.length; i++) {
      const j = (i + 1) % pairs.length;
      out.push({ type: 'parallel', a: pairs[i].base, b: pairs[j].base, c: pairs[i].top, d: pairs[j].top });
    }
  }
  if (isOblique) {
    for (let i = 1; i < pairs.length; i++) {
      out.push({ type: 'parallel', a: pairs[0].base, b: pairs[0].top, c: pairs[i].base, d: pairs[i].top });
    }
  }
  for (let i = 1; i < pairs.length; i++) {
    out.push({ type: 'ratio', a: pairs[i].base, b: pairs[i].top, c: pairs[0].base, d: pairs[0].top, value: 1 });
  }
  const isPrism = type.includes('棱柱') || (type.includes('组合') && pairs.length >= 3);
  const isCubeLike = type.includes('正方体') || type.includes('长方体');
  if ((isPrism || isCubeLike) && pairs.length >= 3) {
    // 底面/顶面共面（放最前面，求解器据此选锚点底面，避免锚到侧面）
    out.unshift({ type: 'coplanar', points: [...topLabels] });
    out.unshift({ type: 'coplanar', points: [...baseLabels] });
    // 侧棱垂直底面：每条侧棱垂直于底面内过其足点的两条边（斜棱柱除外）
    for (const pr of isOblique ? [] : pairs) {
      const others = baseLabels.filter(l => l !== pr.base).slice(0, 2);
      for (const o of others) {
        out.push({ type: 'perpendicular', a: pr.base, b: pr.top, c: pr.base, d: o });
      }
    }
  }
  if (isCubeLike) {
    // 每个面相邻边垂直（用面顶点顺序，不用 edges 以免误伤对角辅助线）
    for (const f of Array.isArray(faces) ? faces : []) {
      const pts = (Array.isArray(f) ? f : []).filter(l => labelSet.has(l));
      for (let i = 0; i < pts.length; i++) {
        const a = pts[i], b = pts[(i + 1) % pts.length], c = pts[(i + 2) % pts.length];
        if (a !== b && b !== c) out.push({ type: 'perpendicular', a, b, c: b, d: c });
      }
    }
  }
  if (type.includes('棱锥')) {
    // 底面共面：取顶点数最多的面为底面
    let baseFace = null;
    for (const f of Array.isArray(faces) ? faces : []) {
      const pts = (Array.isArray(f) ? f : []).filter(l => labelSet.has(l));
      if (pts.length >= 3 && (!baseFace || pts.length > baseFace.length)) baseFace = pts;
    }
    if (baseFace) out.unshift({ type: 'coplanar', points: [...new Set(baseFace)] });
  }
  return out;
}

function constraintKey(c) {
  const pts = c.points ? [...c.points].sort().join(',') : '';
  const plane = c.plane ? [...c.plane].sort().join(',') : '';
  const plane1 = c.plane1 ? [...c.plane1].sort().join(',') : '';
  const plane2 = c.plane2 ? [...c.plane2].sort().join(',') : '';
  const line = c.line ? [...c.line].sort().join(',') : '';
  return [c.type, c.a || '', c.b || '', c.c || '', c.d || '', c.p || '', c.point || '',
    pts, plane, plane1, plane2, line,
    c.value !== undefined ? Number(c.value).toFixed(6) : '',
    c.ratio !== undefined ? Number(c.ratio).toFixed(6) : ''].join('|');
}
function mergeConstraints(primary, extra) {
  const seen = new Set();
  const out = [];
  for (const c of [...primary, ...extra]) {
    const k = constraintKey(c);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(c);
  }
  return out;
}

// 防塌缩：z 跨度相对 xy 跨度过小，或点集近共面（协方差最小特征值近零）判退化
function degeneracyInfo(pos) {
  const spans = [0, 1, 2].map(k => {
    const vs = pos.map(p => p[k]);
    return Math.max(...vs) - Math.min(...vs);
  });
  const xySpan = Math.max(spans[0], spans[1], 1e-9);
  const zRatio = spans[2] / xySpan;
  // 协方差矩阵最小特征值（Jacobi 迭代），近零说明所有点近共面
  const n = pos.length;
  const mean = [0, 1, 2].map(k => pos.reduce((s2, p) => s2 + p[k], 0) / n);
  const cov = [[0,0,0],[0,0,0],[0,0,0]];
  for (const p of pos) {
    const d = [p[0]-mean[0], p[1]-mean[1], p[2]-mean[2]];
    for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) cov[i][j] += d[i] * d[j] / n;
  }
  const a = cov.map(r => [...r]);
  for (let sweep = 0; sweep < 30; sweep++) {
    let off = 0;
    for (const [i, j] of [[0,1],[0,2],[1,2]]) {
      off += Math.abs(a[i][j]);
      if (Math.abs(a[i][j]) < 1e-14) continue;
      const theta = 0.5 * Math.atan2(2 * a[i][j], a[j][j] - a[i][i]);
      const c = Math.cos(theta), sn = Math.sin(theta);
      for (let k = 0; k < 3; k++) {
        const aik = a[i][k], ajk = a[j][k];
        a[i][k] = c * aik - sn * ajk;
        a[j][k] = sn * aik + c * ajk;
      }
      for (let k = 0; k < 3; k++) {
        const aki = a[k][i], akj = a[k][j];
        a[k][i] = c * aki - sn * akj;
        a[k][j] = sn * aki + c * akj;
      }
    }
    if (off < 1e-14) break;
  }
  const eig = [a[0][0], a[1][1], a[2][2]].sort((x, y) => x - y);
  const flatRatio = eig[2] > 1e-12 ? Math.sqrt(Math.max(0, eig[0]) / eig[2]) : 0;
  // 阈值取近零：塌缩解 z 跨度≈0；合法扁图形（高0.3底4，zRatio≈0.075）不能误杀
  return { spans, zRatio, flatRatio, degenerate: zRatio < 0.02 || flatRatio < 0.01 };
}

// 约束求解入口：多起点，选残差最小；返回 {vertices, maxError, constraintCount} 或抛错
function solveConstraints(labels, constraints, faces, solidType, _normalized) {
  if (!labels || labels.length < 3) throw new Error('顶点不足，无法约束求解');
  if (!constraints || constraints.length < 2) throw new Error('约束太少，无法约束求解');
  // 尺度归一化：棱长 100 或 0.01 时锚点/正则权重失衡，先缩放到 ~1 求解再放大
  if (!_normalized) {
    const dv = constraints.filter(c => c.type === 'distance' || c.type === 'height').map(c => c.value);
    const s = dv.length ? Math.max(...dv) : 1;
    if (s > 10 || s < 0.1) {
      const scaled = constraints.map(c => (c.type === 'distance' || c.type === 'height')
        ? { ...c, value: c.value / s } : c);
      const res = solveConstraints(labels, scaled, faces, solidType, true);
      return {
        vertices: res.vertices.map(v => ({ label: v.label, x: v.x * s, y: v.y * s, z: v.z * s })),
        maxError: res.maxError * s,
        constraintCount: res.constraintCount
      };
    }
  }
  const idx = {};
  labels.forEach((l, i) => { idx[l] = i; });

  // 形状模板约束自动补全并与翻译约束合并去重（模板在前，底面共面优先作锚点）
  const merged = mergeConstraints(templateConstraints(labels, faces, solidType), constraints);
  // 面共面自动补约束（四边形面必须共面）
  const all = [...merged];
  for (const f of Array.isArray(faces) ? faces : []) {
    const pts = (Array.isArray(f) ? f : []).filter(l => idx[l] !== undefined);
    if (pts.length >= 4) all.push({ type: 'coplanar', points: [...new Set(pts)] });
  }

  // 锚点选择：优先共面（底面）前三点；有 vertical 时锚其足点
  let base = null;
  // 锚点底面优先选点数最多的共面组（圆柱底面 8 点 vs 侧面 4 点），
  // 同点数时优先不含配对顶点的组（真底面），避免锚到侧面导致压扁；
  // 注意 A2/B3 这类标签不以 1 结尾，旧规则会把圆柱侧面误选为底面
  // 只在模板/翻译约束里选（merged），不看面自动补的共面：
  // 三棱柱侧面 4 点比底面 3 点多，看全部会误选侧面
  const copGroupsAll = merged.filter(c => c.type === 'coplanar');
  const maxCopPts = copGroupsAll.length ? Math.max(...copGroupsAll.map(c => c.points.length)) : 0;
  const cop = copGroupsAll.find(c => c.points.length === maxCopPts
      && c.points.every(l => !/(1|')$/.test(l)))
    || copGroupsAll.find(c => c.points.length === maxCopPts)
    || copGroupsAll[0];
  if (cop) base = cop.points.slice(0, 3);
  else {
    const face = (Array.isArray(faces) ? faces : []).find(f => Array.isArray(f) && f.length >= 3);
    base = face ? face.slice(0, 3) : labels.slice(0, 3);
  }
  const vert = all.find(c => c.type === 'vertical');
  if (vert && base.includes(vert.b)) {
    base = [vert.b, ...base.filter(l => l !== vert.b)].slice(0, 3);
  }
  // 圆心类点（O 或与底面多点等距）作原点锚点：锚圆周点会把圆心挤偏导致塌缩
  let anchors = base;
  // 只有与底面共面（在底面共面组里）的圆心才能作原点锚点；
  // 组合体顶面中心、球心等不在底面内，锚到原点会与底面 z=0 矛盾把模型压扁
  const baseGroup = cop ? cop.points : base;
  // 圆柱/圆台/圆锥的底面圆心 O 不在底面共面组名单里，但它与底面多点有
  // 半径距离约束、且是 vertical 的足点，这种 O 在底面内，可作原点锚点；
  // 组合体顶面中心 O 与底面点无距离约束、球心 O 无 vertical，都排除
  const center = labels.find(l => l === 'O' && baseGroup.includes(l))
    || labels.find(l => l === 'O'
      && all.some(c => c.type === 'vertical' && c.b === l)
      && all.filter(c => c.type === 'distance'
        && ((c.a === l && baseGroup.includes(c.b)) || (c.b === l && baseGroup.includes(c.a)))).length >= 3)
    || labels.find(l => baseGroup.includes(l)
      && all.filter(c => c.type === 'distance' && (c.a === l || c.b === l)).length >= 4);
  if (center && center !== base[0]) anchors = [center, base[0], base[1]];

  // 尺度估计
  const distVals = all.filter(c => c.type === 'distance' || c.type === 'height').map(c => c.value);
  const scale = distVals.length ? Math.max(...distVals) : 3;

  // 确定性伪随机，多起点
  let seed = 42;
  const rand = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  const baseSet = new Set(base);
  const starts = [];
  // 起点1（结构化）：共面组（底面/顶面多边形）按顺序排圆周，vertical 配对同 xy 抬高，
  // 其余点居中抬高。圆柱/圆台多边形近似靠这个起点接近真解，随机起点很难收敛。
  {
    const initPos = {};
    const copGroups = all.filter(c => c.type === 'coplanar').map(c => c.points);
    let level = 0;
    for (const group of copGroups) {
      const fresh = group.filter(l => !initPos[l]);
      if (fresh.length < 3) continue;
      // 半径估计：组内边长约束优先（正多边形边长 s => 半径 s/(2sin(π/n))，
      // 正方形底边 2 时半径 1.414，比拍脑袋的 scale*0.45 接近真解得多）
      let rad = scale * 0.45;
      const innerDist = all.filter(c => c.type === 'distance'
        && group.includes(c.a) && group.includes(c.b)).map(c => c.value);
      if (innerDist.length) {
        rad = Math.min(...innerDist) / (2 * Math.sin(Math.PI / Math.max(3, fresh.length)));
      }
      if (!innerDist.length) {
        // 组内无边长时用组外圆心到圆周的距离作半径（圆柱/圆锥）
        for (const c of all) {
          if (c.type !== 'distance') continue;
          const inGroup = group.includes(c.a) ? c.a : (group.includes(c.b) ? c.b : null);
          const other = inGroup === c.a ? c.b : c.a;
          if (inGroup && !group.includes(other)) { rad = c.value; break; }
        }
      }
      fresh.forEach((l, i) => {
        const ang = (i / fresh.length) * Math.PI * 2;
        initPos[l] = [rad * Math.cos(ang), rad * Math.sin(ang), level * scale * 0.8];
      });
      level++;
    }
    // 圆心类点：与某共面组多点有距离约束的组外点，放该组重心
    for (const l of labels) {
      if (initPos[l]) continue;
      for (const group of copGroups) {
        const linked = all.filter(c => c.type === 'distance'
          && ((c.a === l && group.includes(c.b)) || (c.b === l && group.includes(c.a)))).length;
        if (linked >= 3 && group.every(g => initPos[g])) {
          initPos[l] = [0, 1, 2].map(k => group.reduce((s, g) => s + initPos[g][k], 0) / group.length);
          break;
        }
      }
    }
    for (const c of all.filter(c2 => c2.type === 'vertical')) {
      if (initPos[c.b] && !initPos[c.a]) initPos[c.a] = [initPos[c.b][0], initPos[c.b][1], initPos[c.b][2] + scale * 0.6];
      if (initPos[c.a] && !initPos[c.b]) initPos[c.b] = [initPos[c.a][0], initPos[c.a][1], Math.max(0, initPos[c.a][2] - scale * 0.6)];
    }
    starts.push(labels.map((l, i) => initPos[l]
      || [scale * 0.3 * Math.cos(i * 1.7), scale * 0.3 * Math.sin(i * 1.7), scale * 0.6]));
  }
  // 多顶点时减少随机起点，防 Workers 超时（18 顶点数值雅可比很贵）
  const nRandom = labels.length > 14 ? 2 : (labels.length > 12 ? 4 : 7);
  for (let s = 0; s < nRandom; s++) {
    starts.push(labels.map(l => baseSet.has(l)
      ? [(rand() - 0.5) * scale * 1.6, (rand() - 0.5) * scale * 1.6, 0]
      : [(rand() - 0.5) * scale * 1.6, (rand() - 0.5) * scale * 1.6, rand() * scale * 0.9]));
  }

  // 多起点求解：优先选非退化（不塌缩）解中残差最小者
  const runStarts = (opts, extraStarts) => {
    let bestOk = null, bestAny = null;
    for (const init of [...starts, ...(extraStarts || [])]) {
      try {
        const res = lmOptimize(labels, idx, all, anchors, init, opts);
        res.degen = degeneracyInfo(res.pos);
        // 顶点重合也算退化：多起点里优先选不重合的解，而不是事后整单拒绝
        let minPair = Infinity;
        for (let i = 0; i < res.pos.length; i++) {
          for (let j = i + 1; j < res.pos.length; j++) {
            const a = res.pos[i], b = res.pos[j];
            minPair = Math.min(minPair, Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]));
          }
        }
        if (minPair < Math.min(0.05, scale * 0.02)) res.degen.degenerate = true;
        if (!bestAny || res.cost < bestAny.cost) bestAny = res;
        if (!res.degen.degenerate && (!bestOk || res.cost < bestOk.cost)) bestOk = res;
        if (bestOk && bestOk.cost < 1e-12) break;
      } catch (e) { /* 单个起点失败不影响其他 */ }
    }
    return { bestOk, bestAny };
  };
  let { bestOk, bestAny } = runStarts(null);
  if (!bestOk) {
    // 全部塌缩：加强 z 高度奖励、换一批抬高起点重解
    const raised = [];
    for (let s2 = 0; s2 < 6; s2++) {
      raised.push(labels.map(l => baseSet.has(l)
        ? [(rand() - 0.5) * scale * 1.6, (rand() - 0.5) * scale * 1.6, 0]
        : [(rand() - 0.5) * scale * 1.2, (rand() - 0.5) * scale * 1.2, scale * (0.5 + rand() * 0.6)]));
    }
    const retry = runStarts({ heightWeight: 3, heightTarget: scale * 0.5 }, raised);
    bestOk = retry.bestOk;
    if (retry.bestAny && (!bestAny || retry.bestAny.cost < bestAny.cost)) bestAny = retry.bestAny;
  }
  const best = bestOk || bestAny;
  if (!best) throw new Error('约束求解失败');
  if (!bestOk) {
    throw new Error('约束求解塌缩退化（z 跨度比 ' + best.degen.zRatio.toFixed(3) + '），判定不可靠');
  }

  const errors = constraintErrors(best.pos, idx, merged);
  const maxError = errors.length ? Math.max(...errors) : 0;
  // 误差阈值按尺度相对化：棱长 100 的题误差 0.5 仍是高精度，不能用绝对 0.08 误杀
  if (maxError > Math.max(0.08, scale * 0.02)) {
    throw new Error('约束求解残差过大（最大误差 ' + maxError.toFixed(3) + '），判定不可靠');
  }
  // 防塌缩检查：任意两顶点不能重合（阈值随尺度，小尺度题不误杀）
  for (let i = 0; i < labels.length; i++) {
    for (let j = i + 1; j < labels.length; j++) {
      const a = best.pos[i], b = best.pos[j];
      if (Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]) < Math.min(0.05, scale * 0.02)) {
        throw new Error('约束求解出现顶点重合，判定不可靠');
      }
    }
  }
  return {
    vertices: labels.map((l, i) => ({ label: l, x: best.pos[i][0], y: best.pos[i][1], z: best.pos[i][2] })),
    maxError,
    constraintCount: merged.length
  };
}

// ---------- 调用模型（OpenAI 兼容接口，视觉/文本共用） ----------
// 可靠性设计（2026-12-15 识别失败修复）：
// 旧版上游调用无超时，三步失败再回退两步+单步 4 个模型，429 只隔 1.5s 连打，
// 总耗时可拖到几分钟，手机浏览器先放弃，前端只能报“网络请求失败”。
// 新版：单次上游 25s 超时、整单 80s 预算、429/5xx 指数退避 1s/2s/4s+抖动、
// 模型去重轮换、限流/超时不再回退重复打同一批模型、错误带明确 code。
const UPSTREAM_TIMEOUT_MS = 25000;
const TOTAL_BUDGET_MS = 80000;

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
function codedError(code, message) {
  const e = new Error(message);
  e.code = code;
  e.retryable = code === 'RATE_LIMITED' || code === 'UPSTREAM' || code === 'TIMEOUT';
  return e;
}
function makeBudget(env) {
  const total = parseInt((env && env.AI_TOTAL_BUDGET_MS) || '', 10) || TOTAL_BUDGET_MS;
  const deadline = Date.now() + total;
  return { deadline, remaining: () => deadline - Date.now() };
}
function retryBaseMs(env) {
  return parseInt((env && env.AI_RETRY_BASE_MS) || '', 10) || 1000;
}
// 第 attempt 次失败后的退避：1s/2s/4s（以 base 为单位）+ 0~30% 随机抖动，防同时重试撞限流
function backoffDelay(env, attempt) {
  const base = retryBaseMs(env) * Math.pow(2, attempt);
  return base + Math.random() * base * 0.3;
}
async function waitBackoff(env, budget, attempt) {
  const delay = backoffDelay(env, attempt);
  if (budget && budget.remaining() < delay + 1000) return false; // 预算不够就别等了
  await sleep(delay);
  return true;
}

async function callChat(env, model, messages, budget) {
  const apiKey = env.AI_API_KEY || '';
  const baseUrl = (env.AI_BASE_URL || 'https://open.bigmodel.cn/api/paas/v4').replace(/\/+$/, '');
  const perCall = parseInt((env && env.AI_UPSTREAM_TIMEOUT_MS) || '', 10) || UPSTREAM_TIMEOUT_MS;
  const remaining = budget ? budget.remaining() : perCall;
  if (remaining <= 0) throw codedError('TIMEOUT', '识别总时间预算已用完');
  const timeoutMs = Math.max(1, Math.min(perCall, remaining));
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  let timer = null;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      if (controller) { try { controller.abort(); } catch (e) { /* ignore */ } }
      reject(codedError('TIMEOUT', '识图模型响应超时（' + Math.round(timeoutMs / 1000) + ' 秒）'));
    }, timeoutMs);
  });
  let resp;
  try {
    resp = await Promise.race([
      fetch(baseUrl + '/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer ' + apiKey
        },
        body: JSON.stringify({ model, temperature: 0, messages }),
        signal: controller ? controller.signal : undefined
      }),
      timeoutPromise
    ]);
  } catch (e) {
    if (e && e.code === 'TIMEOUT') throw e;
    if (e && (e.name === 'AbortError' || e.name === 'TimeoutError')) {
      throw codedError('TIMEOUT', '识图模型响应超时');
    }
    throw codedError('UPSTREAM', '连接识图服务失败：' + (e && e.message ? e.message.slice(0, 120) : '网络异常'));
  } finally {
    if (timer) clearTimeout(timer);
  }
  if (!resp.ok) {
    const body = await resp.text().catch(() => '');
    if (resp.status === 429) {
      throw codedError('RATE_LIMITED', '免费识图模型访问量过大（429）' + (body ? '：' + body.slice(0, 120) : ''));
    }
    const err = codedError('UPSTREAM', '识图接口返回 ' + resp.status + (body ? '：' + body.slice(0, 200) : ''));
    if (resp.status < 500) err.retryable = false; // 401/400 等重试也没用
    throw err;
  }
  let data;
  try { data = await resp.json(); } catch (e) {
    throw codedError('UPSTREAM', '识图接口返回内容无法解析');
  }
  return data && data.choices && data.choices[0] && data.choices[0].message
    ? data.choices[0].message.content
    : '';
}

// 同一模型重试（文本模型用）：429/5xx/超时退避重试，最多 3 次，受总预算约束
async function callChatRetry(env, model, messages, budget) {
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await callChat(env, model, messages, budget);
    } catch (e) {
      lastErr = e;
      if (!e.retryable || attempt === 2) throw e;
      if (!(await waitBackoff(env, budget, attempt))) throw e;
    }
  }
  throw lastErr;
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
function parseError(message) {
  const e = new Error(message);
  e.code = 'PARSE';
  return e;
}

// 单步旧逻辑：视觉模型直接给坐标（两步失败时保底）
async function callModel(env, imageDataUrl, model, budget) {
  const text = await callChat(env, model, visionMessages(RECOGNIZE_PROMPT, imageDataUrl), budget);
  const parsed = extractJson(text);
  throwIfError(parsed);
  const cleaned = cleanModel(parsed);
  if (!cleaned) throw parseError('模型返回内容无法解析为几何结构，请换一张更清晰的图重试');
  return cleaned;
}

// 第一步：视觉模型只提取结构（顶点标签/棱/面/条件），不要坐标
async function callExtract(env, imageDataUrl, model, budget) {
  const text = await callChat(env, model, visionMessages(EXTRACT_PROMPT, imageDataUrl), budget);
  const parsed = extractJson(text);
  throwIfError(parsed);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw parseError('结构提取结果无法解析');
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
  if (labels.length < 3) throw parseError('结构提取结果顶点不足');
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
async function callSolve(env, structure, budget) {
  const model = env.AI_TEXT_MODEL || 'glm-4-flash';
  const text = await callChatRetry(env, model, [{ role: 'user', content: buildSolvePrompt(structure) }], budget);
  const parsed = extractJson(text);
  throwIfError(parsed);
  const vertices = Array.isArray(parsed) ? parsed
    : (parsed && Array.isArray(parsed.vertices) ? parsed.vertices : null);
  if (!vertices || vertices.length < 3) throw parseError('坐标求解结果无法解析');
  return vertices;
}

// 视觉模型轮换：去重顺序 4.6v -> 4.1v-thinking -> 4v；
// 429/5xx/超时换模型前指数退避（1s/2s/4s+抖动），解析失败短等 0.3s 换下一个
async function withVisionModels(env, budget, fn) {
  const models = [...new Set([env.AI_MODEL || 'glm-4.6v-flash', 'glm-4.1v-thinking-flash', 'glm-4v-flash'])];
  let lastErr;
  for (let i = 0; i < models.length; i++) {
    try {
      return await fn(models[i]);
    } catch (e) {
      lastErr = e;
      if (e.userError) throw e;
      if (i === models.length - 1) break;
      if (e.retryable) {
        if (!(await waitBackoff(env, budget, i))) break;
      } else {
        await sleep(Math.min(300, Math.max(0, budget ? budget.remaining() : 300)));
      }
    }
  }
  throw lastErr || new Error('视觉模型调用失败');
}

async function extractStructure(env, imageDataUrl, budget) {
  return withVisionModels(env, budget, model => callExtract(env, imageDataUrl, model, budget));
}

// 三步识别第二步：文本模型把条件翻译成约束 JSON
async function callConstraints(env, structure, budget) {
  const model = env.AI_TEXT_MODEL || 'glm-4-flash';
  const text = await callChatRetry(env, model, [{ role: 'user', content: buildConstraintPrompt(structure) }], budget);
  const parsed = extractJson(text);
  throwIfError(parsed);
  const raw = Array.isArray(parsed) ? parsed
    : (parsed && Array.isArray(parsed.constraints) ? parsed.constraints : null);
  if (!raw) throw parseError('约束翻译结果无法解析');
  const constraints = sanitizeConstraints(raw, structure.vertices);
  if (constraints.length < 2) throw parseError('约束翻译有效约束太少');
  return constraints;
}

// 三步：提取结构 -> 翻译约束 -> 代码数值求解+验算
async function recognizeThreeStep(env, structure, budget) {
  const constraints = await callConstraints(env, structure, budget);
  const solved = solveConstraints(structure.vertices, constraints, structure.faces, structure.solid_type);
  const cleaned = cleanModel({ ...structure, vertices: solved.vertices });
  if (!cleaned || cleaned.vertices.length < structure.vertices.length) {
    throw parseError('约束求解未覆盖全部顶点');
  }
  const note = '坐标由约束求解（' + solved.constraintCount + ' 条约束，最大误差 ' + solved.maxError.toFixed(3) + '）';
  cleaned.notes = cleaned.notes ? cleaned.notes + '；' + note : note;
  return cleaned;
}

// 两步：提取结构 -> 文本模型解坐标 -> 合并清洗（三步失败时回退）
async function recognizeTwoStep(env, structure, budget) {
  const vertices = await callSolve(env, structure, budget);
  const cleaned = cleanModel({ ...structure, vertices });
  // 坐标必须覆盖全部顶点标签，缺了说明求解不可靠，回退单步
  if (!cleaned || cleaned.vertices.length < structure.vertices.length) {
    throw parseError('坐标求解未覆盖全部顶点');
  }
  return cleaned;
}

// 顺序：三步（约束求解）-> 两步（文本解坐标）-> 单步（视觉直接给坐标），逐级保底；
// 但限流/超时/上游异常说明服务正忙，回退只会重复打同一批模型加重限流并拖超时，
// 这类错误直接带 code 返回；只有解析/求解类失败才回退，且回退前查剩余预算。
async function recognize(env, imageDataUrl) {
  const budget = makeBudget(env);
  const isServiceBusy = e => e && (e.code === 'RATE_LIMITED' || e.code === 'TIMEOUT' || e.code === 'UPSTREAM');
  let structure = null;
  try {
    structure = await extractStructure(env, imageDataUrl, budget);
  } catch (e) {
    if (e.userError || isServiceBusy(e)) throw e;
    // 结构解析失败才走单步保底
  }
  if (structure) {
    try {
      return await recognizeThreeStep(env, structure, budget);
    } catch (e) {
      if (e.userError || isServiceBusy(e)) throw e;
      // 三步解析/求解失败回退两步
    }
    if (budget.remaining() > 20000) {
      try {
        return await recognizeTwoStep(env, structure, budget);
      } catch (e) {
        if (e.userError || isServiceBusy(e)) throw e;
        // 两步失败回退单步
      }
    }
  }
  if (budget.remaining() <= 5000) {
    throw codedError('TIMEOUT', '识别总时间预算已用完');
  }
  return withVisionModels(env, budget, model => callModel(env, imageDataUrl, model, budget));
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
    const code = e.code || (e.userError ? 'NOT_GEOMETRY' : 'UPSTREAM');
    const status = e.userError ? 422
      : code === 'RATE_LIMITED' ? 429
      : code === 'TIMEOUT' ? 504
      : 502;
    const message = code === 'RATE_LIMITED'
      ? '免费识图模型当前访问量过大，已自动重试仍忙。请等一分钟再点一次识别。'
      : code === 'TIMEOUT'
        ? '识别超时：模型响应太慢，已自动重试。请稍后再试，或把图片裁小、拍清晰一点再上传。'
        : code === 'UPSTREAM'
          ? '识图服务暂时异常，已自动重试。请稍后再试。'
          : (e.message || '识别失败，请稍后再试');
    return jsonResponse(status, { ok: false, code, message });
  }
}

// 仅供本地测试
export const _internals = { extractJson, cleanModel, parseAuxEdges, recognize, callChat, callChatRetry, backoffDelay, makeBudget, buildSolvePrompt, buildConstraintPrompt, sanitizeConstraints, solveConstraints, constraintErrors, templateConstraints, mergeConstraints, degeneracyInfo, constraintResiduals, lmOptimize };
