// NavPulse 晚间净值披露主动推送定时 Worker（严格 $0 Cloudflare Cron，优先读纯静态 push-digest.json，不碰任何私人金额）
import { runStaticMarketNotify } from '../../pages-sync/lib/pushApi.js';

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(this.runBatch(env, 200));
  },

  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/notifier/run' && request.method === 'POST') {
      const r = await this.runBatch(env, 200);
      return new Response(JSON.stringify({ ok: true, result: r }), { headers: { 'Content-Type': 'application/json' } });
    }
    return new Response(JSON.stringify({ ok: true, service: 'navpulse-notifier' }), { headers: { 'Content-Type': 'application/json' } });
  },

  async runBatch(env, limit = 200) {
    return runStaticMarketNotify(env, { limit, allowD1Fallback: true });
  },
};
