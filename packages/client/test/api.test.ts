import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, test } from "node:test";
import { ed25519 } from "@noble/curves/ed25519.js";
import { PublicKey } from "@solana/web3.js";
import { check, GuardApiError, keypairSigner, render, requestAuthDigest, ROUND_TICK_MS, type ClientOptions } from "../src/index.ts";
import { GUARD, POLICY, result, SOL, SOURCE_ID, USDC } from "./fixtures.ts";

interface Seen {
  method: string;
  path: string;
  headers: IncomingMessage["headers"];
  body: any;
}
type Handler = (s: Seen, n: number, res: ServerResponse) => void;

let url = "";
let seen: Seen[] = [];
let handle: Handler = () => {};
const server = createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    const s = { method: req.method!, path: req.url!, headers: req.headers, body: raw ? JSON.parse(raw) : undefined };
    seen.push(s);
    handle(s, seen.filter((x) => x.path === s.path).length, res);
  });
});
before(async () => {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => server.close());
beforeEach(() => {
  seen = [];
});

const send = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
};
const ok = (res: ServerResponse, data: unknown) => send(res, 200, { status: "completed", data });
const sleeps: number[] = [];
const opts = (o: Partial<ClientOptions> = {}): ClientOptions => ({
  apiUrl: url,
  sleep: async (ms) => void sleeps.push(ms),
  ...o,
});
const req = { policy: POLICY, inMint: SOL, outMint: USDC, inAmount: 1_000_000_000n, minOut: "150000000" };
const checks = () => seen.filter((s) => s.path === "/v1/check");

test("a sponsored check sends no payment and returns the result", async () => {
  handle = (s, _n, res) => ok(res, result());
  const r = await check(req, opts());
  assert.equal(r.verdict.name, "PASS");
  assert.equal(checks().length, 1);
  const s = checks()[0];
  assert.deepEqual(s.body, { policy: POLICY, inMint: SOL, outMint: USDC, inAmount: "1000000000", minOut: "150000000" });
  assert.equal(s.headers["payment-signature"], undefined);
  assert.equal(s.headers.authorization, undefined);
});

test("a BLOCK verdict is a result, not an error", async () => {
  handle = (_s, _n, res) => ok(res, result(2));
  assert.equal((await check(req, opts())).verdict.name, "BLOCK_PRICE");
});

test("without a payment the gateway's quote comes back as an error carrying it", async () => {
  handle = (_s, _n, res) => send(res, 402, { error: "payment_required", accepts: [1] }, { "PAYMENT-REQUIRED": "cXVvdGU=", "Molpha-Guard-Upstream": "gateway" });
  await assert.rejects(check(req, opts()), (e: GuardApiError) => {
    assert.equal(e.status, 402);
    assert.equal(e.code, "payment_required");
    assert.equal(e.upstream, true);
    assert.equal(e.quote?.paymentRequired, "cXVvdGU=");
    assert.deepEqual((e.quote?.body as any).accepts, [1]);
    return true;
  });
});

test("x402: the quote is signed and the same body is posted with the payment header", async () => {
  handle = (s, k, res) =>
    k === 1 ? send(res, 402, { error: "payment_required" }, { "PAYMENT-REQUIRED": "cXVvdGU=", "Molpha-Guard-Upstream": "gateway" }) : ok(res, result(1, { paidBy: "x402" }));
  let quoted: unknown;
  const r = await check(req, opts({ payment: { kind: "x402", pay: async (q) => ((quoted = q), "c2lnbmVk") } }));
  assert.equal(r.paidBy, "x402");
  assert.deepEqual((quoted as any).paymentRequired, "cXVvdGU=");
  const [first, second] = checks();
  assert.equal(first.headers["payment-signature"], undefined);
  assert.equal(second.headers["payment-signature"], "c2lnbmVk");
  assert.deepEqual(second.body, first.body);
});

test("x402: a sponsored policy is not paid for", async () => {
  handle = (_s, _n, res) => ok(res, result());
  let paid = false;
  await check(req, opts({ payment: { kind: "x402", pay: async () => ((paid = true), "x") } }));
  assert.equal(paid, false);
  assert.equal(checks().length, 1);
});

test("RequestAuth: renders, signs the digest over the rendered source and posts the fields", async () => {
  const gatewayPda = "11111111111111111111111111111112";
  const molphaProgram = "MoLFzbMNxVuU4BNWTFQJLhuWwvJh6ZPaHy9PD7CRtVa";
  handle = (s, _n, res) => {
    if (s.path === "/v1/info") return send(res, 200, { status: "ok", data: { gatewayPda, molphaProgram, guardProgram: GUARD, gateway: "x", templates: [], sponsored: [] } });
    if (s.path === "/v1/render") return send(res, 200, { status: "ok", data: { sourceId: SOURCE_ID, request: { signaturesRequired: 4 } } });
    ok(res, result(1, { paidBy: "requestAuth" }));
  };
  const secret = new Uint8Array(64);
  const seed = crypto.getRandomValues(new Uint8Array(32));
  secret.set(seed);
  secret.set(ed25519.getPublicKey(seed), 32);
  const r = await check(req, opts({
    now: () => 1_765_000_123_456,
    payment: { kind: "requestAuth", consumerAuthority: POLICY, subscriptionOwner: GUARD, sign: keypairSigner(secret) },
  }));
  assert.equal(r.paidBy, "requestAuth");
  const b = checks()[0].body;
  assert.equal(b.authTimestamp, 1_765_000_123);
  assert.equal(b.signaturesRequired, 4);
  assert.equal(b.consumerAuthority, POLICY);
  assert.equal(b.subscriptionOwner, GUARD);
  const digest = requestAuthDigest(molphaProgram, gatewayPda, SOURCE_ID, 4, 1_765_000_123);
  assert.ok(ed25519.verify(Buffer.from(b.authSig.slice(2), "hex"), digest, ed25519.getPublicKey(seed)));
  assert.equal(seen.filter((s) => s.path === "/v1/render").length, 1);
});

test("RequestAuth digest matches the gateway's golden vector", () => {
  const key = (b: number) => new PublicKey(Uint8Array.from([b, ...new Array(31).fill(0)])).toBase58();
  const d = requestAuthDigest(key(1), key(2), "0x03" + "00".repeat(31), 4, 1750000000);
  assert.equal(Buffer.from(d).toString("hex"), "f4547346ed3c3b332a6a6a9ad41ffcafd39edba5ee1da79636c07ea1285f8f94");
});

test("a session token goes in Authorization", async () => {
  handle = (_s, _n, res) => ok(res, result(1, { paidBy: "session" }));
  await check(req, opts({ payment: { kind: "session", token: "tok" } }));
  assert.equal(checks()[0].headers.authorization, "Bearer tok");
});

test("409 is retried one tick later, with jitter under half a tick", async () => {
  sleeps.length = 0;
  handle = (_s, k, res) => (k === 1 ? send(res, 409, { error: { code: "round_in_tick", message: "x" } }) : ok(res, result()));
  await check(req, opts());
  assert.equal(checks().length, 2);
  assert.equal(sleeps.length, 1);
  assert.ok(sleeps[0] >= ROUND_TICK_MS && sleeps[0] < ROUND_TICK_MS * 1.5, String(sleeps[0]));
});

test("503 waits Retry-After; a long one is thrown", async () => {
  sleeps.length = 0;
  handle = (_s, k, res) => (k === 1 ? send(res, 503, { status: "error", error: { code: "provider_budget", message: "x" } }, { "Retry-After": "2" }) : ok(res, result()));
  await check(req, opts());
  assert.deepEqual(sleeps, [2000]);

  sleeps.length = 0;
  seen = [];
  handle = (_s, _n, res) => send(res, 503, { status: "error", error: { code: "sponsor_cap_reached", message: "x" } }, { "Retry-After": "3600" });
  await assert.rejects(check(req, opts()), (e: GuardApiError) => e.code === "sponsor_cap_reached" && e.retryAfterSeconds === 3600);
  assert.deepEqual(sleeps, [], "an hour's Retry-After is not waited out");
  assert.equal(checks().length, 1);
});

test("retries stop at maxRetries", async () => {
  handle = (_s, _n, res) => send(res, 409, { error: { code: "round_in_tick", message: "x" } });
  await assert.rejects(check(req, opts({ maxRetries: 2 })), (e: GuardApiError) => e.status === 409);
  assert.equal(checks().length, 3);
});

test("other refusals are not retried and keep the API's code", async () => {
  for (const [status, code] of [[400, "same_mint"], [422, "template_not_enabled"], [429, "rate_limited"], [502, "bad_attestation"]] as const) {
    seen = [];
    handle = (_s, _n, res) => send(res, status, { status: "error", error: { code, message: "m" } }, status === 429 ? { "Retry-After": "1" } : {});
    await assert.rejects(check(req, opts()), (e: GuardApiError) => e.status === status && e.code === code && !e.upstream);
    assert.equal(checks().length, 1, code);
  }
});

test("amounts must be positive u64s and are sent as decimal strings", async () => {
  handle = (_s, _n, res) => ok(res, result());
  for (const bad of [0, -1, 1.5, "01", "18446744073709551616", 2 ** 60]) {
    await assert.rejects(check({ ...req, inAmount: bad as any }, opts()), RangeError, String(bad));
  }
  assert.equal(checks().length, 0);
  await check({ ...req, inAmount: "18446744073709551615" }, opts());
  assert.equal(checks()[0].body.inAmount, "18446744073709551615");
});

test("render runs no check", async () => {
  handle = (_s, _n, res) => send(res, 200, { status: "ok", data: { sourceId: SOURCE_ID } });
  assert.equal((await render(req, opts())).sourceId, SOURCE_ID);
  assert.equal(checks().length, 0);
});

test("RequestAuth: a signature that is not 64 bytes posts nothing", async () => {
  handle = (s, _n, res) => {
    if (s.path === "/v1/info") return send(res, 200, { status: "ok", data: { gatewayPda: "11111111111111111111111111111112", molphaProgram: GUARD, guardProgram: GUARD, gateway: "x", templates: [], sponsored: [] } });
    if (s.path === "/v1/render") return send(res, 200, { status: "ok", data: { sourceId: SOURCE_ID, request: { signaturesRequired: 3 } } });
    ok(res, result());
  };
  const payment = { kind: "requestAuth" as const, consumerAuthority: POLICY, subscriptionOwner: GUARD, sign: () => new Uint8Array(63) };
  await assert.rejects(check(req, opts({ payment })), RangeError);
  assert.equal(checks().length, 0);
});

test("RequestAuth: an info answer without the gateway's PDA is not cached", async () => {
  // Its own API URL, so the info cached by earlier tests is not used.
  const apiUrl = `${url}/no-pda-yet`;
  let gatewayPda: string | undefined;
  handle = (s, _n, res) => {
    if (s.path.endsWith("/v1/info")) return send(res, 200, { status: "ok", data: { gatewayPda, molphaProgram: GUARD, guardProgram: GUARD, gateway: "x", templates: [], sponsored: [] } });
    if (s.path.endsWith("/v1/render")) return send(res, 200, { status: "ok", data: { sourceId: SOURCE_ID, request: { signaturesRequired: 3 } } });
    ok(res, result(1, { paidBy: "requestAuth" }));
  };
  const payment = { kind: "requestAuth" as const, consumerAuthority: POLICY, subscriptionOwner: GUARD, sign: () => new Uint8Array(64) };
  await assert.rejects(check(req, opts({ apiUrl, payment })), (e: GuardApiError) => e.code === "gateway_unavailable");
  gatewayPda = "11111111111111111111111111111112"; // the API reached its gateway
  const r = await check(req, opts({ apiUrl, payment }));
  assert.equal(r.paidBy, "requestAuth");
  await check(req, opts({ apiUrl, payment }));
  assert.equal(seen.filter((s) => s.path.endsWith("/v1/info")).length, 2, "asked again after the incomplete answer, then cached");
});
