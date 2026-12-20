import { expect, test } from "bun:test";
import { browserLauncher, browserLayer, installBrowser } from "../src/vm/maynard-browser.ts";
import type { Box } from "../src/providers/types.ts";

test("private browser layer is credential-free and Chrome runs without the agent environment", () => {
  for (const text of [browserLayer, browserLauncher]) {
    expect(Bun.spawnSync(["bash", "-n", "-c", text]).exitCode).toBe(0);
    expect(text).not.toContain("NEON_API_KEY");
    expect(text).not.toContain("CLIPROXY_VM_KEY");
  }
  expect(browserLayer).toContain("sha256sum -c");
  expect(browserLayer).not.toContain("/workspace/.vmbridge/t3");
  expect(browserLauncher).toContain("--reuid=maynard-browser");
  expect(browserLauncher).toContain("--clear-groups --no-new-privs");
  expect(browserLauncher).toContain("env -i");
  expect(browserLauncher).toContain('"--no-sandbox" in sys.argv: sys.exit(1)');
  expect(browserLauncher).toContain("pass_fds=pipes");
});

test("only the managed T3 version directory gets the private launcher", async () => {
  let script = "";
  const box = { run: async (_: string, options: { stdin: string }) => {
    script = options.stdin;
    return { ok: true, stdout: "" };
  } } as unknown as Box;
  await installBrowser(box);
  expect(script).toContain("/workspace/.vmbridge/t3/tools/chrome-headless-shell/linux64/158.0.8127.88");
  expect(Bun.spawnSync(["bash", "-n", "-c", script]).exitCode).toBe(0);
});
