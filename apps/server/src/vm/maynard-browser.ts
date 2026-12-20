import type { Box } from "../providers/index.ts";
import { quote, runProgram, t3DataDir } from "./runtime.ts";

// T3 0.1.17 PreviewBrowser.ts, linux64. Keep the browser and its entire runtime outside
// the private bridge directory. Never give the browser user access to the agent's home.
const version = "158.0.8127.88";
const digest = "63401333cc587645bfaeea7f0c90958b327d249251e23954a47f30112ca23d5b";
const directory = `/opt/maynard-chrome-${version}`;
const executable = `${directory}/chrome-headless-shell`;
const user = "maynard-browser";

export const browserLayer = `(
set -euo pipefail
if ! id ${user} >/dev/null 2>&1; then
  useradd --system --user-group --create-home --home-dir /var/lib/${user} --shell /usr/sbin/nologin ${user}
fi
test "$(id -u ${user})" != 0
test "$(getent passwd ${user} | cut -d: -f6)" = /var/lib/${user}
test "$(id -Gn ${user})" = ${user}
if ! test -x ${executable}; then
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -qq
  apt-get install -qq -y --no-install-recommends unzip libnss3 libglib2.0-0 libatk1.0-0 libatk-bridge2.0-0 libatspi2.0-0 libdbus-1-3 libx11-6 libxcb1 libxcomposite1 libxdamage1 libxext6 libxfixes3 libxrandr2 libxkbcommon0 libgbm1 libasound2 libexpat1 libcairo2 libpango-1.0-0 fonts-liberation fontconfig
  tmp=$(mktemp -d /opt/.maynard-browser.XXXXXXXX)
  trap 'rm -rf "$tmp"' EXIT
  curl -fsSL --max-time 150 --retry 2 https://storage.googleapis.com/chrome-for-testing-public/${version}/linux64/chrome-headless-shell-linux64.zip -o "$tmp/browser.zip"
  echo "${digest}  $tmp/browser.zip" | sha256sum -c -
  (umask 022; unzip -q "$tmp/browser.zip" -d "$tmp")
  mv -T "$tmp/chrome-headless-shell-linux64" ${directory}
  apt-get clean
fi
test -x ${executable}
) >&2`;

// Keep Playwright's existing pipe. The root-only T3 profile and transient Playwright
// directories are inaccessible after dropping privileges, so each launch gets a clean profile.
export const browserLauncher = `#!/bin/bash
# VM Bridge private MaynardApp browser
set -eu
cd /
exec /usr/bin/setpriv --reuid=${user} --regid=${user} --clear-groups --no-new-privs \\
  /usr/bin/env -i HOME=/var/lib/${user} USER=${user} PATH=/usr/bin:/bin LANG=C.UTF-8 \\
  /usr/bin/python3 -I -c '
import os, subprocess, sys, tempfile
if os.getuid() == 0 or "--no-sandbox" in sys.argv: sys.exit(1)
with tempfile.TemporaryDirectory() as profile:
    args = [x for x in sys.argv[1:] if not x.startswith("--user-data-dir=")]
    pipes = (3, 4) if "--remote-debugging-pipe" in args else ()
    sys.exit(subprocess.call(["${executable}", "--user-data-dir=" + profile, *args], pass_fds=pipes))
' "$@"
`;

export async function installBrowser(box: Box) {
  const path = `${t3DataDir}/tools/chrome-headless-shell/linux64/${version}`;
  await runProgram(box, `${browserLayer}
umask 077
mkdir -p ${path}
temp=$(mktemp ${path}/.launcher.XXXXXXXX)
printf '%s' ${quote(browserLauncher)} >"$temp"
chmod 700 "$temp"
mv -fT "$temp" ${path}/chrome-headless-shell`, "Preparing sandboxed T3 Preview", 360_000);
}
