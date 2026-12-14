// The Guard API client: one call per check, with the payment loop the API leaves to the caller.
import { requestAuthDigest } from "./requestauth.ts";

/** The gateway's round tick (ROUND_TICK_MS): a 409 is retried one full tick later. */
export const ROUND_TICK_MS = 100;

export type Amount = bigint | number | string;

/** The swap to check, as guarded_open will be called with it. */
export interface GuardRequest {
  policy: string;
  inMint: string;
  outMint: string;
  inAmount: Amount;
  minOut: Amount;
  /** The round's quorum; defaults to the policy's min_signatures. */
  signaturesRequired?: number;
  /** Only the policy's checks of this family. */
  family?: number;
}

/** The gateway's 402 quote, as the API passed it on. */
export interface X402Quote {
  /** The PAYMENT-REQUIRED header (base64 JSON), when the gateway sent one. */
  paymentRequired: string | null;
  /** The 402 body. */
  body: unknown;
}

/** How a check is paid for. Without one, a sponsored policy runs free and any other ends in a 402. */
export type Payment =
  /** x402: `pay` signs the gateway's quote and returns the PAYMENT-SIGNATURE header value. */
  | { kind: "x402"; pay: (quote: X402Quote) => Promise<string> }
  /** RequestAuth on a subscription: `sign` is an Ed25519 signature by the consumer authority or a delegate. */
  | {
      kind: "requestAuth";
      consumerAuthority: string;
      subscriptionOwner: string;
      sign: (digest: Uint8Array) => Uint8Array | Promise<Uint8Array>;
    }
  /** A gateway session token (Authorization: Bearer). */
  | { kind: "session"; token: string };

export interface ClientOptions {
  /** The Guard API, e.g. https://guard-api.molpha.io */
  apiUrl: string;
  payment?: Payment;
  /** 409 and 503 retries in all (default 3). Nothing else is retried. */
  maxRetries?: number;
  /** The longest Retry-After honoured, in seconds (default 10); a longer one is thrown. */
  maxRetryAfterSeconds?: number;
  fetch?: typeof fetch;
  signal?: AbortSignal;
  /** Clock and sleep, for tests. */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface CheckInfo {
  family: number;
  familyName: string;
  version: number;
  variant: number;
  template: string;
  entry: number;
  params: number[];
}

export interface ResolvedRequest {
  inMint: string;
  outMint: string;
  inAmount: string;
  minOut: string;
  namedInMint: string;
  namedOutMint: string;
  inDecimals: number;
  outDecimals: number;
  signaturesRequired: number;
  policy?: string;
  guardProgram: string;
}

/** guarded_open's accounts that depend on the check. */
export interface OpenAccounts {
  template: string;
  hint?: string;
  inAlias?: string;
  outAlias?: string;
  inTokenProgram: string;
  outTokenProgram: string;
  /** The Molpha registry of the attestation's version (check results only). */
  registry?: string;
}

export interface AttestationJSON {
  payload: { value: string; sourceId: string; registryVersion: number; signaturesRequired: number; timestamp: number };
  signature: { signature: string; commitment: string; signersBitmap: string };
}

export interface RenderResult {
  check: CheckInfo;
  sourceId: string;
  source: unknown;
  request: ResolvedRequest;
  accounts: OpenAccounts;
}

export interface CheckResult {
  verdict: { code: number; name: string };
  check: CheckInfo;
  sourceId: string;
  roundId: string;
  attestation: AttestationJSON;
  coalitionKey: { x: string; y: string };
  request: ResolvedRequest;
  accounts: OpenAccounts & { registry: string };
  paidBy: "x402" | "requestAuth" | "session" | "sponsored" | "quote";
}

export interface ApiInfo {
  network?: string;
  gatewayPda?: string;
  guardProgram: string;
  molphaProgram: string;
  gateway: string;
  templates: { name: string; family: number; variant: number; version: number; keccak: string }[];
  sponsored: { policy: string; perDay: number; remaining: number }[];
}

/** A refusal by the Guard API or, passed on unchanged, by the gateway. */
export class GuardApiError extends Error {
  readonly status: number;
  readonly code: string;
  /** True when the gateway refused and the API passed its answer on. */
  readonly upstream: boolean;
  readonly retryAfterSeconds?: number;
  /** The gateway's quote, on a 402 no payment was given for. */
  readonly quote?: X402Quote;
  readonly body: unknown;
  constructor(status: number, code: string, message: string, extra: { upstream: boolean; retryAfterSeconds?: number; quote?: X402Quote; body: unknown }) {
    super(message);
    this.name = "GuardApiError";
    this.status = status;
    this.code = code;
    this.upstream = extra.upstream;
    this.retryAfterSeconds = extra.retryAfterSeconds;
    this.quote = extra.quote;
    this.body = extra.body;
  }
}

interface Answer {
  status: number;
  headers: Headers;
  body: unknown;
}

const base = (o: ClientOptions) => o.apiUrl.replace(/\/+$/, "");
const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function amount(v: Amount, what: string): string {
  const s = typeof v === "bigint" ? v.toString() : typeof v === "number" ? (Number.isSafeInteger(v) ? String(v) : "") : v;
  if (!/^[1-9][0-9]{0,19}$/.test(s) || BigInt(s) > 0xffff_ffff_ffff_ffffn) throw new RangeError(`${what} must be a positive u64, got ${String(v)}`);
  return s;
}

function requestBody(r: GuardRequest): Record<string, unknown> {
  const body: Record<string, unknown> = {
    policy: r.policy,
    inMint: r.inMint,
    outMint: r.outMint,
    inAmount: amount(r.inAmount, "inAmount"),
    minOut: amount(r.minOut, "minOut"),
  };
  if (r.signaturesRequired !== undefined) body.signaturesRequired = r.signaturesRequired;
  if (r.family !== undefined) body.family = r.family;
  return body;
}

async function call(o: ClientOptions, method: "GET" | "POST", path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Answer> {
  const f = o.fetch ?? fetch;
  const res = await f(base(o) + path, {
    method,
    headers: body === undefined ? headers : { "content-type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: o.signal,
  });
  const text = await res.text();
  let parsed: unknown = text;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    // not JSON: kept as text
  }
  return { status: res.status, headers: res.headers, body: parsed };
}

function retryAfter(h: Headers): number | undefined {
  const v = h.get("retry-after");
  if (v === null) return undefined;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

function refusal(a: Answer): GuardApiError {
  const upstream = a.headers.get("molpha-guard-upstream") === "gateway";
  const b = a.body as { error?: { code?: string; message?: string } | string; message?: string } | null;
  let code = `http_${a.status}`;
  let message = `Guard API answered ${a.status}`;
  if (b && typeof b === "object") {
    if (typeof b.error === "object" && b.error) {
      code = b.error.code ?? code;
      message = b.error.message ?? message;
    } else if (typeof b.error === "string") {
      code = b.error;
      message = b.message ?? b.error;
    }
  }
  const quote = a.status === 402 ? { paymentRequired: a.headers.get("payment-required"), body: a.body } : undefined;
  if (a.status === 402 && code === "http_402") code = "payment_required";
  return new GuardApiError(a.status, code, message, { upstream, retryAfterSeconds: retryAfter(a.headers), quote, body: a.body });
}

function data<T>(a: Answer): T {
  const d = (a.body as { data?: T } | null)?.data;
  if (d === undefined) throw new GuardApiError(a.status, "bad_response", "the Guard API answer has no data", { upstream: false, body: a.body });
  return d;
}

/**
 * Posts until the answer is final: a 409 is retried one tick later (ROUND_TICK_MS plus up to half a
 * tick of jitter, never a boundary from the local clock), a 503 after its Retry-After. `attempt` builds
 * each try's body and headers, so a RequestAuth is signed afresh.
 */
async function withRetries(o: ClientOptions, attempt: () => Promise<Answer>): Promise<Answer> {
  const sleep = o.sleep ?? defaultSleep;
  const max = o.maxRetries ?? 3;
  const maxWait = o.maxRetryAfterSeconds ?? 10;
  for (let tries = 0; ; tries++) {
    const a = await attempt();
    if ((a.status !== 409 && a.status !== 503) || tries >= max) return a;
    if (a.status === 409) {
      await sleep(ROUND_TICK_MS + Math.floor(Math.random() * (ROUND_TICK_MS / 2)));
      continue;
    }
    const wait = retryAfter(a.headers);
    if (wait === undefined || wait > maxWait) return a;
    await sleep(wait * 1000);
  }
}

const infoCache = new Map<string, Promise<ApiInfo>>();

/**
 * GET /v1/info, cached per API URL for the process. An answer without the gateway's PDA (the API could
 * not read its gateway yet) is returned but not kept, so a later call asks again.
 */
export function info(o: ClientOptions): Promise<ApiInfo> {
  const key = base(o);
  let p = infoCache.get(key);
  if (!p) {
    p = call(o, "GET", "/v1/info").then((a) => {
      if (a.status !== 200) throw refusal(a);
      const i = data<ApiInfo>(a);
      if (!i.gatewayPda) infoCache.delete(key);
      return i;
    });
    p.catch(() => infoCache.delete(key));
    infoCache.set(key, p);
  }
  return p;
}

/** POST /v1/render: the check and source a request gets, without running a round. */
export async function render(req: GuardRequest, o: ClientOptions): Promise<RenderResult> {
  const a = await withRetries(o, () => call(o, "POST", "/v1/render", requestBody(req)));
  if (a.status !== 200) throw refusal(a);
  return data<RenderResult>(a);
}

/**
 * POST /v1/check: runs the check as a Molpha round and returns the verdict, the attestation and the
 * coalition key guarded_open takes. A BLOCK verdict is a result, not an error.
 */
export async function check(req: GuardRequest, o: ClientOptions): Promise<CheckResult> {
  const body = requestBody(req);
  const pay = o.payment;
  let a: Answer;
  if (pay?.kind === "requestAuth") {
    const [i, r] = await Promise.all([info(o), render(req, o)]);
    if (!i.gatewayPda) throw new GuardApiError(503, "gateway_unavailable", "the Guard API does not know its gateway's PDA yet", { upstream: false, body: i });
    a = await withRetries(o, async () => {
      const authTimestamp = Math.floor((o.now ?? Date.now)() / 1000);
      const digest = requestAuthDigest(i.molphaProgram, i.gatewayPda!, r.sourceId, r.request.signaturesRequired, authTimestamp);
      const sig = await pay.sign(digest);
      if (sig.length !== 64) throw new RangeError(`RequestAuth signature must be 64 bytes, got ${sig.length}`);
      return call(o, "POST", "/v1/check", {
        ...body,
        signaturesRequired: r.request.signaturesRequired,
        authSig: "0x" + Buffer.from(sig).toString("hex"),
        authTimestamp,
        consumerAuthority: pay.consumerAuthority,
        subscriptionOwner: pay.subscriptionOwner,
      });
    });
  } else {
    const headers: Record<string, string> = pay?.kind === "session" ? { authorization: `Bearer ${pay.token}` } : {};
    a = await withRetries(o, () => call(o, "POST", "/v1/check", body, headers));
    if (a.status === 402 && pay?.kind === "x402") {
      const signature = await pay.pay({ paymentRequired: a.headers.get("payment-required"), body: a.body });
      a = await withRetries(o, () => call(o, "POST", "/v1/check", body, { "payment-signature": signature }));
    }
  }
  if (a.status !== 200) throw refusal(a);
  return data<CheckResult>(a);
}
