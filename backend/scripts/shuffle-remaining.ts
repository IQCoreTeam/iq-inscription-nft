// Sign a short-lived message locally. The API receives only public data and the signature.
import { parseArgs } from "node:util";
import { readFileSync } from "node:fs";
import { Keypair, PublicKey } from "@solana/web3.js";
import nacl from "tweetnacl";
import { shuffleMessage } from "../src/shuffle.ts";

const { values } = parseArgs({ options: {
  api: { type: "string", default: "https://nft.iqlabs.dev" }, slug: { type: "string" },
  registry: { type: "string" }, admin: { type: "string" },
} });
if (!values.slug || !values.registry || !values.admin) throw new Error("provide --slug, --registry and --admin <keypair file>");
const api = new URL(values.api!);
if (api.protocol !== "https:" && !(api.protocol === "http:" && ["127.0.0.1", "localhost"].includes(api.hostname))) {
  throw new Error("use HTTPS or a local HTTP server");
}
const slugPath = "/c/" + encodeURIComponent(values.slug);
const [health, collection] = await Promise.all(["/health", slugPath].map(async path => {
  const response = await fetch(new URL(path, api), { redirect: "error" });
  if (!response.ok) throw new Error(`${path} returned ${response.status}`);
  return response.json();
}));
const registry = new PublicKey(values.registry).toBase58();
if (collection.registry !== registry || !["devnet", "mainnet"].includes(health.cluster)) throw new Error("unexpected network or registry");
if (!collection.sequential) {
  console.log("Already shuffled", registry);
} else {
  const signer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(values.admin, "utf8"))));
  const expires = Math.floor(Date.now() / 1000) + 240;
  const signature = nacl.sign.detached(shuffleMessage(health.cluster, registry, expires), signer.secretKey);
  const response = await fetch(new URL(slugPath + "/shuffle", api), {
    method: "POST", redirect: "error", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ admin: signer.publicKey.toBase58(), expires, signature: Buffer.from(signature).toString("base64") }),
  });
  if (!response.ok) throw new Error(`Shuffle request failed (${response.status}): ${await response.text()}`);
  const result = await response.json();
  if (result.registry !== registry || result.sequential !== false) throw new Error("unexpected shuffle response");
  console.log("Shuffled remaining editions", registry);
}
