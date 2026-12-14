// POST /api/check {inAmount, minOut}: runs the demo policy's check for SOL -> USDC as a live Molpha
// round and returns the signed verdict. Each call spends one of the policy's sponsored checks, so the
// route refuses when only the reserve for `pnpm demo` is left, and allows one check per client every
// few seconds.

const GUARD_API = (process.env.GUARD_API || "https://guard-api.molpha.io").replace(/\/$/, "");
const POLICY = process.env.POLICY || "4rCmHdrn1wcjSp3WdZLvWcrVgGbQHxxnfBsiLsKu72iV";
const WSOL = "So11111111111111111111111111111111111111112";
const DEVNET_USDC = "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU";
const APP = GUARD_API.includes("guard-api-dev.") ? "https://app-dev.molpha.io" : "https://app.molpha.io";
const MAX_IN = 1_000_000_000_000n; // 1,000 SOL
const MAX_OUT = 1_000_000_000_000_000n;
const GAP_MS = 4_000;

const last = new Map<string, number>();

export async function POST(request: Request): Promise<Response> {
  let body: { inAmount?: unknown; minOut?: unknown };
  try {
    body = await request.json();
  } catch {
    return json(400, { error: "send JSON: {inAmount, minOut}" });
  }
  const inAmount = amount(body.inAmount, MAX_IN);
  const minOut = amount(body.minOut, MAX_OUT);
  if (!inAmount) return json(400, { error: "inAmount: lamports, from 1 to 1,000 SOL" });
  if (!minOut) return json(400, { error: "minOut: USDC base units, at least 1" });

  const client = (request.headers.get("x-forwarded-for") ?? "local").split(",")[0]!.trim();
  const now = Date.now();
  const wait = (last.get(client) ?? 0) + GAP_MS - now;
  if (wait > 0) return json(429, { error: `one check every ${GAP_MS / 1000} s: try again in ${Math.ceil(wait / 1000)} s` });
  last.set(client, now);
  if (last.size > 10_000) last.clear();

  try {
    const info = await guard("GET", "/v1/info");
    const s = ((info.body as any)?.data?.sponsored ?? []).find((x: any) => x.policy === POLICY);
    if (s && s.remaining <= reserve()) {
      return json(429, { error: `the page's share of today's sponsored checks is used (${s.remaining} left, kept for pnpm demo); it resets at 00:00 UTC` });
    }
    const req = { policy: POLICY, inMint: WSOL, outMint: DEVNET_USDC, inAmount: inAmount.toString(), minOut: minOut.toString() };
    const t0 = Date.now();
    let a = await guard("POST", "/v1/check", req);
    // A 409 is a second round for the same feed in one 100 ms tick: retry one tick later. A 503 is
    // the gateway's admission: retry after its Retry-After when that is short.
    for (let i = 0; i < 3 && (a.status === 409 || a.status === 503); i++) {
      const ra = Number(a.retryAfter);
      if (a.status === 503 && !(ra >= 0 && ra <= 5)) break;
      await new Promise((r) => setTimeout(r, a.status === 409 ? 100 + Math.floor(Math.random() * 50) : ra * 1000));
      a = await guard("POST", "/v1/check", req);
    }
    const ms = Date.now() - t0;
    if (a.status !== 200) {
      const e = (a.body as any)?.error;
      return json(a.status === 402 ? 429 : 502, { error: `the Guard API answered ${a.status}${e?.message ? `: ${e.message}` : ""}` });
    }
    const d = (a.body as any).data;
    const bitmap = BigInt(`0x${String(d.attestation.signature.signersBitmap).replace(/^0x/, "")}`);
    return json(200, {
      verdict: d.verdict,
      roundId: d.roundId,
      receipt: `${APP}/rounds/${String(d.roundId).replace(/^0x/, "")}`,
      signers: bitmap.toString(2).split("").filter((b) => b === "1").length,
      signaturesRequired: d.attestation.payload.signaturesRequired,
      registryVersion: d.attestation.payload.registryVersion,
      timestamp: d.attestation.payload.timestamp,
      value: d.attestation.payload.value,
      sourceId: d.sourceId,
      ms,
      paidBy: d.paidBy,
      check: { family: d.check.familyName, version: d.check.version, params: d.check.params },
      request: { inAmount: d.request.inAmount, minOut: d.request.minOut, namedInMint: d.request.namedInMint, namedOutMint: d.request.namedOutMint },
      remaining: s ? s.remaining - 1 : undefined,
    });
  } catch {
    return json(502, { error: "the Guard API did not answer" });
  }
}

function amount(v: unknown, max: bigint): bigint | undefined {
  const s = typeof v === "string" ? v : typeof v === "number" && Number.isSafeInteger(v) ? String(v) : "";
  if (!/^[1-9][0-9]{0,19}$/.test(s)) return undefined;
  const n = BigInt(s);
  return n <= max ? n : undefined;
}

function reserve(): number {
  const n = Number(process.env.PAGE_RESERVE ?? 150);
  return Number.isFinite(n) && n >= 0 ? n : 150;
}

async function guard(method: string, path: string, body?: unknown): Promise<{ status: number; body: unknown; retryAfter: string | null }> {
  const res = await fetch(GUARD_API + path, {
    method,
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  let parsed: unknown = text;
  try {
    parsed = JSON.parse(text);
  } catch {
    // not JSON
  }
  return { status: res.status, body: parsed, retryAfter: res.headers.get("retry-after") };
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
}
