import { createHash, webcrypto } from "node:crypto";
import assert from "node:assert/strict";

// Independent wire-format check for protocol section 7.2.
export async function readSignal(secret, header) {
  if (header.hello) return header;
  const { from, to, sid, rsid, seq, kind, sealed } = header;
  const room = createHash("sha256").update("quanta-room:" + secret).digest("base64url");
  const info = ["quanta-signal", 2, room, from, to, ...[sid, rsid].sort()];
  const { subtle } = webcrypto;
  const material = await subtle.importKey("raw", Buffer.from(secret), "HKDF", false, ["deriveKey"]);
  const key = await subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: Buffer.from("quanta-p2p"),
    info: Buffer.from(JSON.stringify(info)) }, material, { name: "AES-GCM", length: 256 }, false, ["decrypt"]);
  const bytes = Buffer.from(sealed, "base64url");
  const iv = Buffer.alloc(12);
  iv.writeBigUInt64BE(BigInt(seq), 4);
  assert.deepEqual(bytes.subarray(0, 12), iv);
  const additionalData = Buffer.from(JSON.stringify([...info, seq, kind]));
  const body = await subtle.decrypt({ name: "AES-GCM", iv, additionalData }, key, bytes.subarray(12));
  return { ...header, ...JSON.parse(Buffer.from(body).toString()) };
}
