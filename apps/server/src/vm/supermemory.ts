import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import type { Box } from "../providers/types.ts";
import { quote } from "./runtime.ts";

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
  // Agent37 stages command stdin under /tmp. Use a private file instead, and
  // unlink it immediately after opening, before the first network request.
  const input = "/root/.vmbridge-memory-" + crypto.randomUUID();
  try {
    await box.files.write(input, key + "\n", { mode: 0o600 });
    const result = await box.run(`set -eu; umask 077; exec <${input}; rm -f ${input}
exec python3 -I -B -c ${quote(script)} apply bridge --namespace ${quote(namespace)} --migrate`,
      { timeoutMs: 40_000 });
    if (!result.ok) throw Error("Personal memory installation failed");
  } catch {
    await box.run("rm -f " + input, { timeoutMs: 5000 }).catch(() => {});
    throw Error("Personal memory installation failed");
  }
}
