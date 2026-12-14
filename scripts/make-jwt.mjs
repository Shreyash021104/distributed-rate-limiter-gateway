// Mints an HS256 test token signed with GATEWAY_JWT_SECRET, for trying
// JWT-keyed routes locally. Not an identity provider: in production tokens
// come from yours (Auth0, Cognito, Keycloak, ...) and the gateway only
// verifies them.
//
//   GATEWAY_JWT_SECRET=... npm run make-jwt -- sub=alice plan=pro
//   GATEWAY_JWT_SECRET=... npm run make-jwt -- sub=bob org.id=acme ttl=60
//
// Every name=value pair becomes a claim (dotted names nest); "ttl" sets the
// expiry in seconds (default 3600). iss defaults to the demo issuer used by
// gateway.config.example.json.

import { createHmac } from "node:crypto";

const secret = process.env.GATEWAY_JWT_SECRET;
if (!secret || Buffer.byteLength(secret) < 32) {
  console.error("Set GATEWAY_JWT_SECRET (at least 32 bytes) to the same value the gateway uses.");
  process.exit(1);
}

const now = Math.floor(Date.now() / 1000);
let ttl = 3600;
const claims = { iss: "https://demo-issuer.local", iat: now };
for (const arg of process.argv.slice(2)) {
  const eq = arg.indexOf("=");
  if (eq < 1) {
    console.error(`expected name=value, got "${arg}"`);
    process.exit(1);
  }
  const name = arg.slice(0, eq);
  const value = arg.slice(eq + 1);
  if (name === "ttl") {
    ttl = Number(value);
    continue;
  }
  const path = name.split(".");
  let target = claims;
  for (const part of path.slice(0, -1)) target = target[part] ??= {};
  target[path.at(-1)] = value;
}
claims.exp = now + ttl;

const b64 = (v) => Buffer.from(JSON.stringify(v)).toString("base64url");
const input = `${b64({ alg: "HS256", typ: "JWT" })}.${b64(claims)}`;
const sig = createHmac("sha256", secret).update(input).digest("base64url");
console.log(`${input}.${sig}`);
