// An auth.sqlite from before Sesamcp (ADR 0029; generated data, backend/testing/auth-before-sesamcp.sql): nobody loses their account, session,
// passkey or connected client.
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { expect, test, vi } from "vitest";
import { connections, whoFor, type McpContext } from "sesamcp/mcp";
import { resetSecretForTests } from "../secret";
import { auth } from "./auth";
import { passkeysOf, playerFromHeaders } from "./session";

test("player, session, passkey and connected client survive the move to Sesamcp", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gamepanion-"));
  const sql = readFileSync(join(import.meta.dirname, "../testing/auth-before-sesamcp.sql"), "utf8");
  const db = new Database(join(dir, "auth.sqlite"));
  db.exec(sql);
  const { id } = db.prepare("SELECT id FROM user").get() as { id: string };
  const keys = (db.prepare("SELECT id FROM jwks").all() as { id: string }[]).map((k) => k.id);
  db.close();
  vi.stubEnv("DATA_DIR", dir);
  vi.stubEnv("PUBLIC_URL", "http://localhost:3999");
  vi.stubEnv("GAMEPANION_SECRET", "s".repeat(40));
  resetSecretForTests();

  const headers = new Headers({ cookie: /^-- cookie (.*)$/m.exec(sql)![1] });
  expect(await playerFromHeaders(headers)).toEqual({ id });
  expect((await passkeysOf(headers)).map((p) => p.name)).toEqual(["Laptop"]);

  const a = await auth();
  const [client] = await connections(a, id);
  expect(client.client_name).toBe("A script");
  const ctx = { auth: a, signIn: { baseUrl: "http://localhost:3999" }, person: async () => ({ id, email: "ada@example.com" }) } as unknown as McpContext;
  expect(await whoFor(ctx, id, client.client_id, Math.floor(Date.now() / 1000))).toMatchObject({ person: id });
  // The keys still open: the tokens they signed stay good, and a new one is signed with the same key.
  expect((await a.api.getJwks()).keys.map((k) => k.kid)).toEqual(keys);
  expect((await a.api.signJWT({ body: { payload: { sub: id } } })).token.split(".")[0]).toContain(
    Buffer.from(JSON.stringify({ alg: "EdDSA", kid: keys[0] })).toString("base64url"),
  );
});
