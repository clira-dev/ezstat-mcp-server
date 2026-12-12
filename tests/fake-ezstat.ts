/**
 * Fake EzStat API for the apps tests: answers the endpoints the MCP server calls with a
 * deterministic synthetic series (no customer data, no network). It records which credential
 * each request carried so tests can assert that the per-request token reaches the API.
 */

import { EzStatClient, type EzStatClientDeps } from "../src/ezstat-client.js";

export interface SeenRequest {
  method: string;
  path: string;
  credential: string | null;
}

type FetchFn = NonNullable<EzStatClientDeps["fetch"]>;

export function sampleSeries(points = 48, endUnix = 1_800_000_000): Array<{ t: number; v: number }> {
  const out: Array<{ t: number; v: number }> = [];
  for (let i = 0; i < points; i++) {
    out.push({ t: endUnix - (points - 1 - i) * 3600, v: Math.round((100 + 40 * Math.sin(i / 5) + (i % 7)) * 100) / 100 });
  }
  return out;
}

export function makeFakeEzStat(validCredentials: ReadonlySet<string>): { fetch: FetchFn; seen: SeenRequest[] } {
  const seen: SeenRequest[] = [];
  const alerts: Array<Record<string, unknown>> = [];
  const respond = (status: number, body: unknown) => ({
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? "OK" : "ERR",
    async text() {
      return JSON.stringify(body);
    },
    async json() {
      return body;
    },
  });
  const fetchFn: FetchFn = async (url, init) => {
    const u = new URL(String(url));
    const method = (init?.method ?? "GET").toUpperCase();
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const auth = headers.Authorization ?? headers.authorization ?? null;
    let credential = auth ? auth.replace(/^Bearer\s+/i, "") : null;
    let body: Record<string, unknown> = {};
    if (typeof init?.body === "string" && init.body) {
      try {
        body = JSON.parse(init.body) as Record<string, unknown>;
      } catch {
        body = {};
      }
    }
    if (!credential && typeof body.ezkey === "string") credential = body.ezkey;
    seen.push({ method, path: u.pathname, credential });
    if (!credential || !validCredentials.has(credential)) return respond(401, { error: "invalid credential" });

    if (method === "POST" && u.pathname === "/api/ez") return respond(200, { status: 200, msg: "ok" });
    if (method === "POST" && u.pathname === "/api/v1/query") {
      return respond(200, {
        answer: "Peak was 143 at 14:00.",
        intent: "peak",
        source: "rollup",
        llm_used: false,
        remaining_queries: 99,
        data: [{ t: 1_800_000_000, v: 143 }],
      });
    }
    if (method === "GET" && u.pathname === "/api/v1/stats") {
      return respond(200, {
        stats: [
          { id: "s1", name: "page_views", type: "counter", description: "Page views", last_updated: "2026-12-12T01:00:00Z" },
          { id: "s2", name: "api.latency_ms", type: "value", description: null, last_updated: null },
        ],
      });
    }
    if (method === "GET" && u.pathname.startsWith("/api/v1/stats/")) {
      const name = decodeURIComponent(u.pathname.slice("/api/v1/stats/".length));
      if (name === "missing") return respond(200, { error: "Stat not found" });
      const series = sampleSeries(name === "big" ? 5000 : 48);
      const vs = series.map((p) => p.v);
      return respond(200, {
        name,
        type: name === "page_views" ? "counter" : "value",
        description: "Synthetic test series",
        data: series,
        summary: {
          count: series.length,
          min: Math.min(...vs),
          max: Math.max(...vs),
          avg: vs.reduce((a, b) => a + b, 0) / vs.length,
          sum: vs.reduce((a, b) => a + b, 0),
        },
      });
    }
    if (method === "GET" && u.pathname === "/api/v1/alerts") return respond(200, { alerts });
    if (method === "POST" && u.pathname === "/api/v1/alerts") {
      const alert = { id: "al_" + (alerts.length + 1), stat_name: body.stat_name, condition_type: body.condition_type, threshold: body.threshold, channel: "webhook", enabled: true, last_triggered_at: null };
      alerts.push(alert);
      return respond(200, { alert });
    }
    if (method === "DELETE" && u.pathname.startsWith("/api/v1/alerts/")) {
      const id = decodeURIComponent(u.pathname.slice("/api/v1/alerts/".length));
      const idx = alerts.findIndex((a) => a.id === id);
      if (idx >= 0) alerts.splice(idx, 1);
      return respond(200, { ok: true });
    }
    return respond(404, { error: "not found" });
  };
  return { fetch: fetchFn, seen };
}

export function clientFor(credential: string, fake: { fetch: FetchFn }): EzStatClient {
  return new EzStatClient(
    {
      apiKey: credential,
      baseUrl: "https://api.ezstat.test",
      timeoutMs: 5_000,
      ingestPath: "/api/ez",
      queryPath: "/api/v1/query",
      statsListPath: "/api/v1/stats",
    },
    { fetch: fake.fetch },
  );
}
