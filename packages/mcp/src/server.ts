#!/usr/bin/env node
// Molpha Guard MCP server (stdio): tools for an AI agent that trades from a Guard vault. It reads the
// owner's policy, asks Molpha's oracle nodes for a signed verdict on a trade, and runs a guarded swap
// with the agent's own key on a local fork of Solana mainnet. See packages/mcp/README.md.
//
// Env: GUARD_POLICY (the policy address; tools also take it as an argument), AGENT_KEYPAIR (default
// ~/.config/molpha-guard/agent.json, made on first use), GUARD_API, SOLANA_RPC_URL (devnet), FORK_RPC,
// JUPITER_API, JUPITER_DEXES, SURFPOOL, OWNER_PAGE.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import {
  AGENT_KEYPAIR,
  OWNER_PAGE,
  ToolError,
  agentKey,
  describeCheck,
  label,
  loadPolicy,
  meaning,
  planTrade,
  policyAddress,
  runCheck,
  sponsorship,
  stopFork,
  swapOnFork,
  vaultBalances,
} from "./guard.ts";

const INSTRUCTIONS = `Molpha Guard: you trade from a vault an owner funded, under rules they set on chain (a Guard policy on Solana devnet). Every swap needs a verdict that Molpha's oracle nodes sign after reading CoinGecko: is the price fair, is the token liquid, is the trade small enough. The Guard program refuses a swap without a fresh PASS for that exact trade.

- guard_agent: your public key. The owner must set it as the policy's agent (on the owner page) before you can swap.
- guard_policy: the owner's rules, the vault's balances and the checks left today.
- guard_check: ask for a verdict on a trade without swapping. Costs one check (sponsored by Molpha while the daily budget lasts).
- guard_swap: check, then swap with your key in one transaction. Mainnet has no Molpha deployment yet, so the swap runs on a local fork of Solana mainnet (real pools, Jupiter routes) seeded with the owner's devnet vault.

Tokens: SOL, USDC, wNEAR, GTR (long-tail tokens CoinGecko lists only on-chain: checked against a pinned pool), or a devnet mint address. A BLOCK verdict is final for that trade: change the trade (smaller, a fairer minimum) rather than retrying it.`;

const server = new McpServer({ name: "molpha-guard", version: "0.1.0" }, { instructions: INSTRUCTIONS });

const tradeShape = {
  inToken: z.string().describe("Token to sell: SOL, USDC, wNEAR, GTR or a devnet mint address"),
  outToken: z.string().describe("Token to buy, same forms as inToken"),
  amount: z.string().describe("How much to sell, in whole tokens (for example 0.5)"),
  slippageBps: z.number().int().min(1).max(1000).optional().describe("Slippage for Jupiter's route; the minimum out it gives is what the check judges (default 50)"),
  policy: z.string().optional().describe("Policy address (default GUARD_POLICY)"),
};

server.registerTool(
  "guard_agent",
  { title: "Agent key", description: "This agent's public key, and whether the policy names it as its agent.", inputSchema: { policy: z.string().optional() } },
  tool(async ({ policy }) => {
    const key = agentKey().publicKey.toBase58();
    const out: Record<string, unknown> = { agent: key, keypairFile: AGENT_KEYPAIR };
    if (policy || process.env.GUARD_POLICY) {
      const p = await loadPolicy(policyAddress(policy));
      out.policy = p.address;
      out.isPolicyAgent = p.agent === key;
      if (p.agent !== key) out.todo = `The owner sets ${key} as the agent at ${OWNER_PAGE} (Change, next to Agent key).`;
    } else {
      out.todo = `The owner creates a policy at ${OWNER_PAGE} with ${key} as its agent, then sets GUARD_POLICY.`;
    }
    return out;
  }),
);

server.registerTool(
  "guard_policy",
  { title: "Read the policy", description: "The owner's Guard policy: its rules, its agent, whether it is paused, the vault's balances on devnet and the sponsored checks left today.", inputSchema: { policy: z.string().optional() } },
  tool(async ({ policy }) => {
    const p = await loadPolicy(policyAddress(policy));
    const [balances, sponsored] = await Promise.all([vaultBalances(p), sponsorship(p.address)]);
    const me = agentKey().publicKey.toBase58();
    return {
      policy: p.address,
      owner: p.owner,
      agent: p.agent,
      youAreTheAgent: p.agent === me,
      paused: p.paused,
      swapsToday: `${p.swapsToday} of ${p.params.maxSwapsPerDay}`,
      checks: p.params.checks.map((c) => ({
        family: c.family === 1 ? "cg.aggregate (tokens CoinGecko lists)" : c.family === 2 ? "cg.pool (long-tail tokens, pinned pool)" : `family ${c.family}`,
        maxDeviationBps: c.params[0],
        maxTradeUsd: c.params[1],
        maxPriceAgeS: c.params[2],
        ...(c.family === 1 ? { minVolume24hUsd: c.params[3], maxSizeBpsOfVolume: c.params[4] } : {}),
        ...(c.family === 2 ? { minReserveUsd: c.params[3], maxSizeBpsOfReserve: c.params[4], minTradesLastHour: c.params[5] } : {}),
      })),
      signaturesRequired: p.params.minSignatures,
      verdictValidForS: p.params.maxAttestationAgeS,
      vault: { address: p.vault, balances: balances.map((b) => ({ token: b.symbol ?? b.mint, amount: b.amount })) },
      sponsoredChecksToday: sponsored,
      ownerPage: OWNER_PAGE,
    };
  }),
);

server.registerTool(
  "guard_check",
  { title: "Check a trade", description: "Ask Molpha's oracle nodes for a signed verdict on a trade, without swapping. The minimum out is Jupiter's route minus slippage, or minOut.", inputSchema: { ...tradeShape, minOut: z.string().optional().describe("Minimum to receive, in whole tokens, instead of Jupiter's") } },
  tool(async (a) => {
    const t = await planTrade(a);
    const r = await runCheck(t);
    const d = describeCheck(r);
    return {
      trade: `${a.amount} ${label(t.inMint.toBase58())} → at least ${fmtOut(t.minOut, t.outDecimals)} ${label(t.outMint.toBase58())}`,
      ...(t.quote ? { jupiterQuote: fmtOut(BigInt(t.quote.outAmount), t.outDecimals) } : {}),
      rules: t.rules,
      ...d,
      meaning: meaning(d.verdict),
    };
  }),
);

server.registerTool(
  "guard_swap",
  { title: "Guarded swap (mainnet fork)", description: "Check the trade, and on PASS swap it from the vault with this agent's key: guarded_open, the Jupiter route and guarded_close in one transaction, on a local fork of Solana mainnet seeded with the owner's devnet vault. Starts Surfpool if it is not running.", inputSchema: tradeShape },
  tool(async (a) => {
    const agent = agentKey();
    const policy = await loadPolicy(policyAddress(a.policy));
    if (policy.agent !== agent.publicKey.toBase58()) {
      throw new ToolError(`the policy's agent is ${policy.agent}, not this server's key ${agent.publicKey.toBase58()}: the owner sets it at ${OWNER_PAGE}. No check was spent.`);
    }
    if (policy.paused) throw new ToolError("the owner paused this policy. No check was spent.");
    const t = await planTrade(a);
    const r = await runCheck(t);
    const d = describeCheck(r);
    if (d.verdict !== "PASS") return { swapped: false, ...d, meaning: meaning(d.verdict), rules: t.rules };
    const swap = await swapOnFork(t, r, agent, policy);
    return { swapped: true, ...d, rules: t.rules, swap, note: "On a local mainnet fork: no real funds moved. The verdict is a live round on devnet." };
  }),
);

function fmtOut(v: bigint, d: number) {
  const s = v.toString().padStart(d + 1, "0");
  const f = s.slice(s.length - d).replace(/0+$/, "");
  return s.slice(0, s.length - d) + (f ? `.${f}` : "");
}

// A tool's answer as JSON text; a ToolError (or any failure) as an error result the agent can read.
function tool<A>(fn: (a: A) => Promise<unknown>) {
  return async (a: A) => {
    try {
      const out = await fn(a);
      return { content: [{ type: "text" as const, text: JSON.stringify(out, (_, v) => (typeof v === "bigint" ? v.toString() : v), 2) }] };
    } catch (e) {
      const msg = e instanceof ToolError ? e.message : `failed: ${e instanceof Error ? e.message : String(e)}`;
      return { isError: true, content: [{ type: "text" as const, text: msg }] };
    }
  };
}

process.on("exit", stopFork);
process.on("SIGINT", () => process.exit(130));
process.on("SIGTERM", () => process.exit(143));
await server.connect(new StdioServerTransport());
console.error(`molpha-guard MCP: agent ${agentKey().publicKey.toBase58()}${process.env.GUARD_POLICY ? `, policy ${process.env.GUARD_POLICY}` : ""}`);
