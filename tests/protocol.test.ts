import { describe, it, expect } from "vitest";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

/** Protocol negotiation over real stdio against the built server (dist/index.js). */

const entry = fileURLToPath(new URL("../dist/index.js", import.meta.url));

function initialize(protocolVersion: string): Promise<{ protocolVersion: string; capabilities: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [entry], { stdio: ["pipe", "pipe", "ignore"], env: { ...process.env, EZSTAT_API_KEY: "" } });
    let buf = "";
    const timer = setTimeout(() => { child.kill(); reject(new Error("timeout")); }, 8_000);
    child.stdout.on("data", (d) => {
      buf += d.toString();
      const line = buf.split("\n").find((l) => l.includes('"id":1'));
      if (line) {
        clearTimeout(timer);
        child.kill();
        resolve(JSON.parse(line).result);
      }
    });
    child.on("error", reject);
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion, capabilities: {}, clientInfo: { name: "t", version: "0" } } }) + "\n");
  });
}

describe("protocol negotiation (stdio, built server)", () => {
  it("answers 2025-11-25 when the client asks for 2025-11-25, with tools, resources and prompts", async () => {
    const r = await initialize("2025-11-25");
    expect(r.protocolVersion).toBe("2025-11-25");
    expect(Object.keys(r.capabilities)).toEqual(expect.arrayContaining(["tools", "resources", "prompts"]));
  });

  it("still accepts the older 2025-03-26 clients", async () => {
    const r = await initialize("2025-03-26");
    expect(r.protocolVersion).toBe("2025-03-26");
  });
});
