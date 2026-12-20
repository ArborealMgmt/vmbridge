import { readFileSync } from "node:fs";
import type { ProviderId, VmSize } from "@vmbridge/contracts";
import { githubHeaders } from "../github.ts";
import type { Box } from "../providers/index.ts";
import type { ProjectRow } from "../store.ts";
import { check, quote } from "./runtime.ts";

export const maynardRoot = "/home/node/MaynardApp";
const remote = "https://github.com/ArborealMgmt/MaynardApp.git";

// Opt in on Ben's private field bridge only. Other refs need the ordinary clone path.
export function maynardPointer(project: Pick<ProjectRow, "url" | "branch"> | undefined, provider: ProviderId, size: VmSize) {
  if (provider !== "agent37" || size !== "4x8" || !project || (project.branch && project.branch !== "main")) return;
  if (!/^https:\/\/github\.com\/ArborealMgmt\/MaynardApp(?:\.git)?\/?$/i.test(project.url)) return;
  return process.env.VMBRIDGE_MAYNARD_IMAGE_STATE || undefined;
}

export interface PrivateImage {
  current: string;
  revision: string;
}

// A private snapshot must never enter the shared base cache or its retirement queue.
export async function currentImage(path: string, token?: string, signal?: AbortSignal): Promise<PrivateImage> {
  if (!token) throw new Error("Connect GitHub in VM Bridge with read access to ArborealMgmt/MaynardApp.");
  let image: PrivateImage;
  try {
    image = JSON.parse(readFileSync(path, "utf8"));
    if (typeof image.current !== "string" || !/^[a-z0-9]{1,63}$/i.test(image.current) ||
        typeof image.revision !== "string" || !/^[0-9a-f]{40}$/.test(image.revision)) throw new Error();
  } catch {
    throw new Error("The current MaynardApp image record is unavailable or invalid. Check the last nightly build.");
  }
  // Check Contents access before restoring source. A repository's metadata alone is insufficient.
  const timeout = AbortSignal.timeout(15_000);
  const response = await fetch(`https://api.github.com/repos/ArborealMgmt/MaynardApp/git/commits/${image.revision}`, {
    headers: githubHeaders(token), redirect: "error", signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
  });
  if (!response.ok || (await response.json() as { sha?: string }).sha !== image.revision) {
    throw new Error("GitHub could not verify access to the MaynardApp image revision. Check the bridge GitHub connection.");
  }
  return { current: image.current, revision: image.revision };
}

// Run exactly once, before prepareVm writes any sign-ins. Never reset an existing thread on wake.
export async function prepareMaynard(box: Box, image: PrivateImage) {
  await check(box, `set -e
bash /opt/maynard-image/verify.sh
test "$(maynard git rev-parse HEAD)" = ${image.revision}
maynard git remote add -t main origin ${remote}
maynard git remote set-head origin main
maynard git switch main
maynard git branch --set-upstream-to=origin/main main
git config --global --add safe.directory ${maynardRoot}
git -C ${maynardRoot} status --porcelain`, "Checking the MaynardApp checkout", 180_000);

  // Only on verified fresh restores, before parallel dev can create the default files.
  const email = process.env.VMBRIDGE_MAYNARD_DEV_EMAIL;
  if (email) {
    if (!/^[a-z0-9._+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(email)) throw Error("Invalid development staff email");
    const configure = `const fs = require("node:fs");
const source = fs.readFileSync(".env.development.example", "utf8");
if (source.match(/^DEFAULT_STAFF_EMAIL=/gm)?.length !== 1) throw Error("Missing development staff setting");
fs.writeFileSync(".env.development", source.replace(/^DEFAULT_STAFF_EMAIL=.*$/m, "DEFAULT_STAFF_EMAIL=" + process.argv[1]), { flag: "wx", mode: 0o600 });`;
    await check(box, `maynard node -e ${quote(configure)} ${quote(email)}`, "Setting development staff identity");
  }

  const file = process.env.VMBRIDGE_MAYNARD_NEON_KEY_FILE;
  if (!file) return;
  const key = readFileSync(file, "utf8").trim();
  if (!key) throw new Error("The MaynardApp Neon key file is empty.");
  await check(box, "install -d -o root -g node -m 750 /etc/maynard", "Preparing Neon");
  const path = "/etc/maynard/neon-api-key";
  await box.files.write(path, key + "\n", { mode: 0o600 });
  await check(box, `chown root:node ${path} && chmod 640 ${path}`, "Installing the Neon key");
}
