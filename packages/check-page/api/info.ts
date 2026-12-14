// GET /api/info: the demo policy's rules and today's sponsored checks, from the Guard API.
// The Guard API sends no CORS headers, so the page reaches it through these two routes.

const GUARD_API = (process.env.GUARD_API || "https://guard-api.molpha.io").replace(/\/$/, "");
const POLICY = process.env.POLICY || "4rCmHdrn1wcjSp3WdZLvWcrVgGbQHxxnfBsiLsKu72iV";
const WSOL = "So11111111111111111111111111111111111111112";
// Devnet USDC: the Guard API reads mints on devnet, where an alias names it mainnet USDC for CoinGecko.
const DEVNET_USDC = "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU";

export async function GET(): Promise<Response> {
  try {
    const [info, render] = await Promise.all([
      guard("GET", "/v1/info"),
      // A render runs no round and spends no check: it returns the rules this trade would be checked by.
      guard("POST", "/v1/render", { policy: POLICY, inMint: WSOL, outMint: DEVNET_USDC, inAmount: "1000000000", minOut: "1" }),
    ]);
    if (info.status !== 200 || render.status !== 200) return json(502, { error: "the Guard API did not answer" });
    const i = (info.body as any).data;
    const r = (render.body as any).data;
    const s = (i.sponsored ?? []).find((x: any) => x.policy === POLICY);
    return json(200, {
      policy: POLICY,
      guardProgram: i.guardProgram,
      network: "devnet",
      check: { family: r.check.familyName, version: r.check.version, params: r.check.params },
      signaturesRequired: r.request.signaturesRequired,
      namedOutMint: r.request.namedOutMint,
      sponsored: s ? { perDay: s.perDay, remaining: s.remaining, reserved: reserve() } : undefined,
    }, "public, max-age=10");
  } catch {
    return json(502, { error: "the Guard API did not answer" });
  }
}

// The checks the page leaves for `pnpm demo` runs (3 checks each): the page stops at this many left.
function reserve(): number {
  const n = Number(process.env.PAGE_RESERVE ?? 150);
  return Number.isFinite(n) && n >= 0 ? n : 150;
}

async function guard(method: string, path: string, body?: unknown): Promise<{ status: number; body: unknown }> {
  const res = await fetch(GUARD_API + path, {
    method,
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  const text = await res.text();
  let parsed: unknown = text;
  try {
    parsed = JSON.parse(text);
  } catch {
    // not JSON
  }
  return { status: res.status, body: parsed };
}

function json(status: number, body: unknown, cache = "no-store"): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": cache } });
}
