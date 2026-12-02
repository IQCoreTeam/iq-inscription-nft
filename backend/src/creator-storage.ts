import { utils } from "@coral-xyz/anchor";
import { createHash } from "node:crypto";
import type { ManifestItem, StageItem } from "./creator.ts";
import { config, parseIrysCdnSuffixes } from "./config.ts";

const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
export const MAX_REFERENCE_BATCH = 16;
const SANDBOX_LABEL_RE = /^[a-z2-7]{52}$/;

function isAllowedIrysCdnHost(hostname: string, irysDevnet: boolean, suffixes: readonly string[]): boolean {
  const firstDot = hostname.indexOf(".");
  if (firstDot === -1) return false;
  const sandbox = hostname.slice(0, firstDot);
  const rest = hostname.slice(firstDot + 1);
  if (!SANDBOX_LABEL_RE.test(sandbox)) return false;
  const network = irysDevnet ? "devnet" : "mainnet";
  const otherNetwork = irysDevnet ? "mainnet" : "devnet";
  if (rest.startsWith(`${otherNetwork}-`)) return false;
  const networkPrefix = new RegExp(`^${network}-[0-9]+\\.$`);
  return suffixes.some((suffix) => {
    if (rest.endsWith(`.${suffix}`) && networkPrefix.test(rest.slice(0, rest.length - suffix.length))) {
      return true;
    }
    // Allow explicit 3+-label host suffixes (e.g. edge-us.rotated-cdn.example)
    // if Irys rotates away from the <network>-<n> middle-label convention.
    return suffix.includes(".", suffix.indexOf(".") + 1) && rest === suffix;
  });
}

type Reference = {
  index: number;
  name: string;
  arweaveId: string;
  imageSha256: string;
  mime: "image/png" | "image/jpeg" | "image/webp";
  bytes: number;
  template: Record<string, unknown>;
};

export class StorageReferenceError extends Error {
  constructor(message: string, readonly status: 400 | 503 = 400) {
    super(message);
  }
}

export function parseStorageReferences(raw: unknown, firstIndex: number): Reference[] {
  if (!Array.isArray(raw) || !raw.length || raw.length > MAX_REFERENCE_BATCH) {
    throw new StorageReferenceError(`provide 1 to ${MAX_REFERENCE_BATCH} storage references`);
  }
  return raw.map((value, i) => {
    const { index, name, arweaveId, imageSha256, mime, bytes, template } = value ?? {};
    if (index !== firstIndex + i) {
      throw new StorageReferenceError("storage reference indices must be consecutive");
    }
    if (typeof name !== "string" || !name || Buffer.byteLength(name) > 80 ||
        typeof arweaveId !== "string" || !/^(?:[A-Za-z0-9_-]{43}|[1-9A-HJ-NP-Za-km-z]{32,44})$/.test(arweaveId) ||
        typeof imageSha256 !== "string" || !/^[a-f0-9]{64}$/.test(imageSha256) ||
        !["image/png", "image/jpeg", "image/webp"].includes(mime) ||
        !Number.isInteger(bytes) || bytes < 12 || bytes > MAX_IMAGE_BYTES ||
        !template || typeof template !== "object" || Array.isArray(template)) {
      throw new StorageReferenceError(`invalid storage reference at item ${index}`);
    }
    return { index, name, arweaveId, imageSha256, mime, bytes, template };
  });
}

export function manifestReference(ref: Reference): ManifestItem {
  return {
    index: ref.index,
    name: ref.name,
    image_sha256: ref.imageSha256,
    image_mime: ref.mime,
    meta_sha256: createHash("sha256").update(JSON.stringify(ref.template)).digest("hex"),
    arweave_id: ref.arweaveId,
  };
}

export async function verifyStorageReference(ref: Reference, signal: AbortSignal): Promise<StageItem> {
  const gateway = `${config.arweaveGateway}/${ref.arweaveId}`;
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(12_000)]);
  let response: Response;
  try {
    response = await fetch(gateway, { redirect: "manual", signal: deadline });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("location");
      await response.body?.cancel();
      if (!location) throw new Error("missing storage redirect location");
      const target = new URL(location, gateway);
      const allowedSuffixes = process.env.IRYS_ALLOWED_CDN_SUFFIXES?.trim()
        ? parseIrysCdnSuffixes(process.env.IRYS_ALLOWED_CDN_SUFFIXES, config.irysAllowedCdnSuffixes)
        : config.irysAllowedCdnSuffixes;
      // Irys serves a base64url request from a base58 path for the same digest.
      const digest = Buffer.from(ref.arweaveId, "base64url");
      const canonical = digest.length === 32 && digest.toString("base64url") === ref.arweaveId;
      const canonicalBs58 = canonical ? utils.bytes.bs58.encode(digest) : null;
      const matchesId = target.pathname === `/${ref.arweaveId}/` ||
        target.pathname === `/${ref.arweaveId}` ||
        (canonicalBs58 !== null && (
          target.pathname === `/${canonicalBs58}/` ||
          target.pathname === `/${canonicalBs58}`
        ));
      if (target.protocol !== "https:" || target.port || target.username || target.password ||
          !isAllowedIrysCdnHost(target.hostname, config.irysDevnet, allowedSuffixes) || !matchesId ||
          target.search || target.hash) {
        throw new Error("unexpected storage redirect");
      }
      response = await fetch(target, { redirect: "error", signal: deadline });
    }
  } catch {
    throw new StorageReferenceError("storage gateway unavailable, retry this batch", 503);
  }
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new StorageReferenceError("image unavailable at the storage gateway, retry this batch", 503);
  }

  const reader = response.body.getReader();
  const hash = createHash("sha256");
  const header = Buffer.alloc(12);
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (length + value.length > ref.bytes) throw new StorageReferenceError(`image length mismatch at item ${ref.index}`);
      if (length < header.length) header.set(value.subarray(0, header.length - length), length);
      length += value.length;
      hash.update(value);
    }
  } catch (err) {
    if (err instanceof StorageReferenceError) throw err;
    throw new StorageReferenceError("storage read interrupted, retry this batch", 503);
  } finally {
    await reader.cancel().catch(() => {});
  }
  const format = header.subarray(0, 8).toString("hex") === "89504e470d0a1a0a" ? "image/png"
    : header.subarray(0, 3).toString("hex") === "ffd8ff" ? "image/jpeg"
    : header.toString("ascii", 0, 4) === "RIFF" && header.toString("ascii", 8, 12) === "WEBP" ? "image/webp"
    : undefined;
  if (length !== ref.bytes || hash.digest("hex") !== ref.imageSha256 || format !== ref.mime) {
    throw new StorageReferenceError(`image bytes or format do not match at item ${ref.index}`);
  }
  return { index: ref.index, name: ref.name, mime: ref.mime, template: ref.template, bytes: Buffer.alloc(0) };
}
