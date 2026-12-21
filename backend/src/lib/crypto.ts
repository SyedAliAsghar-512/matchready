// Hashing, random identifiers and Ed25519 verification (Web Crypto only).

const enc = new TextEncoder();

export function bytesToHex(bytes: ArrayBuffer | Uint8Array): string {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let out = "";
  for (let i = 0; i < b.length; i++) out += b[i].toString(16).padStart(2, "0");
  return out;
}

export function hexToBytes(hex: string): Uint8Array | null {
  if (!/^(?:[0-9a-fA-F]{2})*$/.test(hex)) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export async function sha256Hex(s: string): Promise<string> {
  return bytesToHex(await crypto.subtle.digest("SHA-256", enc.encode(s)));
}

/** Install ids are anonymous random UUIDs; we still only keep a hash of them. */
export function installHash(installId: string): Promise<string> {
  return sha256Hex(`install:${installId.toLowerCase()}`);
}

/** Unambiguous upper-case alphabet for codes people type (no I, O, 0, 1). */
export const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const ID_ALPHABET = "abcdefghijkmnpqrstuvwxyz23456789";

export function randomString(length: number, alphabet = ID_ALPHABET): string {
  const out: string[] = [];
  const max = Math.floor(256 / alphabet.length) * alphabet.length;
  while (out.length < length) {
    const buf = crypto.getRandomValues(new Uint8Array(length * 2));
    for (const b of buf) {
      if (b < max) out.push(alphabet[b % alphabet.length]);
      if (out.length === length) break;
    }
  }
  return out.join("");
}

export function randomCode(): string {
  return randomString(6, CODE_ALPHABET);
}

export function randomToken(bytes = 24): string {
  return bytesToHex(crypto.getRandomValues(new Uint8Array(bytes)));
}

/** Normalise a typed code ("k7p-29x" -> "K7P29X"); null when it cannot be a valid code. */
export function normaliseCode(s: string): string | null {
  const c = s.toUpperCase().replace(/[\s-]/g, "");
  return new RegExp(`^[${CODE_ALPHABET}]{6}$`).test(c) ? c : null;
}

let ed25519Algo: "Ed25519" | "NODE-ED25519" | null = null;

/** Verifies an Ed25519 signature (hex public key / hex signature) over `message`. */
export async function verifyEd25519(publicKeyHex: string, signatureHex: string, message: string): Promise<boolean> {
  const key = hexToBytes(publicKeyHex);
  const sig = hexToBytes(signatureHex);
  if (!key || key.length !== 32 || !sig || sig.length !== 64) return false;
  const tryAlgo = async (name: "Ed25519" | "NODE-ED25519"): Promise<boolean> => {
    const algo = name === "Ed25519" ? { name } : { name, namedCurve: "NODE-ED25519" };
    const k = await crypto.subtle.importKey("raw", key, algo, false, ["verify"]);
    return crypto.subtle.verify(algo, k, sig, enc.encode(message));
  };
  try {
    if (ed25519Algo) return await tryAlgo(ed25519Algo);
    try {
      const ok = await tryAlgo("Ed25519");
      ed25519Algo = "Ed25519";
      return ok;
    } catch {
      const ok = await tryAlgo("NODE-ED25519");
      ed25519Algo = "NODE-ED25519";
      return ok;
    }
  } catch {
    return false;
  }
}
