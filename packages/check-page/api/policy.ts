// GET /api/policy?address=<policy>: one policy with its vault's balances, today's sponsored checks
// and its recent guarded swaps.
import { GUARD_API, KNOWN, TOKEN, TOKEN_2022, connection, json, key, readPolicy, swapsOf } from "../lib/guard.ts";
import { PublicKey } from "@solana/web3.js";

export async function GET(req: Request): Promise<Response> {
  const address = key(new URL(req.url).searchParams.get("address"));
  if (!address) return json(400, { error: "address must be a Solana address" });
  try {
    const c = connection();
    const policy = await readPolicy(c, address);
    if (!policy) return json(404, { error: "no Guard policy at this address" });
    const vault = new PublicKey(policy.vault);
    const [classic, t22, swaps, sponsored] = await Promise.all([
      c.getParsedTokenAccountsByOwner(vault, { programId: TOKEN }),
      c.getParsedTokenAccountsByOwner(vault, { programId: TOKEN_2022 }),
      swapsOf(c, address).catch(() => []),
      sponsorship(address.toBase58()),
    ]);
    const balances = [...classic.value, ...t22.value].map((a) => {
      const info = (a.account.data as any).parsed.info;
      return {
        account: a.pubkey.toBase58(),
        mint: info.mint as string,
        amount: info.tokenAmount.amount as string,
        decimals: info.tokenAmount.decimals as number,
        ...KNOWN[info.mint as string],
      };
    });
    return json(200, { policy, balances, swaps, sponsored, known: KNOWN });
  } catch {
    return json(502, { error: "devnet did not answer, try again" });
  }
}

// What the Guard API pays for this policy today. Unknown (null) if the API is down or predates
// per-policy reporting.
async function sponsorship(policy: string): Promise<{ perDay: number; remaining: number } | null> {
  try {
    const res = await fetch(`${GUARD_API}/v1/info?policy=${policy}`, { signal: AbortSignal.timeout(8_000) });
    if (!res.ok) return null;
    const d = (await res.json()).data ?? {};
    if (d.policy) return { perDay: d.policy.perDay, remaining: d.policy.remaining };
    const s = (d.sponsored ?? []).find((x: any) => x.policy === policy);
    return s ? { perDay: s.perDay, remaining: s.remaining } : { perDay: 0, remaining: 0 };
  } catch {
    return null;
  }
}
