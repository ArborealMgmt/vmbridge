import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { wantsDev, pnpmLauncher } from "../src/vm/maynard-dev.ts";

test("only plain dev in the prebuilt root uses the Neon launcher", () => {
  const dir = mkdtempSync(join(tmpdir(), "maynard-dev-"));
  try {
    const app = join(dir, "app");
    mkdirSync(app);
    const script = pnpmLauncher
      .replace("/home/node/MaynardApp", app)
      .replaceAll("/workspace/.vmbridge/maynard-dev.lock", join(dir, "lock"))
      .replace("$EUID", "0")
      .replace("/usr/local/bin/maynard", join(dir, "maynard"))
      .replace("/workspace/.vmbridge/npm/bin/pnpm", join(dir, "pnpm"));
    for (const name of ["pnpm", "maynard"]) {
      writeFileSync(join(dir, name), '#!/bin/bash\nprintf "%s\\n" "${0##*/}" "$@"\n', { mode: 0o755 });
    }
    const run = (cwd: string, ...args: string[]) => {
      const result = Bun.spawnSync(["bash", "-c", script, "pnpm", ...args], { cwd });
      expect(result.exitCode).toBe(0);
      return result.stdout.toString().trim().split("\n");
    };
    const start = ["maynard", "bash", "/opt/maynard-image/local.sh", "neon"];
    expect(run(app, "dev")).toEqual(start);
    expect(run(app, "run", "dev")).toEqual(start);
    expect(run(dir, "dev")).toEqual(["pnpm", "dev"]);
    expect(run(app, "dev", "--local")).toEqual(["pnpm", "dev", "--local"]);
    expect(run(app, "exec", "a b")).toEqual(["pnpm", "exec", "a b"]);
    expect(run(app)).toEqual(["pnpm"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("early dev starts require an explicit whole request", () => {
  for (const text of ["Start a dev server for me", "open a dev server", "pnpm run dev", "Please run pnpm dev."]) {
    expect(wantsDev(text)).toBe(true);
    expect(wantsDev({ text })).toBe(true);
  }
  for (const text of [null, "Do not start a dev server", "debug pnpm dev", "pnpm dev --local", "pnpm dev; echo hi"]) {
    expect(wantsDev(text)).toBe(false);
  }
});
