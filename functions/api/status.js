// GET /api/status — 前端用来判断识图是否已配置密钥（Cloudflare Pages Function）
export async function onRequestGet(context) {
  const env = context.env || {};
  return new Response(JSON.stringify({
    ok: true,
    ai_configured: Boolean(env.AI_API_KEY),
    daily_limit: parseInt(env.DAILY_LIMIT || '20', 10)
  }), {
    status: 200,
    headers: { 'Content-Type': 'application/json; charset=utf-8' }
  });
}
