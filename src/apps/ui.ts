/**
 * Chart UI for ChatGPT (MCP Apps standard: a ui:// HTML resource plus a render tool).
 *
 * Decoupled pattern from the Apps SDK guide: the data tools (read_stat, ask_ezstat, ...) return
 * only structured data with no template, and this single render tool carries _meta.ui.resourceUri,
 * so the iframe renders once with the data the model chose to show. The component is a
 * self-contained HTML document (no network access, no external assets), so its CSP allowlists
 * are empty by design.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { ZodRawShape } from "zod";

export const CHART_WIDGET_URI = "ui://widget/ezstat-chart-v1.html";
export const MCP_APP_MIME = "text/html;profile=mcp-app";

export interface ChartUiOptions {
  /** App origin for _meta.ui.domain (required when submitting an app with UI). */
  domain?: string;
}

export interface ChartUiWiring {
  options: ChartUiOptions;
  meta: (invoking: string, invoked: string, extra?: Record<string, unknown>) => Record<string, unknown>;
  run: (args: { name: string; from?: number; to?: number }) => Promise<CallToolResult>;
  readStatSchema: ZodRawShape;
  statOutputShape: ZodRawShape;
}

const WIDGET_CSS = `
:root { color-scheme: light dark; --bg: transparent; --fg: #1a1a1f; --muted: #646470; --line: #6366f1; --area: rgba(99,102,241,.16); --grid: rgba(120,120,140,.25); --card: rgba(120,120,140,.08); }
@media (prefers-color-scheme: dark) { :root { --fg: #ececf1; --muted: #a1a1ad; --line: #8b8df7; --area: rgba(139,141,247,.2); } }
:root[data-theme="light"] { --fg: #1a1a1f; --muted: #646470; --line: #6366f1; --area: rgba(99,102,241,.16); color-scheme: light; }
:root[data-theme="dark"] { --fg: #ececf1; --muted: #a1a1ad; --line: #8b8df7; --area: rgba(139,141,247,.2); color-scheme: dark; }
* { box-sizing: border-box; }
body { margin: 0; padding: 12px 14px; font: 14px/1.4 system-ui, -apple-system, "Segoe UI", sans-serif; color: var(--fg); background: var(--bg); }
.head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.title { margin: 0; font-size: 16px; font-weight: 600; overflow-wrap: anywhere; }
.badge { font-size: 11px; padding: 1px 8px; border-radius: 999px; background: var(--card); color: var(--muted); text-transform: uppercase; letter-spacing: .04em; }
.desc { margin: 4px 0 0; color: var(--muted); }
.stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(84px, 1fr)); gap: 8px; margin: 10px 0; }
.stat { background: var(--card); border-radius: 8px; padding: 6px 10px; }
.stat dt { font-size: 11px; color: var(--muted); }
.stat dd { margin: 0; font-size: 16px; font-weight: 600; font-variant-numeric: tabular-nums; }
.chartwrap { position: relative; }
.chart { width: 100%; height: auto; display: block; touch-action: none; }
.grid { stroke: var(--grid); stroke-width: 1; }
.axis { fill: var(--muted); font-size: 11px; }
.line { stroke: var(--line); stroke-width: 2; stroke-linejoin: round; }
.area { fill: var(--area); stroke: none; }
.dot { fill: var(--line); }
.tip { position: absolute; top: 0; padding: 3px 8px; border-radius: 6px; background: var(--fg); font-size: 12px; pointer-events: none; white-space: nowrap; mix-blend-mode: normal; }
:root[data-theme="dark"] .tip, :root .tip { color: Canvas; background: CanvasText; }
.table { margin-top: 8px; color: var(--muted); }
.table table { width: 100%; border-collapse: collapse; margin-top: 6px; font-variant-numeric: tabular-nums; }
.table th, .table td { text-align: left; padding: 2px 6px; border-bottom: 1px solid var(--grid); }
.note, .empty { color: var(--muted); margin: 8px 0 0; }
.empty { padding: 24px 0; text-align: center; }
@media (prefers-reduced-motion: no-preference) { .line { transition: stroke-width .15s; } }
`;

const WIDGET_JS = `(function () {
  "use strict";
  var PROTOCOL = "2026-01-26";
  var nextId = 1;
  var pending = {};
  var root = document.getElementById("root");
  var lastData = null;

  function post(message) { window.parent.postMessage(message, "*"); }
  function request(method, params) {
    return new Promise(function (resolve, reject) {
      var id = nextId++;
      pending[id] = { resolve: resolve, reject: reject };
      post({ jsonrpc: "2.0", id: id, method: method, params: params });
    });
  }
  function notify(method, params) { post({ jsonrpc: "2.0", method: method, params: params || {} }); }

  function el(tag, cls, text) {
    var node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }
  function svg(tag, attrs) {
    var node = document.createElementNS("http://www.w3.org/2000/svg", tag);
    for (var k in attrs) { if (Object.prototype.hasOwnProperty.call(attrs, k)) node.setAttribute(k, String(attrs[k])); }
    return node;
  }
  function fmtNum(n) {
    if (n === null || n === undefined || !isFinite(n)) return "n/a";
    var a = Math.abs(n);
    if (a >= 1e9) return (n / 1e9).toFixed(2).replace(/\\.?0+$/, "") + "B";
    if (a >= 1e6) return (n / 1e6).toFixed(2).replace(/\\.?0+$/, "") + "M";
    if (a >= 1e4) return (n / 1e3).toFixed(1).replace(/\\.?0+$/, "") + "k";
    if (a >= 100) return String(Math.round(n));
    return String(Math.round(n * 100) / 100);
  }
  function fmtAxis(v, range) {
    if (Math.abs(v) >= 1e4) return fmtNum(v);
    var dec = range < 1 ? 3 : range < 10 ? 2 : range < 100 ? 1 : 0;
    return v.toFixed(dec).replace(/\\.0+$/, "");
  }
  function fmtTime(t, spanSeconds) {
    var d = new Date(t * 1000);
    try {
      if (spanSeconds <= 2 * 86400) return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
      return d.toLocaleDateString([], { month: "short", day: "numeric" });
    } catch (e) { return d.toISOString(); }
  }

  function applyTheme(ctx) {
    var theme = ctx && ctx.theme;
    if (theme === "dark" || theme === "light") document.documentElement.setAttribute("data-theme", theme);
  }

  function renderEmpty(message) {
    root.textContent = "";
    var box = el("div", "empty", message);
    box.setAttribute("role", "status");
    root.appendChild(box);
    reportSize();
  }

  function render(data) {
    lastData = data;
    if (!data || typeof data !== "object" || !Array.isArray(data.points)) {
      renderEmpty("Waiting for chart data\\u2026");
      return;
    }
    var pts = data.points.filter(function (p) { return p && isFinite(p.t) && isFinite(p.v); });
    root.textContent = "";

    var head = el("div", "head");
    head.appendChild(el("h1", "title", data.name || "Stat"));
    if (data.type) head.appendChild(el("span", "badge", data.type));
    root.appendChild(head);
    if (data.description) root.appendChild(el("p", "desc", data.description));

    if (pts.length === 0) {
      root.appendChild(el("div", "empty", "No data points in this time range."));
      reportSize();
      return;
    }

    var s = data.summary || {};
    var last = pts[pts.length - 1].v;
    var stats = el("dl", "stats");
    [["Latest", last], ["Min", s.min], ["Max", s.max], ["Avg", s.avg], ["Points", data.point_count]].forEach(function (pair) {
      var cell = el("div", "stat");
      cell.appendChild(el("dt", null, pair[0]));
      cell.appendChild(el("dd", null, pair[0] === "Points" ? pair[1] : fmtNum(pair[1])));
      stats.appendChild(cell);
    });
    root.appendChild(stats);

    var W = 640, H = 240, L = 48, R = 12, T = 12, B = 28;
    var t0 = pts[0].t, t1 = pts[pts.length - 1].t, span = Math.max(1, t1 - t0);
    var lo = Infinity, hi = -Infinity;
    pts.forEach(function (p) { if (p.v < lo) lo = p.v; if (p.v > hi) hi = p.v; });
    if (data.type === "counter" && lo > 0) lo = 0;
    if (hi === lo) { hi = lo + 1; }
    var pad = (hi - lo) * 0.06; hi += pad; if (!(data.type === "counter" && lo === 0)) lo -= pad;
    function x(t) { return L + ((t - t0) / span) * (W - L - R); }
    function y(v) { return T + (1 - (v - lo) / (hi - lo)) * (H - T - B); }

    var chart = svg("svg", { viewBox: "0 0 " + W + " " + H, role: "img", "class": "chart", preserveAspectRatio: "xMidYMid meet" });
    chart.setAttribute("aria-label", (data.name || "Stat") + ": " + pts.length + " points from " + fmtTime(t0, span) + " to " + fmtTime(t1, span) + ", min " + fmtNum(s.min) + ", max " + fmtNum(s.max) + ", latest " + fmtNum(last));
    for (var i = 0; i <= 4; i++) {
      var gv = lo + ((hi - lo) * i) / 4, gy = y(gv);
      chart.appendChild(svg("line", { x1: L, x2: W - R, y1: gy, y2: gy, "class": "grid" }));
      var lab = svg("text", { x: L - 6, y: gy + 4, "text-anchor": "end", "class": "axis" });
      lab.textContent = fmtAxis(gv, hi - lo);
      chart.appendChild(lab);
    }
    [0, 0.5, 1].forEach(function (f, idx) {
      var tt = t0 + span * f;
      var lab = svg("text", { x: x(tt), y: H - 8, "text-anchor": idx === 0 ? "start" : idx === 2 ? "end" : "middle", "class": "axis" });
      lab.textContent = fmtTime(tt, span);
      chart.appendChild(lab);
    });
    var line = pts.map(function (p, idx) { return (idx === 0 ? "M" : "L") + x(p.t).toFixed(1) + " " + y(p.v).toFixed(1); }).join(" ");
    var area = line + " L" + x(t1).toFixed(1) + " " + (H - B).toFixed(1) + " L" + x(t0).toFixed(1) + " " + (H - B).toFixed(1) + " Z";
    chart.appendChild(svg("path", { d: area, "class": "area" }));
    chart.appendChild(svg("path", { d: line, "class": "line", fill: "none" }));
    var dot = svg("circle", { r: 4, "class": "dot", cx: x(t1), cy: y(last) });
    chart.appendChild(dot);
    var tip = el("div", "tip"); tip.setAttribute("aria-hidden", "true"); tip.hidden = true;
    var wrap = el("div", "chartwrap");
    wrap.appendChild(chart); wrap.appendChild(tip);
    root.appendChild(wrap);

    chart.addEventListener("pointermove", function (ev) {
      var rect = chart.getBoundingClientRect();
      var px = ((ev.clientX - rect.left) / rect.width) * W;
      var best = pts[0], bd = Infinity;
      pts.forEach(function (p) { var dd = Math.abs(x(p.t) - px); if (dd < bd) { bd = dd; best = p; } });
      dot.setAttribute("cx", x(best.t)); dot.setAttribute("cy", y(best.v));
      tip.hidden = false;
      tip.textContent = fmtNum(best.v) + " \\u00b7 " + new Date(best.t * 1000).toLocaleString();
      tip.style.left = Math.min(Math.max(0, (x(best.t) / W) * rect.width - 50), Math.max(0, rect.width - 160)) + "px";
    });
    chart.addEventListener("pointerleave", function () { tip.hidden = true; dot.setAttribute("cx", x(t1)); dot.setAttribute("cy", y(last)); });

    var details = el("details", "table");
    details.appendChild(el("summary", null, "Data table (last " + Math.min(12, pts.length) + " points)"));
    var table = el("table");
    var thead = el("thead"); var hr = el("tr"); hr.appendChild(el("th", null, "Time")); hr.appendChild(el("th", null, "Value")); thead.appendChild(hr); table.appendChild(thead);
    var tbody = el("tbody");
    pts.slice(-12).reverse().forEach(function (p) {
      var tr = el("tr"); tr.appendChild(el("td", null, new Date(p.t * 1000).toLocaleString())); tr.appendChild(el("td", null, fmtNum(p.v))); tbody.appendChild(tr);
    });
    table.appendChild(tbody); details.appendChild(table); root.appendChild(details);
    if (data.downsampled) root.appendChild(el("p", "note", "Showing an evenly sampled view of " + data.point_count + " points."));
    reportSize();
  }

  var sizeTimer = null;
  function reportSize() {
    if (sizeTimer) return;
    sizeTimer = setTimeout(function () {
      sizeTimer = null;
      var h = Math.ceil(document.documentElement.getBoundingClientRect().height);
      notify("ui/notifications/size-changed", { width: Math.ceil(document.documentElement.getBoundingClientRect().width), height: h });
    }, 30);
  }

  window.addEventListener("message", function (ev) {
    if (ev.source !== window.parent) return;
    var m = ev.data;
    if (!m || m.jsonrpc !== "2.0") return;
    if (typeof m.method === "string") {
      if (m.method === "ui/notifications/tool-result") {
        var p = m.params || {};
        render(p.structuredContent || null);
      } else if (m.method === "ui/notifications/host-context-changed") {
        applyTheme(m.params);
      } else if ((m.method === "ui/resource-teardown" || m.method === "ping") && m.id !== undefined) {
        post({ jsonrpc: "2.0", id: m.id, result: {} });
      }
      return;
    }
    if (m.id !== undefined && pending[m.id]) {
      var slot = pending[m.id]; delete pending[m.id];
      if (m.error) slot.reject(m.error); else slot.resolve(m.result);
    }
  });
  window.addEventListener("openai:set_globals", function () {
    if (window.openai && window.openai.toolOutput) render(window.openai.toolOutput);
  });
  if (typeof ResizeObserver !== "undefined") { new ResizeObserver(reportSize).observe(document.documentElement); }

  renderEmpty("Waiting for chart data\\u2026");
  request("ui/initialize", { protocolVersion: PROTOCOL, appInfo: { name: "ezstat-chart", version: "1.0.0" }, appCapabilities: {} })
    .then(function (res) {
      applyTheme(res && res.hostContext);
      notify("ui/notifications/initialized", {});
    })
    .catch(function () { /* host without the MCP Apps bridge: fall back to window.openai below */ });
  if (window.openai && window.openai.toolOutput) render(window.openai.toolOutput);
})();
`;

/** The complete, self-contained widget document. */
export function chartWidgetHtml(): string {
  const script = WIDGET_JS.replace(/<\/script/gi, "<\\/script");
  return (
    "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\">" +
    "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">" +
    "<title>EzStat chart</title><style>" + WIDGET_CSS + "</style></head>" +
    "<body><div id=\"root\"></div><script>" + script + "<\/script></body></html>"
  );
}

export function registerChartUi(server: McpServer, w: ChartUiWiring): void {
  const domain = w.options.domain;
  server.registerResource(
    "ezstat-chart",
    CHART_WIDGET_URI,
    {
      title: "EzStat metric chart",
      description: "Interactive line chart of one EzStat stat.",
      mimeType: MCP_APP_MIME,
    },
    async () => ({
      contents: [
        {
          uri: CHART_WIDGET_URI,
          mimeType: MCP_APP_MIME,
          text: chartWidgetHtml(),
          _meta: {
            ui: {
              prefersBorder: true,
              csp: { connectDomains: [], resourceDomains: [] },
              ...(domain ? { domain } : {}),
            },
            "openai/widgetDescription":
              "A line chart of one EzStat metric with min, max, average and latest values. The data is also in the tool result text.",
            "openai/ui": { availableDisplayModes: ["inline"] },
            "openai/widgetPrefersBorder": true,
            "openai/widgetCSP": { connect_domains: [], resource_domains: [] },
            ...(domain ? { "openai/widgetDomain": domain } : {}),
          },
        },
      ],
    }),
  );

  server.registerTool(
    "show_stat_chart",
    {
      title: "Show a stat as a chart",
      description:
        "Display one stat as an interactive chart card (min, max, average, latest, hover values). Use this only when the user wants to SEE a metric over time; use read_stat or ask_ezstat when numbers or an answer in text are enough. Read-only: reads the same data as read_stat.",
      // TS2589 with SDK >= 1.24 and zod 3 (same workaround as src/server.ts); the SDK validates at runtime.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      inputSchema: w.readStatSchema as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      outputSchema: w.statOutputShape as any,
      annotations: { title: "Show a stat as a chart", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: w.meta("Drawing chart…", "Chart ready", {
        ui: { resourceUri: CHART_WIDGET_URI },
        "openai/outputTemplate": CHART_WIDGET_URI,
      }),
    },
    (async (args: { name: string; from?: number; to?: number }) => w.run(args)) as never,
  );
}
