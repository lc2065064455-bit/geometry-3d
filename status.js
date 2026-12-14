'use strict';
/**
 * GET /api/status — 前端用来判断识图是否已配置密钥
 */
module.exports = function handler(req, res) {
  const obj = {
    ok: true,
    ai_configured: Boolean(process.env.AI_API_KEY),
    daily_limit: parseInt(process.env.DAILY_LIMIT || '20', 10)
  };
  if (typeof res.status === 'function' && typeof res.json === 'function') {
    return res.status(200).json(obj);
  }
  const body = JSON.stringify(obj);
  res.writeHead(200, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body)
  });
  res.end(body);
};
