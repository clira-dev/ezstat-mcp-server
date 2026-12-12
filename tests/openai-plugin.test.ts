import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { buildServer } from "../src/server.js";
import { PLUGIN_DIR, validatePlugin, buildZip } from "../scripts/openai-plugin.js";
import { clientFor, makeFakeEzStat } from "./fake-ezstat.js";

async function serverToolNames(): Promise<string[]> {
  const server = buildServer({
    client: clientFor("tok", makeFakeEzStat(new Set(["tok"]))),
    apps: {
      scopes: { read: "ezstat.read", write: "ezstat.write" },
      ui: { domain: "https://mcp.ezstat.test" },
      getProfile: async () => ({ id: "a", nickname: "n" }),
    },
  });
  const client = new Client({ name: "pkg-test", version: "0.0.0" });
  const [c, s] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(c), server.connect(s)]);
  const names = (await client.listTools()).tools.map((t) => t.name);
  await client.close();
  return names;
}

describe("openai-plugin package", () => {
  it("passes the submission checks and only names tools the server has", async () => {
    expect(validatePlugin({ knownTools: await serverToolNames() })).toEqual([]);
  });

  it("flags a broken copy (long name, missing prompt cases, header auth)", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ezplug-"));
    fs.cpSync(PLUGIN_DIR, tmp, { recursive: true });
    const pj = JSON.parse(fs.readFileSync(path.join(tmp, "plugin.json"), "utf8"));
    pj.extensions["com.openai"].interface.displayName = "x".repeat(31);
    pj.extensions["com.openai"].review.test_cases.positive.pop();
    fs.writeFileSync(path.join(tmp, "plugin.json"), JSON.stringify(pj));
    const mj = JSON.parse(fs.readFileSync(path.join(tmp, "mcp.json"), "utf8"));
    mj.mcpServers.ezstat.headers = { Authorization: "Bearer x" };
    fs.writeFileSync(path.join(tmp, "mcp.json"), JSON.stringify(mj));
    const problems = validatePlugin({ dir: tmp }).join("\n");
    expect(problems).toMatch(/displayName/);
    expect(problems).toMatch(/exactly 5 positive/);
    expect(problems).toMatch(/headers/);
  });

  it("builds a ZIP with plugin.json at its root", () => {
    const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ezzip-")), "ezstat.zip");
    buildZip(out);
    const bytes = fs.readFileSync(out);
    expect(bytes.subarray(0, 2).toString()).toBe("PK");
    expect(bytes.includes(Buffer.from("plugin.json"))).toBe(true);
    expect(bytes.includes(Buffer.from("openai-plugin/"))).toBe(false);
  });
});
