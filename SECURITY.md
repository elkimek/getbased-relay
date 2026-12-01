# Security Policy

## Reporting a Vulnerability

If you discover a security vulnerability, please report it privately via [GitHub Security Advisories](https://github.com/elkimek/getbased-relay/security/advisories/new).

Do **not** open a public issue for security vulnerabilities.

I'll acknowledge receipt within 48 hours and aim to release a fix within 7 days for critical issues.

## Scope

- Relay WebSocket server and CRDT sync protocol
- Admin HTTP server (health, metrics, compact-owner endpoints)
- Self-service HTTP server (HMAC-authenticated owner storage and compaction)
- Private Context Verifier (Unix socket / TCP owner-proof verification)
- Context Gateway (Agent Access encrypted context storage, quotas, and token mapping)
- Authentication (`ADMIN_TOKEN`, `CONTEXT_VERIFIER_TOKEN`, owner `writeKey` HMAC proofs)
- SQLite database access, replay tombstones, and quota management
- Docker container security

## Architecture

The relay stores encrypted CRDT operations in SQLite. It does not decrypt or inspect user data — it only forwards opaque binary blobs between peers. The admin server binds to localhost only and requires a bearer token for mutating endpoints (and `/metrics` when `ADMIN_TOKEN` is set). The self-service server authenticates every request with a per-owner `writeKey` HMAC. The Context Gateway never mounts the relay database or reads owner write keys; it sends domain-separated proofs to the private verifier over a shared Unix socket and receives only a yes/no response.
