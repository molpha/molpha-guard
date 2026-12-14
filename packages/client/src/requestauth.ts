// RequestAuth (MOLPHA_REQAUTH_V1): the digest a consumer authority or delegate signs to spend a
// subscription round.
import { ed25519 } from "@noble/curves/ed25519.js";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { PublicKey } from "@solana/web3.js";

const DOMAIN = new TextEncoder().encode("MOLPHA_REQAUTH_V1");

export function hexBytes(s: string, n: number, what: string): Uint8Array {
  const h = s.replace(/^0x/i, "");
  if (h.length !== n * 2 || !/^[0-9a-fA-F]*$/.test(h)) throw new RangeError(`${what} must be ${n} bytes of hex`);
  return Uint8Array.from(Buffer.from(h, "hex"));
}

/** keccak256("MOLPHA_REQAUTH_V1" || programId || gatewayPda || sourceId || u8 quorum || u64le authTimestamp). */
export function requestAuthDigest(programId: string, gatewayPda: string, sourceId: string, quorum: number, authTimestamp: number): Uint8Array {
  if (!Number.isInteger(quorum) || quorum < 1 || quorum > 255) throw new RangeError(`quorum must be 1..255, got ${quorum}`);
  if (!Number.isSafeInteger(authTimestamp) || authTimestamp < 0) throw new RangeError("authTimestamp must be unix seconds");
  const msg = new Uint8Array(DOMAIN.length + 32 + 32 + 32 + 1 + 8);
  let o = 0;
  msg.set(DOMAIN, o);
  o += DOMAIN.length;
  msg.set(new PublicKey(programId).toBytes(), o);
  o += 32;
  msg.set(new PublicKey(gatewayPda).toBytes(), o);
  o += 32;
  msg.set(hexBytes(sourceId, 32, "sourceId"), o);
  o += 32;
  msg[o++] = quorum;
  new DataView(msg.buffer).setBigUint64(o, BigInt(authTimestamp), true);
  return keccak_256(msg);
}

/** A RequestAuth signer from a 64-byte Solana secret key (seed || public key). */
export function keypairSigner(secretKey: Uint8Array): (digest: Uint8Array) => Uint8Array {
  if (secretKey.length !== 64) throw new RangeError("a Solana secret key is 64 bytes");
  const seed = secretKey.slice(0, 32);
  return (digest) => ed25519.sign(digest, seed);
}
