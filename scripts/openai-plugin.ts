/**
 * Validates the OpenAI plugin package in openai-plugin/ against the public submission limits and can
 * build the upload ZIP.
 *
 *   npx tsx scripts/openai-plugin.ts                 # validate, exit 1 on problems
 *   npx tsx scripts/openai-plugin.ts --zip out.zip   # validate, then zip (plugin.json at the ZIP root)
 *
 * Checks only what the published docs state (field limits, required files, 5 positive + 3 negative
 * review cases, remote OAuth MCP entry, no secrets or reviewer credentials in the package). It cannot
 * know whether the hosted endpoints work; that needs the live server.
 */
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

type Json = Record<string, unknown>;

export const PLUGIN_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "openai-plugin");

const MAX_ICON_BYTES = 5 * 1024 * 1024;
const FORBIDDEN_KEYS = ["test_credentials", "reviewer_instructions"];
const SECRET_RE = /(sk-[A-Za-z0-9]{20,}|ezkey_[A-Za-z0-9_]{16,}|ezo_[A-Za-z0-9_-]{16,}|-----BEGIN [A-Z ]*PRIVATE KEY|client_secret)/;

function readJson(file: string): Json {
  return JSON.parse(fs.readFileSync(file, "utf8")) as Json;
}
function obj(v: unknown): Json {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {};
}
function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}
function walk(dir: string, base = dir): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? walk(p, base) : [path.relative(base, p)];
  });
}
function pngSize(file: string): { w: number; h: number } | null {
  const b = fs.readFileSync(file);
  if (b.length < 24 || b.readUInt32BE(0) !== 0x89504e47) return null;
  return { w: b.readUInt32BE(16), h: b.readUInt32BE(20) };
}
function httpsUrl(label: string, v: unknown, problems: string[], max = 1024): void {
  const s = str(v);
  if (!s) return void problems.push(label + " is required");
  try {
    const u = new URL(s);
    if (u.protocol !== "https:") problems.push(label + " must be https");
    if (u.username || u.password) problems.push(label + " must not embed credentials");
  } catch {
    problems.push(label + " is not a valid URL");
  }
  if (s.length > max) problems.push(label + " is longer than " + max);
}

export interface ValidateOptions {
  dir?: string;
  /** Tool names the server really exposes; review cases may only name these. */
  knownTools?: string[];
}

export function validatePlugin(opts: ValidateOptions = {}): string[] {
  const dir = opts.dir ?? PLUGIN_DIR;
  const p: string[] = [];
  const need = (rel: string): boolean => {
    const ok = fs.existsSync(path.join(dir, rel));
    if (!ok) p.push("missing file " + rel);
    return ok;
  };
  if (!need("plugin.json") || !need("mcp.json")) return p;
  const plugin = readJson(path.join(dir, "plugin.json"));
  const mcp = readJson(path.join(dir, "mcp.json"));

  // identity
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(str(plugin.name)) || str(plugin.name).length > 64) p.push("name must be lowercase-hyphen, at most 64");
  if (!/^\d+\.\d+\.\d+(-[\w.]+)?$/.test(str(plugin.version))) p.push("version must be semver");
  if (!str(plugin.description) || str(plugin.description).length > 4000) p.push("description required, at most 4000");
  if (Array.isArray(plugin.keywords) && plugin.keywords.length > 25) p.push("at most 25 keywords");
  const author = obj(plugin.author);
  if (!str(author.name) || str(author.name).length > 120) p.push("author.name required, at most 120");
  if (plugin.hooks || obj(obj(plugin.extensions)["com.openai"]).hooks || obj(obj(plugin.extensions)["com.openai"]).apps) {
    p.push("hooks and apps references cannot be submitted");
  }

  // listing
  const ext = obj(obj(plugin.extensions)["com.openai"]);
  const ui = obj(ext.interface);
  const lim = (k: string, max: number): void => {
    const s = str(ui[k]);
    if (!s) p.push("interface." + k + " is required");
    else if (s.length > max) p.push("interface." + k + " is " + s.length + " chars, limit " + max);
  };
  lim("displayName", 30);
  lim("shortDescription", 30);
  lim("longDescription", 4000);
  lim("developerName", 80);
  lim("category", 100);
  for (const k of ["websiteURL", "supportURL", "privacyPolicyURL", "termsOfServiceURL"]) httpsUrl("interface." + k, ui[k], p);
  const prompts = Array.isArray(ui.defaultPrompt) ? (ui.defaultPrompt as unknown[]).map(str) : [str(ui.defaultPrompt)].filter(Boolean);
  if (prompts.length > 3) p.push("at most 3 default prompts");
  if (new Set(prompts).size !== prompts.length) p.push("default prompts must be unique");
  for (const s of prompts) if (s.length > 128) p.push("default prompt over 128 chars: " + s.slice(0, 30));
  if (prompts.some((s) => s.includes("@"))) p.push("default prompts must omit @mentions");
  if (ui.brandColor !== undefined && !/^#[0-9A-Fa-f]{6}$/.test(str(ui.brandColor))) p.push("brandColor must be #RRGGBB");
  if (!Array.isArray(ui.capabilities) || ui.capabilities.length > 20) p.push("capabilities must be an array of at most 20");

  // icons
  for (const k of ["logo", "composerIcon", "logoDark", "composerIconDark"]) {
    if (ui[k] === undefined) {
      if (k === "logo" || k === "composerIcon") p.push("interface." + k + " is required");
      continue;
    }
    const rel = str(ui[k]);
    if (!rel.startsWith("./")) p.push(k + " must start with ./");
    const file = path.join(dir, rel);
    if (!fs.existsSync(file)) {
      p.push(k + " points at a missing file " + rel);
      continue;
    }
    if (fs.statSync(file).size > MAX_ICON_BYTES) p.push(k + " is over 5 MiB");
    const size = rel.toLowerCase().endsWith(".png") ? pngSize(file) : null;
    if (size) {
      if (size.w !== size.h) p.push(k + " must be square");
      if (size.w < 48) p.push(k + " must be at least 48x48");
      if (size.w > 4096) p.push(k + " is over 4096 px");
    }
  }

  // onboarding skill
  if (ext.onboardingSkill !== undefined) {
    const rel = str(ext.onboardingSkill);
    const f = path.join(dir, rel);
    if (!rel.startsWith("./") || !fs.existsSync(f)) p.push("onboardingSkill must point at an included SKILL.md");
    else {
      const head = fs.readFileSync(f, "utf8").split("---")[1] ?? "";
      if (!/^name:\s*\S/m.test(head) || !/^description:\s*\S/m.test(head)) p.push("onboarding SKILL.md needs name and description front matter");
    }
  }

  // MCP entry
  const servers = obj(mcp.mcpServers);
  const names = Object.keys(servers);
  if (names.length !== 1) p.push("exactly one MCP server is required, found " + names.length);
  for (const n of names) {
    const s = obj(servers[n]);
    httpsUrl("mcp server " + n + " url", s.url, p, 2048);
    if (s.headers && Object.keys(obj(s.headers)).length) p.push("public submissions do not support server headers");
    if (s.command || s.env || s.args) p.push("public submissions need a remote server, not a local process");
    const auth = obj(obj(obj(s.extensions)["com.openai"]).auth);
    if (!["oauth", "mixed"].includes(str(auth.type))) p.push("auth.type must be oauth or mixed for a protected server");
    for (const k of ["authorizationUrl", "tokenUrl"]) httpsUrl("auth." + k, auth[k], p, 2048);
    const mode = str(obj(auth.client).mode);
    if (!["dcr", "cimd", "provided"].includes(mode)) p.push("auth.client.mode must be dcr, cimd or provided");
    if (mode === "dcr") httpsUrl("auth.registrationUrl", auth.registrationUrl, p, 2048);
    if (mode === "provided" && !str(obj(auth.client).clientId)) p.push("auth.client.clientId is required for mode provided");
  }

  // review
  const review = obj(ext.review);
  const cases = obj(review.test_cases);
  const pos = Array.isArray(cases.positive) ? (cases.positive as Json[]) : [];
  const neg = Array.isArray(cases.negative) ? (cases.negative as Json[]) : [];
  if (pos.length !== 5) p.push("exactly 5 positive review cases required, found " + pos.length);
  if (neg.length !== 3) p.push("exactly 3 negative review cases required, found " + neg.length);
  for (const c of [...pos, ...neg]) if (!str(c.description) || !str(c.prompt)) p.push("review case needs description and prompt");
  for (const c of pos) {
    if (!str(c.tools_triggered) || !str(c.expected_behavior)) p.push("positive case needs tools_triggered and expected_behavior: " + str(c.description));
    if (opts.knownTools) {
      for (const t of str(c.tools_triggered).split(",").map((x) => x.trim()).filter(Boolean)) {
        if (!opts.knownTools.includes(t)) p.push("review case names unknown tool " + t);
      }
    }
  }

  // hygiene
  for (const rel of walk(dir)) {
    const f = path.join(dir, rel);
    if (/\.(json|md)$/.test(rel)) {
      const txt = fs.readFileSync(f, "utf8");
      if (SECRET_RE.test(txt)) p.push("possible secret in " + rel);
      for (const k of FORBIDDEN_KEYS) if (txt.includes('"' + k + '"')) p.push(rel + " must not contain " + k);
    }
  }
  return p;
}

export function buildZip(out: string, dir = PLUGIN_DIR): void {
  const abs = path.resolve(out);
  if (fs.existsSync(abs)) fs.rmSync(abs);
  execFileSync("zip", ["-X", "-r", "-q", abs, "."], { cwd: dir });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const problems = validatePlugin();
  if (problems.length) {
    console.error("openai-plugin: " + problems.length + " problem(s)");
    for (const x of problems) console.error(" - " + x);
    process.exit(1);
  }
  console.log("openai-plugin: package is valid");
  const i = process.argv.indexOf("--zip");
  const outArg = i > 0 ? process.argv[i + 1] : undefined;
  if (outArg) {
    buildZip(outArg);
    console.log("wrote " + outArg);
  }
}
