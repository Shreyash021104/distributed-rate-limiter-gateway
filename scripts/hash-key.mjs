// Prints the SHA-256 of an API key, in the form gateway config files store it.
//
//   npm run hash-key -- sk_live_abc123
//   echo -n sk_live_abc123 | npm run hash-key      (keeps the key out of shell history)
//
// The gateway config never holds plaintext keys: a leaked config file or a
// committed copy of it then exposes nothing a caller could use.

import { createHash } from "node:crypto";

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf-8").replace(/\r?\n$/, "");
}

const key = process.argv[2] ?? (process.stdin.isTTY ? "" : await readStdin());
if (!key) {
  console.error("usage: npm run hash-key -- <api-key>   (or pipe the key on stdin)");
  process.exit(1);
}
console.log(createHash("sha256").update(key, "utf-8").digest("hex"));
