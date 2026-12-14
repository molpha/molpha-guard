// GET /api/market: CoinGecko's /simple/token_price for SOL and USDC, the endpoint the nodes read.
// One read serves every visitor for 20 s (here and in Vercel's CDN), so the page stays inside
// CoinGecko's free limits. COINGECKO_DEMO_API_KEY (optional, set in the deployment, never in the repo)
// raises them.

const MINTS = { sol: "So11111111111111111111111111111111111111112", usdc: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v" };
const KEEP_MS = 20_000;

type Price = { usd: number; vol: number; at: number };
let cached: { sol: Price; usdc: Price; readAt: number } | undefined;

export async function GET(): Promise<Response> {
  if (cached && Date.now() - cached.readAt < KEEP_MS) return json(200, cached);
  try {
    const sol = await read(MINTS.sol);
    const usdc = await read(MINTS.usdc);
    cached = { sol, usdc, readAt: Date.now() };
    return json(200, cached);
  } catch (e) {
    // Rate-limited or down: an older read is still worth showing, marked by its readAt.
    if (cached) return json(200, cached);
    return json(503, { error: e instanceof Error ? e.message : "CoinGecko did not answer" });
  }
}

async function read(mint: string): Promise<Price> {
  const key = process.env.COINGECKO_DEMO_API_KEY;
  const r = await fetch(
    `https://api.coingecko.com/api/v3/simple/token_price/solana?contract_addresses=${mint}&vs_currencies=usd&include_last_updated_at=true&include_24hr_vol=true&precision=full`,
    { headers: { accept: "application/json", ...(key ? { "x-cg-demo-api-key": key } : {}) }, signal: AbortSignal.timeout(10_000) },
  );
  if (r.status === 429) throw new Error("CoinGecko's free API is busy; it allows more reads in a minute");
  if (!r.ok) throw new Error(`CoinGecko answered ${r.status}`);
  const v = ((await r.json()) as Record<string, { usd?: number; usd_24h_vol?: number; last_updated_at?: number }>)[mint];
  if (!v?.usd || !v.last_updated_at) throw new Error("CoinGecko has no price for this token");
  return { usd: v.usd, vol: v.usd_24h_vol ?? 0, at: v.last_updated_at };
}

function json(status: number, body: unknown): Response {
  const cache = status === 200 ? "public, max-age=0, s-maxage=20, stale-while-revalidate=40" : "no-store";
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": cache } });
}
