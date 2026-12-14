// GET /api/policies?owner=<address>: the Guard policies this wallet owns on devnet.
import { connection, json, key, policiesOf } from "../lib/guard.ts";

export async function GET(req: Request): Promise<Response> {
  const owner = key(new URL(req.url).searchParams.get("owner"));
  if (!owner) return json(400, { error: "owner must be a Solana address" });
  try {
    const c = connection();
    const [policies, lamports] = await Promise.all([policiesOf(c, owner), c.getBalance(owner)]);
    return json(200, { owner: owner.toBase58(), lamports, policies });
  } catch {
    return json(502, { error: "devnet did not answer, try again" });
  }
}
