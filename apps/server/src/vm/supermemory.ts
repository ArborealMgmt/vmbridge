import { publicEncrypt } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import type { Box } from "../providers/types.ts";
import { quote, root } from "./runtime.ts";

// A personal capture key must never reach the shared fleet, builders, or dashboard settings.
export async function installMemory(box: Box, env = process.env, request: typeof fetch = fetch) {
  const path = env.VMBRIDGE_MAYNARD_MEMORY_KEY_FILE;
  if (!path || box.provider !== "agent37") return;
  const namespace = env.VMBRIDGE_MAYNARD_MEMORY_NAMESPACE;
  const helper = env.VMBRIDGE_MAYNARD_MEMORY_HELPER;
  if (!namespace || !/^dev_[a-z0-9-]+$/.test(namespace) || !helper) throw Error("Missing personal memory settings");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let key: string;
  try {
    const s = fstatSync(fd);
    if (!s.isFile() || s.uid !== process.getuid?.() || s.nlink !== 1 || (s.mode & 0o077) || s.size > 4096)
      throw Error("Expected a private personal memory key");
    key = readFileSync(fd, "utf8").trim();
  } finally {
    closeSync(fd);
  }
  if (!/^sm_[A-Za-z0-9_-]+$/.test(key)) throw Error("Invalid personal memory key");
  // Verify ownership here, before the guest sees any secret. The installer also
  // verifies the live MCP tool list and all three profiles without writing a memory.
  const response = await request("https://api.supermemory.ai/session", {
    headers: { Authorization: "Bearer " + key }, redirect: "error", signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) throw Error("Memory session rejected");
  const { org, scope } = await response.json() as {
    org?: { name?: string }; scope?: { type?: string; permission?: string; tags?: string[] };
  };
  if (org?.name !== "Arboreal" || scope?.type !== "scoped" || scope.permission !== "write" ||
      !Array.isArray(scope.tags) || scope.tags.length !== 1 || scope.tags[0] !== namespace)
    throw Error("Unexpected personal memory scope");
  const script = readFileSync(helper, "utf8");
  // Both Agent37 file uploads and command stdin are encoded in shell arguments.
  // Only send RSA-OAEP ciphertext. The guest's temporary private key stays in /run.
  const pathInGuest = "/run/vmbridge-memory-" + crypto.randomUUID();
  const node = root + "/node/bin/node";
  const generate = `
    const { publicKey, privateKey } = require("node:crypto").generateKeyPairSync("rsa", { modulusLength: 3072 });
    require("node:fs").writeFileSync(process.argv[1], privateKey.export({ type: "pkcs8", format: "pem" }),
      { flag: "wx", mode: 0o600 });
    process.stdout.write(publicKey.export({ type: "spki", format: "pem" }));`;
  const decrypt = `
    const fs = require("node:fs");
    const key = fs.readFileSync(process.argv[1]);
    fs.unlinkSync(process.argv[1]);
    process.stdout.write(require("node:crypto").privateDecrypt(
      { key, oaepHash: "sha256" }, Buffer.from(process.argv[2], "base64")));
  `;
  try {
    const pair = await box.run(`${node} -e ${quote(generate)} ${pathInGuest}`, { timeoutMs: 15_000 });
    if (!pair.ok) throw Error();
    const sealed = publicEncrypt({ key: pair.stdout, oaepHash: "sha256" }, Buffer.from(key)).toString("base64");
    const pipeline = `set -eo pipefail; umask 077
${node} -e ${quote(decrypt)} ${pathInGuest} ${quote(sealed)} |
python3 -I -B -c ${quote(script)} apply bridge --namespace ${quote(namespace)} --migrate`;
    const result = await box.run("bash -c " + quote(pipeline), { timeoutMs: 40_000 });
    if (!result.ok) throw Error();
  } catch {
    await box.run("rm -f " + pathInGuest, { timeoutMs: 5000 }).catch(() => {});
    throw Error("Personal memory installation failed");
  }
}
