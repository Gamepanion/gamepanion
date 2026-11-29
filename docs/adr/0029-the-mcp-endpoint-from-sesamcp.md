---
status: proposed
date: 2026-11-29
decision-makers: Marcel Bruckner
---

# The MCP endpoint comes from Sesamcp

## Context and Problem Statement

Every app carried its own copy of the MCP endpoint and of Better Auth's OAuth server setup. [Sesamcp](https://github.com/Marceltov/sesamcp) holds them once, with tests that its TypeScript and Python versions share.

## Decision Outcome

Better Auth stays Gamepanion's own, because who may become a player, deleting an account, changing an address and the mails are Gamepanion's (ADR 0004, 0006, 0015, 0025). Its OAuth server (`oauthPlugins`), `/mcp` (`mcpRoute`), the tools' frame (`defineTool`) and the check that a player still allows a client (`connected`) are Sesamcp's.

### Consequences

* Players, sessions, passkeys and connected clients survive: the tables stay as they are (`backend/auth/before-sesamcp.test.ts`).
* Withdrawing a client's consent ends its tokens at the next call, on `/mcp` and `/api/v1`; before, they lived up to ten minutes more.
* A tool result's `next` is now `guidance`, the name in every app.
* Better Auth no longer hands a browser session's JWT out (`/token`, the `set-auth-jwt` header); nothing here used it.
* `package-lock.json` follows once Sesamcp 0.2.0 is released; until then CI is red.
