import type { CheckResult } from "../src/api.ts";

export const GUARD = "GHdJWu8oah7ALUKpbPwLHrbksYTd9KdNcjZ1BCsosVgg";
export const SOL = "So11111111111111111111111111111111111111112";
export const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export const TOKEN = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const POLICY = "4rCmHdrn1wcjSp3WdZLvWcrVgGbQHxxnfBsiLsKu72iV";
export const TEMPLATE = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
export const REGISTRY = "7u5N2a6aRjL3EpmvFp5LL7dNBHqeC6EAhZ6MMsUspump";
export const HINT = "111FJo4zLAGU9nzTWa6EnbV4VAmtG4FR8kcokrtZYr";

const hex = (n: number, fill: number) => "0x" + Buffer.alloc(n, fill).toString("hex");
const value = (outcome: number) => "0x" + "00".repeat(31) + outcome.toString(16).padStart(2, "0");
export const SOURCE_ID = hex(32, 0x5a);

export function result(outcome = 1, over: Partial<CheckResult> = {}): CheckResult {
  const names: Record<number, string> = { 1: "PASS", 2: "BLOCK_PRICE" };
  return {
    verdict: { code: outcome, name: names[outcome] ?? `CODE_${outcome}` },
    check: { family: 1, familyName: "cg.aggregate", version: 1, variant: 0, template: "cg.aggregate.v1", entry: 0, params: [150, 0, 0, 0, 0, 0, 0, 0] },
    sourceId: SOURCE_ID,
    roundId: "0xround",
    attestation: {
      payload: { value: value(outcome), sourceId: SOURCE_ID, registryVersion: 7, signaturesRequired: 3, timestamp: 1_765_000_000_100 },
      signature: { signature: hex(32, 0x11), commitment: hex(20, 0x22), signersBitmap: "0x" + "00".repeat(31) + "07" },
    },
    coalitionKey: { x: hex(32, 0x33), y: hex(32, 0x44) },
    request: {
      inMint: SOL, outMint: USDC, inAmount: "1000000000", minOut: "150000000", namedInMint: SOL, namedOutMint: USDC,
      inDecimals: 9, outDecimals: 6, signaturesRequired: 3, policy: POLICY, guardProgram: GUARD,
    },
    accounts: { template: TEMPLATE, inTokenProgram: TOKEN, outTokenProgram: TOKEN, registry: REGISTRY },
    paidBy: "sponsored",
    ...over,
  };
}
