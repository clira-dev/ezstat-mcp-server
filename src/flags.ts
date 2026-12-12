/**
 * A13 (agent-first): RFC 9457 problem details and the real HTTP 401 for keyless tool calls are
 * OFF unless EZSTAT_MCP_PROBLEM_DETAILS=on. Off = the 0.8.1 behaviour exactly (in-band keyless
 * error, Accept: application/json, local error codes, no Fix text).
 */
export function problemDetailsOn(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.EZSTAT_MCP_PROBLEM_DETAILS ?? "").trim().toLowerCase() === "on";
}
