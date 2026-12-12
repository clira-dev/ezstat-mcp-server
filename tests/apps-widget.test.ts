// @vitest-environment node
import { describe, it, expect } from "vitest";
import { JSDOM } from "jsdom";
import { chartWidgetHtml } from "../src/apps/ui.js";
import { sampleSeries } from "./fake-ezstat.js";

interface Posted {
  jsonrpc: string;
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
}

function boot(): { dom: JSDOM; posted: Posted[]; send: (m: unknown) => void; doc: Document } {
  const posted: Posted[] = [];
  const dom = new JSDOM(chartWidgetHtml(), {
    runScripts: "dangerously",
    pretendToBeVisual: true,
    beforeParse(window) {
      // The widget talks to window.parent; in jsdom the top window is its own parent.
      (window as unknown as { postMessage: (m: Posted) => void }).postMessage = (m) => {
        posted.push(m);
      };
    },
  });
  const send = (m: unknown): void => {
    const win = dom.window;
    win.dispatchEvent(new win.MessageEvent("message", { data: m, source: win as unknown as MessageEventSource }));
  };
  return { dom, posted, send, doc: dom.window.document };
}

const points = sampleSeries(48);
const data = {
  name: "api.latency_ms",
  type: "value",
  description: "Synthetic test series",
  summary: { count: 48, min: 60, max: 150, avg: 101.5, sum: 4872, truncated: false },
  point_count: 48,
  points,
  downsampled: false,
};

describe("chart widget (MCP Apps bridge)", () => {
  it("initializes the bridge and tells the host it is ready", async () => {
    const { posted, send } = boot();
    const init = posted.find((m) => m.method === "ui/initialize");
    expect(init?.params?.protocolVersion).toBeTruthy();
    expect(typeof init?.id).toBe("number");
    send({ jsonrpc: "2.0", id: init?.id, result: { protocolVersion: "2026-01-26", hostContext: { theme: "dark" } } });
    await new Promise((r) => setTimeout(r, 10));
    expect(posted.some((m) => m.method === "ui/notifications/initialized")).toBe(true);
  });

  it("applies the host theme", async () => {
    const { posted, send, doc } = boot();
    const init = posted.find((m) => m.method === "ui/initialize");
    send({ jsonrpc: "2.0", id: init?.id, result: { hostContext: { theme: "dark" } } });
    await new Promise((r) => setTimeout(r, 10));
    expect(doc.documentElement.getAttribute("data-theme")).toBe("dark");
  });

  it("renders the chart, summary tiles and an accessible label from the tool result", () => {
    const { send, doc } = boot();
    send({ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: { content: [], structuredContent: data } });
    expect(doc.querySelector("h1")?.textContent).toBe("api.latency_ms");
    expect(doc.querySelector(".badge")?.textContent).toBe("value");
    expect(doc.querySelectorAll(".stat")).toHaveLength(5);
    const svg = doc.querySelector("svg.chart");
    expect(svg?.getAttribute("role")).toBe("img");
    expect(svg?.getAttribute("aria-label")).toContain("48 points");
    expect(doc.querySelector("path.line")?.getAttribute("d")).toMatch(/^M[\d.]+ [\d.]+ L/);
    expect(doc.querySelectorAll(".table tbody tr")).toHaveLength(12);
  });

  it("shows an empty state for a range without points and a waiting state before data", () => {
    const { send, doc } = boot();
    expect(doc.querySelector(".empty")?.textContent).toContain("Waiting");
    send({ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: { structuredContent: { ...data, points: [], point_count: 0 } } });
    expect(doc.querySelector(".empty")?.textContent).toContain("No data points");
  });

  it("escapes hostile stat names (rendered as text, never as markup)", () => {
    const { send, doc } = boot();
    send({ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: { structuredContent: { ...data, name: "<img src=x onerror=alert(1)>", description: "<script>alert(1)<\/script>" } } });
    expect(doc.querySelector("h1")?.textContent).toBe("<img src=x onerror=alert(1)>");
    expect(doc.querySelector("h1 img")).toBeNull();
    expect(doc.querySelector(".desc script")).toBeNull();
  });

  it("ignores messages that do not come from the host window", () => {
    const { dom, doc } = boot();
    const win = dom.window;
    const other = new JSDOM("").window;
    win.dispatchEvent(new win.MessageEvent("message", { data: { jsonrpc: "2.0", method: "ui/notifications/tool-result", params: { structuredContent: data } }, source: other as unknown as MessageEventSource }));
    expect(doc.querySelector("h1")).toBeNull();
  });

  it("answers teardown and ping requests", () => {
    const { posted, send } = boot();
    send({ jsonrpc: "2.0", id: 91, method: "ui/resource-teardown", params: {} });
    send({ jsonrpc: "2.0", id: 92, method: "ping" });
    expect(posted.filter((m) => m.id === 91 || m.id === 92)).toHaveLength(2);
  });

  it("falls back to window.openai.toolOutput when the host only offers the ChatGPT bridge", () => {
    const posted: Posted[] = [];
    const dom = new JSDOM(chartWidgetHtml(), {
      runScripts: "dangerously",
      pretendToBeVisual: true,
      beforeParse(window) {
        (window as unknown as { postMessage: (m: Posted) => void }).postMessage = (m) => posted.push(m);
        (window as unknown as { openai: unknown }).openai = { toolOutput: data };
      },
    });
    expect(dom.window.document.querySelector("h1")?.textContent).toBe("api.latency_ms");
  });
});
