import { test, expect } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Box } from "../src/providers/types.ts";
import { installAzure } from "../src/vm/azure.ts";
import { writeCredentials } from "../src/vm/runtime.ts";

test("private Azure login and GitHub rotation keep credentials out of Agent37 exec", async () => {
  const dir = mkdtempSync(join(tmpdir(), "azure-"));
  const file = join(dir, "input");
  const app = crypto.randomUUID();
  const env = { VMBRIDGE_MAYNARD_AZURE_CERT_FILE: file, VMBRIDGE_MAYNARD_AZURE_APP: app,
    VMBRIDGE_MAYNARD_AZURE_TENANT: crypto.randomUUID() };
  const token = crypto.randomUUID();
  const pem = "-----BEGIN PRIVATE KEY-----\n" + token.repeat(100) + "\n-----BEGIN CERTIFICATE-----";
  const previous = process.env.VMBRIDGE_AGENT37_SEAL_SIGNINS;
  let calls = 0, corrupt = false;
  const box = { provider: "agent37", run: async (cmd: string, opts?: {stdin?: string}) => {
    calls++;
    const payload = cmd + (opts?.stdin ?? "");
    expect(payload).not.toContain(token);
    expect(payload).not.toContain(Buffer.from(pem).toString("base64"));
    const local = cmd.replaceAll("/workspace/.vmbridge/node/bin/node", "node")
      .replaceAll("/run/vmbridge-input-", dir + "/input-")
      .replaceAll("/workspace/.vmbridge", dir).replaceAll("/usr/bin/az", dir + "/az")
      .replace("| bash -s", "| sed s@/workspace/.vmbridge@" + dir + "@g | bash -s");
    const input = opts?.stdin && corrupt ? "[]" : opts?.stdin;
    const result = spawnSync("bash", ["-c", local], { encoding: "utf8", input });
    return { ok: result.status === 0, stdout: result.stdout, stderr: result.stderr };
  } } as unknown as Box;
  try {
    await installAzure(box, {});
    await installAzure({provider:"instabox"} as unknown as Box, env);
    writeFileSync(file, pem, { mode: 0o644 });
    await expect(installAzure(box,env)).rejects.toThrow("private");
    chmodSync(file,0o600);
    expect(calls).toBe(0);
    writeFileSync(dir+"/az", `#!/bin/bash
if [ "$1" = login ]; then test -s "$8"; else echo ${app}; fi
`, {mode:0o700});
    await installAzure(box,env);
    expect(readFileSync(dir+"/azure/login.pem","utf8")).toBe(pem);
    process.env.VMBRIDGE_AGENT37_SEAL_SIGNINS = "1";
    await writeCredentials(box,{github:{token,login:"test",name:"Test",email:"test@example.org"}},"fixture");
    expect(readFileSync(dir+"/git-credentials","utf8")).toContain(token);
    corrupt=true;
    await expect(installAzure(box,env)).rejects.toThrow("Encrypted guest setup failed");
    expect(readdirSync(dir).filter(n=>n.startsWith("input-"))).toEqual([]);
  } finally {
    if (previous === undefined) delete process.env.VMBRIDGE_AGENT37_SEAL_SIGNINS;
    else process.env.VMBRIDGE_AGENT37_SEAL_SIGNINS=previous;
    rmSync(dir, {recursive:true,force:true});
  }
}, 30000);
