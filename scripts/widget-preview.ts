/**
 * Renders the chart widget inside a tiny fake MCP Apps host (initialize handshake + tool-result
 * notification) so it can be opened in a browser or screenshotted headlessly.
 *
 *   npx tsx scripts/widget-preview.ts out-dir      -> out-dir/preview-light.html, preview-dark.html
 *
 * Data is a synthetic series; no customer data.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { chartWidgetHtml } from "../src/apps/ui.js";

/** JSON that is safe inside an inline script element (no literal less-than sign). */
function safeJson(v: unknown): string {
  return JSON.stringify(v).split("<").join("\\u003c");
}

const outDir = process.argv[2] ?? ".";
mkdirSync(outDir, { recursive: true });

const now = Math.floor(Date.now() / 1000);
const points = Array.from({ length: 96 }, (_, i) => ({
  t: now - (95 - i) * 900,
  v: Math.round((120 + 45 * Math.sin(i / 9) + 12 * Math.sin(i / 2.3)) * 100) / 100,
}));
const vs = points.map((p) => p.v);
const data = {
  name: "api.latency_ms",
  type: "value",
  description: "API latency (synthetic preview data)",
  summary: { count: 96, min: Math.min(...vs), max: Math.max(...vs), avg: vs.reduce((a, b) => a + b, 0) / vs.length, sum: vs.reduce((a, b) => a + b, 0), truncated: false },
  point_count: 96,
  points,
  downsampled: false,
};

for (const theme of ["light", "dark"] as const) {
  const bg = theme === "dark" ? "#212121" : "#ffffff";
  const page =
    "<!doctype html><html><head><meta charset=\"utf-8\"><title>EzStat widget preview (" + theme + ")</title>" +
    "<style>body{margin:0;padding:24px;background:" + bg + ";font-family:system-ui}iframe{width:680px;height:470px;border:1px solid #8884;border-radius:12px;background:" + bg + "}</style></head><body>" +
    "<iframe id=\"w\" title=\"EzStat chart\"></iframe><script>" +
    "var f=document.getElementById('w');f.srcdoc=" + safeJson(chartWidgetHtml()) + ";" +
    "window.addEventListener('message',function(e){var m=e.data;if(!m||m.jsonrpc!=='2.0')return;" +
    "if(m.method==='ui/initialize'){f.contentWindow.postMessage({jsonrpc:'2.0',id:m.id,result:{protocolVersion:'2026-01-26',hostContext:{theme:'" + theme + "'}}},'*');}" +
    "if(m.method==='ui/notifications/initialized'){f.contentWindow.postMessage({jsonrpc:'2.0',method:'ui/notifications/tool-result',params:{content:[],structuredContent:" + safeJson(data) + "}},'*');}" +
    "});<\/script></body></html>";
  writeFileSync(outDir + "/preview-" + theme + ".html", page);
}
process.stderr.write("wrote previews to " + outDir + "\n");
