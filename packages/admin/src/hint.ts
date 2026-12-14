// Curated hints: the venue facts a hinted template reads (spec v0.2 §7). Signed by the curator.
// Hints name mainnet facts: the program looks one up by the rendered mint, which is the alias's real
// mint on devnet. A plan and a simulation only, unless --yes.
//
//   list:    node packages/admin/src/hint.ts
//   pool:    node packages/admin/src/hint.ts --unlisted <mint> --pool <pool address> [--yes]
//   generic: node packages/admin/src/hint.ts --family N --subject <mint> --counter <mint> [--key K]... [--text T]... [--yes]
//   remove:  node packages/admin/src/hint.ts --remove --family N --subject <mint> [--yes]
//
// pool: a cg.pool pin for a mint CoinGecko does not list. It reads the pool's base and quote from
// GeckoTerminal and lays the hint out as keys [pool, base, quote], text [the pool field that prices
// the unlisted mint], counter = the pool's other token (poolHint in packages/template). Offline, pass
// --base and --quote with --no-pool-check.
// Keys: CURATOR_KEYPAIR, else ADMIN_KEYPAIR or DEPLOYER_KEYPAIR. Env: RPC_URL (default devnet),
// GECKOTERMINAL_URL (default https://api.geckoterminal.com/api/v2), CU_PRICE.
import { parseArgs } from "node:util";
import anchor from "@anchor-lang/core";
import { poolHint, ZERO_KEY, type Hint } from "../../template/src/values.ts";
import { Family } from "../../template/src/slots.ts";
import {
  EXPECTED_PROGRAM_ID,
  configPda,
  connect,
  die,
  hintPda,
  loadCuratorKeypair,
  ok,
  pubkey,
  requireProgram,
  rpcHost,
  send,
  simulate,
  todo,
} from "./guard.ts";

const { web3 } = anchor;
const GECKOTERMINAL_URL = process.env.GECKOTERMINAL_URL ?? "https://api.geckoterminal.com/api/v2";
// Hint texts go inside JSON strings and regexes (valid_hint_text in the program).
const HINT_TEXT = /^[A-Za-z0-9_]{0,32}$/;
const FAMILY_NAMES: Record<number, string> = { [Family.CgAggregate]: "cg.aggregate", [Family.CgPool]: "cg.pool" };

const { values } = parseArgs({
  options: {
    unlisted: { type: "string" },
    pool: { type: "string" },
    base: { type: "string" },
    quote: { type: "string" },
    "no-pool-check": { type: "boolean", default: false },
    family: { type: "string" },
    subject: { type: "string" },
    counter: { type: "string" },
    key: { type: "string", multiple: true },
    text: { type: "string", multiple: true },
    remove: { type: "boolean", default: false },
    yes: { type: "boolean", default: false },
  },
});
const mode = values.remove ? "remove" : values.unlisted || values.pool ? "pool" : values.subject || values.family ? "generic" : "list";

const g = connect(loadCuratorKeypair());
const curator = g.signer.publicKey;
const accounts = g.program.account as any;
const methods = g.program.methods as any;
console.log(`Hints: Guard ${EXPECTED_PROGRAM_ID} on ${rpcHost()}`);
await requireProgram(g);
const config = configPda(g);
const cfg = await accounts.guardConfig.fetchNullable(config);
if (!cfg) die(`no config at ${config.toBase58()}: run scripts/deploy/init.sh --yes first`);

const familyName = (f: number) => FAMILY_NAMES[f] ?? `family ${f}`;
const show = (h: { family: number; subject: any; counter: any; keys: any[]; text0: string; text1: string }) => {
  const keys = h.keys.map((k: any) => k.toBase58()).filter((k: string) => k !== ZERO_KEY);
  const texts = [h.text0, h.text1].filter((t) => t !== "");
  return `${familyName(h.family)} ${h.subject.toBase58()}: counter ${h.counter.toBase58()}, keys [${keys.join(", ")}], texts [${texts.join(", ")}]`;
};

// Exact equality, key positions included (show() leaves unused keys out).
const fields = (h: { family: number; subject: any; counter: any; keys: any[]; text0: string; text1: string }) =>
  JSON.stringify([h.family, h.subject.toBase58(), h.counter.toBase58(), h.keys.map((k: any) => k.toBase58()), h.text0, h.text1]);

if (mode === "list") {
  if (values.yes) die("--yes needs a hint to set or remove");
  const all = await accounts.hint.all();
  if (all.length === 0) console.log("  no hints");
  for (const h of all) console.log(`  ${show(h.account)}  (${h.publicKey.toBase58()})`);
  process.exit(0);
}
if (!cfg.curator.equals(curator)) die(`config curator is ${cfg.curator.toBase58()}, not the given key ${curator.toBase58()}`);
console.log(`  curator    ${curator.toBase58()}`);

const family = (): number => {
  const s = values.family ?? die("--family N is needed");
  if (!/^\d+$/.test(s) || Number(s) < 1 || Number(s) > 65535) die("--family must be an integer from 1 to 65535");
  return Number(s);
};

if (mode === "remove") {
  const f = family();
  const subject = pubkey(values.subject ?? die("--remove needs --subject <mint>"), "--subject");
  const hint = hintPda(g, f, subject);
  const existing = await accounts.hint.fetchNullable(hint);
  if (!existing) {
    ok(`no ${familyName(f)} hint for ${subject.toBase58()}: nothing to remove`);
    process.exit(0);
  }
  console.log("Plan");
  todo(`remove_hint ${show(existing)} (rent back to the curator)`);
  const ix = await methods.removeHint().accountsPartial({ curator, config, hint }).instruction();
  await finish(ix, async () => {
    if (await g.connection.getAccountInfo(hint)) die("the hint account is still there");
    ok(`removed ${hint.toBase58()}`);
  });
}

// Build the hint to set.
let f: number;
let want: Hint;
if (mode === "pool") {
  if (values.family && Number(values.family) !== Family.CgPool) die("--unlisted/--pool make a cg.pool hint; drop --family");
  if (values.subject || values.counter || values.key || values.text) die("--unlisted/--pool do not take --subject, --counter, --key or --text");
  const unlisted = pubkey(values.unlisted ?? die("--pool needs --unlisted <mint>"), "--unlisted").toBase58();
  const pool = pubkey(values.pool ?? die("--unlisted needs --pool <pool address>"), "--pool").toBase58();
  let base = values.base ? pubkey(values.base, "--base").toBase58() : undefined;
  let quote = values.quote ? pubkey(values.quote, "--quote").toBase58() : undefined;
  if (values["no-pool-check"]) {
    if (!base || !quote) die("--no-pool-check needs --base and --quote");
  } else {
    const p = await geckoPool(pool);
    ok(`GeckoTerminal: ${p.name} on ${p.dex}, base ${p.base}, quote ${p.quote}`);
    if ((base && base !== p.base) || (quote && quote !== p.quote)) die("--base/--quote disagree with GeckoTerminal");
    base = p.base;
    quote = p.quote;
  }
  try {
    want = poolHint({ unlisted, pool, base: base!, quote: quote! });
  } catch (e) {
    die((e as Error).message);
  }
  f = Family.CgPool;
} else {
  f = family();
  if (values.base || values.quote || values["no-pool-check"]) die("--base, --quote and --no-pool-check go with --unlisted/--pool");
  const keys = (values.key ?? []).map((k, i) => pubkey(k, `--key #${i + 1}`).toBase58());
  const texts = values.text ?? [];
  if (keys.length > 4) die("at most 4 --key");
  if (texts.length > 2) die("at most 2 --text");
  want = {
    subject: pubkey(values.subject ?? die("--family needs --subject <mint>"), "--subject").toBase58(),
    counter: pubkey(values.counter ?? die("--family needs --counter <mint>"), "--counter").toBase58(),
    keys: [...keys, ...Array(4 - keys.length).fill(ZERO_KEY)],
    texts: [...texts, ...Array(2 - texts.length).fill("")],
  };
}
// The program's own checks (set_hint), so a dry run says why before the simulation does.
if (want.subject === want.counter) die("subject and counter are the same mint");
for (const t of want.texts) if (!HINT_TEXT.test(t)) die(`hint text "${t}" is not an identifier of at most 32 letters, digits or _`);

const subject = pubkey(want.subject, "subject");
const hint = hintPda(g, f, subject);
const existing = await accounts.hint.fetchNullable(hint);
const wantAccount = { family: f, subject, counter: pubkey(want.counter, "counter"), keys: want.keys.map((k) => pubkey(k, "key")), text0: want.texts[0], text1: want.texts[1] };
const wantShown = show(wantAccount);
if (existing && fields(existing) === fields(wantAccount)) {
  ok(`already set: ${wantShown}`);
  process.exit(0);
}
console.log("Plan");
if (existing) {
  todo(`set_hint: re-point ${hint.toBase58()}`);
  console.log(`       was ${show(existing)}`);
  console.log(`       now ${wantShown}`);
} else {
  todo(`set_hint: ${wantShown} (new account ${hint.toBase58()})`);
}
const ix = await methods
  .setHint(f, subject, wantAccount.counter, wantAccount.keys, want.texts[0], want.texts[1])
  .accountsPartial({ curator, config, hint, systemProgram: web3.SystemProgram.programId })
  .instruction();
await finish(ix, async () => {
  const after = await accounts.hint.fetch(hint);
  if (fields(after) !== fields(wantAccount)) die(`the hint account holds ${show(after)}`);
  ok(`set ${hint.toBase58()}`);
});

async function finish(ix: any, check: () => Promise<void>): Promise<never> {
  await simulate(g, [ix]);
  if (!values.yes) {
    console.log();
    console.log("Dry run. Re-run with --yes to send.");
    process.exit(0);
  }
  console.log(`  sent ${await send(g, [ix])}`);
  await check();
  process.exit(0);
}

// A Solana pool's base and quote mints on GeckoTerminal (keyless).
async function geckoPool(pool: string): Promise<{ name: string; dex: string; base: string; quote: string }> {
  const url = `${GECKOTERMINAL_URL}/networks/solana/pools/${pool}`;
  let res: Response;
  try {
    res = await fetch(url, { headers: { accept: "application/json" } });
  } catch (e) {
    die(`GeckoTerminal unreachable (${(e as Error).message}); pass --base, --quote and --no-pool-check`);
  }
  if (res.status === 404) die(`GeckoTerminal does not know pool ${pool} on Solana mainnet`);
  if (!res.ok) die(`GeckoTerminal answered HTTP ${res.status} for pool ${pool}`);
  const d = (await res.json())?.data;
  const mint = (rel: string) => {
    const id: unknown = d?.relationships?.[rel]?.data?.id;
    if (typeof id !== "string" || !id.startsWith("solana_")) die(`GeckoTerminal's answer for ${pool} has no ${rel}`);
    return pubkey(id.slice("solana_".length), `GeckoTerminal ${rel}`).toBase58();
  };
  return { name: String(d?.attributes?.name ?? "?"), dex: String(d?.relationships?.dex?.data?.id ?? "?"), base: mint("base_token"), quote: mint("quote_token") };
}
