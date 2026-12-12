#!/usr/bin/env node
/**
 * Mock EzStat API for local checks of the ChatGPT-app endpoint. Serves a deterministic synthetic
 * series (no customer data) on the paths the MCP server calls. Accepts any non-empty credential.
 *
 *   node scripts/mock-ezstat-api.mjs [port]      (default 8791)
 */
import http from "node:http";

const port = Number(process.argv[2] ?? process.env.PORT ?? 8791);
const alerts = [];
const now = Math.floor(Date.now() / 1000);

function series(points = 96) {
  const out = [];
  for (let i = 0; i < points; i++) {
    out.push({ t: now - (points - 1 - i) * 900, v: Math.round((120 + 45 * Math.sin(i / 9) + 12 * Math.sin(i / 2.3)) * 100) / 100 });
  }
  return out;
}

function send(res, status, body) {
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
}

async function body(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const text = Buffer.concat(chunks).toString("utf8");
  try { return text ? JSON.parse(text) : {}; } catch { return {}; }
}

http
  .createServer(async (req, res) => {
    const u = new URL(req.url ?? "/", "http://localhost");
    const auth = (req.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
    const b = req.method === "POST" || req.method === "DELETE" ? await body(req) : {};
    const credential = auth || b.ezkey;
    if (!credential) return send(res, 401, { error: "missing credential" });
    if (req.method === "POST" && u.pathname === "/api/ez") return send(res, 200, { status: 200, msg: "ok" });
    if (req.method === "POST" && u.pathname === "/api/v1/query") {
      return send(res, 200, { answer: "Highest value in the last day was 165.4.", intent: "peak", source: "mock", llm_used: false, remaining_queries: 100, data: [{ stat: "api.latency_ms", max: 165.4 }] });
    }
    if (req.method === "GET" && u.pathname === "/api/v1/stats") {
      return send(res, 200, { stats: [
        { id: "s1", name: "signups", type: "counter", description: "New signups (mock)", last_updated: new Date().toISOString() },
        { id: "s2", name: "api.latency_ms", type: "value", description: "API latency (mock)", last_updated: new Date().toISOString() },
      ] });
    }
    if (req.method === "GET" && u.pathname.startsWith("/api/v1/stats/")) {
      const name = decodeURIComponent(u.pathname.slice("/api/v1/stats/".length));
      const data = series();
      const vs = data.map((p) => p.v);
      return send(res, 200, { name, type: name === "signups" ? "counter" : "value", description: "Mock series", data, summary: { count: vs.length, min: Math.min(...vs), max: Math.max(...vs), avg: vs.reduce((a, c) => a + c, 0) / vs.length, sum: vs.reduce((a, c) => a + c, 0) } });
    }
    if (u.pathname === "/api/v1/alerts" && req.method === "GET") return send(res, 200, { alerts });
    if (u.pathname === "/api/v1/alerts" && req.method === "POST") {
      const alert = { id: "al_" + (alerts.length + 1), stat_name: b.stat_name, condition_type: b.condition_type, threshold: b.threshold, channel: "webhook", enabled: true, last_triggered_at: null };
      alerts.push(alert);
      return send(res, 200, { alert });
    }
    if (u.pathname.startsWith("/api/v1/alerts/") && req.method === "DELETE") {
      const id = decodeURIComponent(u.pathname.slice("/api/v1/alerts/".length));
      const i = alerts.findIndex((a) => a.id === id);
      if (i >= 0) alerts.splice(i, 1);
      return send(res, 200, { ok: true });
    }
    send(res, 404, { error: "not found" });
  })
  .listen(port, "127.0.0.1", () => process.stderr.write("[mock-ezstat-api] http://127.0.0.1:" + port + "\n"));
