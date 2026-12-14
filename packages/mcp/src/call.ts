// Call the server's tools from a terminal, as an MCP host would: it starts src/server.ts over stdio
// with this environment and prints each answer.
//   node src/call.ts guard_agent
//   node src/call.ts guard_check '{"inToken":"SOL","outToken":"GTR","amount":"0.01"}'
//   node src/call.ts guard_policy guard_swap '{"inToken":"SOL","outToken":"USDC","amount":"0.01"}'
// A tool name may be followed by its arguments as JSON.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { join } from "node:path";

const calls: { name: string; args: Record<string, unknown> }[] = [];
for (const a of process.argv.slice(2)) {
  if (a.startsWith("{")) {
    if (!calls.length) throw new Error("arguments must follow a tool name");
    calls[calls.length - 1].args = JSON.parse(a);
  } else {
    calls.push({ name: a, args: {} });
  }
}
if (!calls.length) {
  console.error("usage: node src/call.ts <tool> ['{json args}'] [<tool> ...]   tools: guard_agent, guard_policy, guard_check, guard_swap");
  process.exit(2);
}

const client = new Client({ name: "molpha-guard-call", version: "0.1.0" });
await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(import.meta.dirname, "server.ts")], env: process.env as Record<string, string>, stderr: "inherit" }));
let failed = false;
for (const c of calls) {
  const t0 = Date.now();
  const r: any = await client.callTool({ name: c.name, arguments: c.args }, undefined, { timeout: 300_000 });
  failed ||= !!r.isError;
  console.log(`\n${c.name} ${JSON.stringify(c.args)}  (${((Date.now() - t0) / 1000).toFixed(1)} s${r.isError ? ", refused" : ""})`);
  console.log(r.content.map((x: any) => x.text).join("\n"));
}
await client.close();
process.exit(failed ? 1 : 0);
