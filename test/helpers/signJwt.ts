import { createHmac, sign, type KeyObject } from "node:crypto";

// Signs test tokens. Deliberately independent of src/jwt.ts, so the tests
// check the gateway's verifier against a separately written signer.

export const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

export function signJwt(
  claims: Record<string, unknown>,
  alg: string,
  key: Buffer | KeyObject | undefined,
  header: Record<string, unknown> = {}
): string {
  const input = `${b64({ alg, typ: "JWT", ...header })}.${b64(claims)}`;
  const hash = { "256": "sha256", "384": "sha384", "512": "sha512" }[alg.slice(2)] ?? "sha256";
  let sig: Buffer;
  if (alg === "none") sig = Buffer.alloc(0);
  else if (alg.startsWith("HS")) sig = createHmac(hash, key as Buffer).update(input).digest();
  else if (alg.startsWith("ES")) sig = sign(hash, Buffer.from(input), { key: key as KeyObject, dsaEncoding: "ieee-p1363" });
  else sig = sign(hash, Buffer.from(input), key as KeyObject);
  return `${input}.${sig.toString("base64url")}`;
}

