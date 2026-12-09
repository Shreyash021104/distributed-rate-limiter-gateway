# Security policy

This gateway sits in front of other services and handles untrusted input on
every request, so security reports are taken seriously.

## Reporting a vulnerability

Please do not open a public issue. Use GitHub's private reporting instead:
**Security tab > Report a vulnerability** on this repository. If that button
is not shown yet, open an issue that says only "I have a security report,
please give me a private channel" with no details. Include the
version or commit, your config (with API key hashes removed), and steps to
reproduce.

You should get an acknowledgement within 7 days. This is a single-maintainer
project, so fixes are best effort, but confirmed issues are fixed on `main`
and credited in the changelog unless you ask otherwise.

## Supported versions

Only the latest commit on `main` is supported.

## What is in scope

- Bypassing a rate limit (getting more than the configured budget, across one
  or several gateway instances)
- Bypassing `requireApiKey`, or recovering an API key from the config or logs
- Making the gateway crash, hang, or use unbounded memory (in the process or in Redis)
- Header or path handling that lets a client reach an upstream it should not

## Operator notes

- Store API keys only as SHA-256 hashes (`npm run hash-key`). The config
  loader refuses plaintext keys.
- Set `TRUST_PROXY` to the number of proxies in front of the gateway, never
  `true` (see the README's deployment section).
- Use `"failMode": "closed"` on login, password reset and payment routes.
- The demo keys in `gateway.config.example.json` are public. Replace them.
