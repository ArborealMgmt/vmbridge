import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import type { Box } from "../providers/types.ts";
import { root, quote } from "./runtime.ts";
import { sealedInput } from "./sealed.ts";

const guid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

// Only the private-project connect path calls this. Azure CLI needs the certificate
// for renewal, so keep it under the root-only bridge directory across pauses.
export async function installAzure(box: Box, env = process.env) {
  const file = env.VMBRIDGE_MAYNARD_AZURE_CERT_FILE;
  if (box.provider !== "agent37" || !file) return;
  const app = env.VMBRIDGE_MAYNARD_AZURE_APP;
  const tenant = env.VMBRIDGE_MAYNARD_AZURE_TENANT;
  if (!app || !tenant || !guid.test(app) || !guid.test(tenant)) throw Error("Invalid Azure identity");
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let pem: string;
  try {
    const s = fstatSync(fd);
    if (!s.isFile() || s.uid !== process.getuid?.() || s.nlink !== 1 || (s.mode & 0o077) || s.size > 16384)
      throw Error("Expected private Azure certificate");
    pem = readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
  if (!pem.includes("-----BEGIN PRIVATE KEY-----") || !pem.includes("-----BEGIN CERTIFICATE-----"))
    throw Error("Invalid Azure certificate");
  const login = `set -eu
dir=${root}/azure
install -d -m 700 "$dir"
tmp=$(mktemp "$dir/cert.XXXXXXXX")
trap 'rm -f "$tmp"' EXIT
cat > "$tmp"
test -s "$tmp"
mv -fT "$tmp" "$dir/login.pem"
/usr/bin/az login --service-principal --username ${app} --tenant ${tenant} --certificate "$dir/login.pem" --only-show-errors --output none
test "$(/usr/bin/az account show --query user.name -o tsv)" = ${app}`;
  await sealedInput(box, root + "/node/bin/node", pem, "bash -c " + quote(login), 45_000);
}
