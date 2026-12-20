import { createCipheriv, publicEncrypt, randomBytes } from "node:crypto";
import type { Box } from "../providers/types.ts";

// Agent37 embeds stdin and uploads in command arguments. Send only authenticated
// ciphertext to the SDK. The one-use RSA key wraps a fresh AES key for large inputs.
export async function sealedInput(box: Box, node: string, data: string, consumer: string, timeoutMs: number, signal?: AbortSignal) {
  const path = "/run/vmbridge-input-" + crypto.randomUUID();
  const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
  const generate = `
    const { publicKey, privateKey } = require("node:crypto").generateKeyPairSync("rsa", { modulusLength: 3072 });
    require("node:fs").writeFileSync(process.argv[1], privateKey.export({ type: "pkcs8", format: "pem" }),
      { flag: "wx", mode: 0o600 });
    process.stdout.write(publicKey.export({ type: "spki", format: "pem" }));`;
  const decrypt = `
    const fs = require("node:fs"), crypto = require("node:crypto");
    const key = fs.readFileSync(process.argv[1]);
    fs.unlinkSync(process.argv[1]);
    const [wrapped, iv, tag, data] = JSON.parse(fs.readFileSync(0, "utf8")).map(v => Buffer.from(v,"base64"));
    const aes = crypto.privateDecrypt({ key, oaepHash: "sha256" }, wrapped);
    const decipher = crypto.createDecipheriv("aes-256-gcm", aes, iv);
    decipher.setAuthTag(tag);
    process.stdout.write(Buffer.concat([decipher.update(data), decipher.final()]));`;
  try {
    const pair = await box.run(`${node} -e ${quote(generate)} ${path}`, { timeoutMs: 15_000, signal });
    if (!pair.ok) throw Error();
    const aes = randomBytes(32);
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", aes, iv);
    const ciphertext = Buffer.concat([cipher.update(data, "utf8"), cipher.final()]);
    const wrapped = publicEncrypt({ key: pair.stdout, oaepHash: "sha256" }, aes);
    const stdin = JSON.stringify([wrapped, iv, cipher.getAuthTag(), ciphertext].map(b => b.toString("base64")));
    const pipeline = `set -eo pipefail; umask 077
${node} -e ${quote(decrypt)} ${path} | ${consumer}`;
    const result = await box.run("bash -c " + quote(pipeline), { stdin, timeoutMs, signal });
    if (!result.ok) throw Error();
    return result;
  } catch {
    await box.run("rm -f " + path, { timeoutMs: 5000 }).catch(() => {});
    signal?.throwIfAborted();
    throw Error("Encrypted guest setup failed");
  }
}
