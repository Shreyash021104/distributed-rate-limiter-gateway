// A tiny local identity provider, for trying JWKS-based verification without
// an Auth0/Okta/Keycloak account. It does exactly what those providers do
// that the gateway cares about, and nothing else (no login, no users):
//
//   GET  /.well-known/openid-configuration   discovery document (issuer, jwks_uri)
//   GET  /jwks.json                          public signing keys, each with a kid
//   GET  /token?sub=alice&plan=pro&ttl=3600  an RS256 token signed with the current key
//   POST /rotate                             new signing key; the old one stays published
//
// Usage:  npm run demo-idp            (listens on http://127.0.0.1:9100)
//         DEMO_IDP_PORT=9200 npm run demo-idp
//
// The issuer is http://127.0.0.1:<port>. Plain http is accepted by the
// gateway for loopback addresses only; a real IdP must be https.
//
// Not for production: keys live in memory and are regenerated on restart.

import http from "node:http";
import { generateKeyPairSync, randomUUID, sign } from "node:crypto";

export function createDemoIdp({ port }) {
  const issuer = `http://127.0.0.1:${port}`;
  // Newest first. Rotation keeps the previous key published (as real IdPs
  // do) so tokens signed before the rotation still verify until they expire.
  const keys = [];
  let requests = { jwks: 0, discovery: 0 };

  const rotate = () => {
    const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const kid = randomUUID().slice(0, 8);
    keys.unshift({ kid, publicKey, privateKey });
    if (keys.length > 2) keys.pop();
    return kid;
  };
  rotate();

  const b64 = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const mint = (claims, ttl) => {
    const { kid, privateKey } = keys[0];
    const now = Math.floor(Date.now() / 1000);
    const input = `${b64({ alg: "RS256", typ: "JWT", kid })}.${b64({ iss: issuer, iat: now, exp: now + ttl, ...claims })}`;
    return `${input}.${sign("sha256", Buffer.from(input), privateKey).toString("base64url")}`;
  };

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", issuer);
    const json = (status, body) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.method === "GET" && url.pathname === "/.well-known/openid-configuration") {
      requests.discovery++;
      return json(200, { issuer, jwks_uri: `${issuer}/jwks.json`, id_token_signing_alg_values_supported: ["RS256"] });
    }
    if (req.method === "GET" && url.pathname === "/jwks.json") {
      requests.jwks++;
      return json(200, {
        keys: keys.map(({ kid, publicKey }) => ({ ...publicKey.export({ format: "jwk" }), kid, alg: "RS256", use: "sig" })),
      });
    }
    if (req.method === "GET" && url.pathname === "/token") {
      const claims = Object.fromEntries([...url.searchParams].filter(([k]) => k !== "ttl"));
      if (!claims.sub) return json(400, { error: "pass ?sub=<user id>" });
      const ttl = Number(url.searchParams.get("ttl") ?? 3600);
      res.writeHead(200, { "content-type": "text/plain" });
      return res.end(mint(claims, Number.isFinite(ttl) ? ttl : 3600));
    }
    if (req.method === "POST" && url.pathname === "/rotate") {
      return json(200, { kid: rotate(), published: keys.map((k) => k.kid) });
    }
    if (url.pathname === "/stats") return json(200, { ...requests, kids: keys.map((k) => k.kid) });
    if (url.pathname === "/health") return json(200, { ok: true });
    json(404, { error: "not found" });
  });

  return {
    issuer,
    server,
    listen: () => new Promise((resolve) => server.listen(port, "127.0.0.1", resolve)),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.env.DEMO_IDP_PORT ?? 9100);
  const idp = createDemoIdp({ port });
  await idp.listen();
  console.log(
    `Demo IdP on ${idp.issuer}\n` +
      `  discovery: ${idp.issuer}/.well-known/openid-configuration\n` +
      `  token:     curl -s "${idp.issuer}/token?sub=alice&plan=pro"\n` +
      `  rotate:    curl -s -X POST ${idp.issuer}/rotate`
  );
}
