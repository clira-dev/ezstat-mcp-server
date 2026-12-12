/**
 * Local run of the ChatGPT-app endpoint in apps mode, entirely offline:
 *   mock EzStat API (8791)  <-  MCP server in apps mode (8432)  <-  mock OAuth server (random port)
 *
 *   npx tsx scripts/local-apps-run.ts
 *
 * Writes the endpoint URL and a pre-issued MOCK access token (a test-double token, not a real
 * credential) to .local-run.json so MCP Inspector or the check script can connect.
 */
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { MockAuthServer } from "../tests/mock-oauth.js";
import { createHttpApp } from "../src/http.js";
import { loadAppsConfig } from "../src/apps/auth.js";

const MCP_PORT = Number(process.env.MCP_PORT ?? 8432);
const API_PORT = Number(process.env.API_PORT ?? 8791);
const resource = "http://127.0.0.1:" + MCP_PORT;

const api = spawn(process.execPath, ["scripts/mock-ezstat-api.mjs", String(API_PORT)], { stdio: "inherit" });
const as = new MockAuthServer({ resource });
await as.start();
process.env.EZSTAT_BASE_URL = "http://127.0.0.1:" + API_PORT;

const cfg = loadAppsConfig({
  EZSTAT_MCP_PUBLIC_URL: resource,
  EZSTAT_OAUTH_ISSUER: as.issuer,
  EZSTAT_OAUTH_INTROSPECTION_URL: as.issuer + "/oauth/introspect",
  EZSTAT_OAUTH_INTROSPECTION_CLIENT_ID: as.introspectionUser,
  EZSTAT_OAUTH_INTROSPECTION_CLIENT_SECRET: as.introspectionSecret,
  OPENAI_APPS_CHALLENGE_TOKEN: "local-challenge-token",
} as NodeJS.ProcessEnv);

const app = createHttpApp({ apps: cfg });
await new Promise<void>((r) => app.listen(MCP_PORT, "127.0.0.1", r));
const token = as.issue({ scope: "ezstat.read ezstat.write", sub: "acct_local_demo", username: "local-demo" });
writeFileSync(".local-run.json", JSON.stringify({ mcp: resource + "/", issuer: as.issuer, token }, null, 2));
process.stderr.write("[local-apps-run] MCP " + resource + "/  AS " + as.issuer + "  (details in .local-run.json)\n");

const stop = (): void => {
  api.kill();
  app.close();
  void as.stop().then(() => process.exit(0));
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
