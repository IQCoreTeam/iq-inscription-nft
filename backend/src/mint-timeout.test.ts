import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Keypair } from "@solana/web3.js";

// Real config, server, and verifier code, isolated from operator keys and databases.
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const dir = mkdtempSync(join(tmpdir(), "nft-mint-timeout-test-"));
const dbPath = join(dir, "test.sqlite");
const registrarPath = join(dir, "registrar.json");
process.env.DB_PATH = dbPath;
process.env.REGISTRAR_KEYPAIR = registrarPath;
writeFileSync(registrarPath, JSON.stringify(Array.from(Keypair.generate().secretKey)));

const { config } = await import("./config.ts");
const { httpServerOptions } = await import("./server.ts");

function loadConfigWithEnv(overrides: Record<string, string>) {
  const env: Record<string, string> = {
    ...process.env as Record<string, string>,
    DB_PATH: dbPath,
    REGISTRAR_KEYPAIR: registrarPath,
  };
  delete env.VERIFY_READ_RPS;
  delete env.VERIFY_READ_CONCURRENCY;
  delete env.MINT_HTTP_IDLE_SECONDS;
  Object.assign(env, overrides);
  return Bun.spawnSync(
    ["bun", "-e", "import { config } from './backend/src/config.ts'; console.log(JSON.stringify({ verificationReadSpeed: config.verificationReadSpeed, mintHttpIdleSeconds: config.mintHttpIdleSeconds }));"],
    { cwd: REPO_ROOT, env },
  );
}

test("httpServerOptions keeps default idleTimeout at 10s and extends only mint POST requests", async () => {
  expect(httpServerOptions.idleTimeout).toBe(10);

  const calls: Array<{ url: string; method: string; seconds: number }> = [];
  const fakeServer = {
    timeout(req: Request, seconds: number) {
      calls.push({ url: new URL(req.url).pathname, method: req.method, seconds });
    },
  };

  const mintReq = new Request("http://localhost/c/demo-collection/mint", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  const singleReq = new Request("http://localhost/single/mint", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  const healthReq = new Request("http://localhost/health", { method: "GET" });
  const landedReq = new Request("http://localhost/c/demo-collection/mint/landed", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  const getMintReq = new Request("http://localhost/c/demo-collection/mint", { method: "GET" });

  await httpServerOptions.fetch(mintReq, fakeServer);
  await httpServerOptions.fetch(singleReq, fakeServer);
  const healthRes = await httpServerOptions.fetch(healthReq, fakeServer);
  await httpServerOptions.fetch(landedReq, fakeServer);
  await httpServerOptions.fetch(getMintReq, fakeServer);

  expect(healthRes.status).toBe(200);
  expect(calls).toEqual([
    { url: "/c/demo-collection/mint", method: "POST", seconds: config.mintHttpIdleSeconds },
    { url: "/single/mint", method: "POST", seconds: config.mintHttpIdleSeconds },
  ]);
});

test("Bun.serve boots cleanly with httpServerOptions", async () => {
  const server = Bun.serve({ ...httpServerOptions, port: 0 });
  try {
    const res = await fetch(`http://127.0.0.1:${server.port}/health`);
    expect(res.status).toBe(200);
    const body = await res.json() as { ok: boolean };
    expect(body.ok).toBe(true);
  } finally {
    server.stop(true);
  }
});

test("config defaults and bounds validate VERIFY_READ_RPS, VERIFY_READ_CONCURRENCY, and MINT_HTTP_IDLE_SECONDS", () => {
  expect(config.verificationReadSpeed).toEqual({ maxRps: 20, maxConcurrency: 5 });
  expect(config.mintHttpIdleSeconds).toBe(240);

  const custom = loadConfigWithEnv({
    VERIFY_READ_RPS: "40",
    VERIFY_READ_CONCURRENCY: "8",
    MINT_HTTP_IDLE_SECONDS: "120",
  });
  expect(custom.exitCode).toBe(0);
  expect(JSON.parse(custom.stdout.toString().trim())).toEqual({
    verificationReadSpeed: { maxRps: 40, maxConcurrency: 8 },
    mintHttpIdleSeconds: 120,
  });

  for (const [key, badValue] of [
    ["VERIFY_READ_RPS", "0"],
    ["VERIFY_READ_RPS", "101"],
    ["VERIFY_READ_RPS", "12.5"],
    ["VERIFY_READ_CONCURRENCY", "0"],
    ["VERIFY_READ_CONCURRENCY", "21"],
    ["MINT_HTTP_IDLE_SECONDS", "9"],
    ["MINT_HTTP_IDLE_SECONDS", "241"],
    ["MINT_HTTP_IDLE_SECONDS", "abc"],
  ] as const) {
    const res = loadConfigWithEnv({ [key]: badValue });
    expect(res.exitCode).not.toBe(0);
    expect(res.stderr.toString()).toContain(`${key} must be an integer between`);
  }
});

test("verifier passes config.verificationReadSpeed to reader.readUserInventoryCodeInFromTx", () => {
  const script = `
    import { mock } from "bun:test";
    import { Connection, Keypair } from "@solana/web3.js";
    const wallet = Keypair.generate().publicKey.toBase58();
    const burner = Keypair.generate().publicKey;
    const inscriptionSig = "c-sig-12345678";
    const metaSig = "m-sig-12345678";
    const seenSpeeds = [];
    mock.module("@iqlabs-official/solana-sdk", () => ({
      setRpcUrl() {},
      reader: {
        async readUserInventoryCodeInFromTx(tx, speed) {
          seenSpeeds.push(speed);
          if (tx._sig === inscriptionSig) {
            return { metadata: "", data: JSON.stringify({ kind: "image", who: wallet, body: "data:image/png;base64,AA==" }) };
          }
          return { metadata: "", data: JSON.stringify({ attributes: [{ trait_type: "inscription", value: inscriptionSig }] }) };
        },
      },
    }));
    Connection.prototype.getTransaction = async (sig) => ({
      version: 1,
      meta: { err: null },
      transaction: { message: { staticAccountKeys: [burner] } },
      _sig: sig,
    });
    const { verifySingle } = await import("./src/verifier.ts");
    const result = await verifySingle(wallet, burner.toBase58(), inscriptionSig, metaSig);
    console.log(JSON.stringify({ result, seenSpeeds }));
  `;
  const proc = Bun.spawnSync(["bun", "-e", script], {
    cwd: join(REPO_ROOT, "backend"),
    env: {
      ...process.env as Record<string, string>,
      DB_PATH: dbPath,
      REGISTRAR_KEYPAIR: registrarPath,
      VERIFY_READ_RPS: "33",
      VERIFY_READ_CONCURRENCY: "7",
    },
  });
  expect(proc.exitCode).toBe(0);
  expect(JSON.parse(proc.stdout.toString().trim())).toEqual({
    result: { pass: true },
    seenSpeeds: [
      { maxRps: 33, maxConcurrency: 7 },
      { maxRps: 33, maxConcurrency: 7 },
    ],
  });
});
