# VM Bridge

![VM Bridge: T3 Code and OpenCode agents on cloud VMs](docs/social-preview.png)

VM Bridge runs your [T3 Code](https://github.com/pingdotgg/t3code) and
[OpenCode](https://opencode.ai) agents on cloud VMs. Repositories share VMs, idle VMs sleep, and
they wake when you send a message. It's free and open source, and you only pay your cloud provider.

Docs: [vmbridge.ordinity.com/docs](https://vmbridge.ordinity.com/docs)

## Features

- Works with boxd, Instabox, Daytona, Boat, Railway, E2B, Freestyle, Superserve, Kubi, Vast.ai and
  Agent37, several at once.
- VMs sleep when idle and wake when you send a message, so you only pay for what runs.
- Repositories share VMs with room, and VM Bridge makes a new one only when none has room.
- One dashboard for providers, GitHub, agent sign-ins, devices and your VMs.
- Environment variables, skills and your `AGENTS.md` / `CLAUDE.md` reach every VM.
- Monthly spending budget with a warning at 80%.
- Secrets are encrypted at rest.
- Reach it over Tailscale, Cloudflare Tunnel or your local network, or deploy it to Cloudflare
  Workers.

## Install

macOS and Linux:

```sh
curl -fsSL https://raw.githubusercontent.com/vkpdeveloper/vmbridge/main/install.sh | sh
```

This installs `vmbridge` (and `vb` as a short name) in `~/.local/bin`. Run `vmbridge update` to
update.

Or run it on Cloudflare with no machine of your own:

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/vkpdeveloper/vmbridge)

See [docs/cloudflare.md](docs/cloudflare.md).

## Get started

1. Run `vmbridge` and open the setup link it prints.
2. Set a dashboard password, add a provider and sign in your agents.
3. Under **Settings**, **Devices**, create a pairing link and paste it into T3 Code as a remote
   environment. For OpenCode, run `vb opencode` in a repository instead.

## Commands

```
vmbridge [run] [--host <address>] [--port 3774]   Start in this terminal
vmbridge stop                                     Stop, including the background service
vmbridge update [--check]                         Install the latest release and restart
vmbridge service install [--host] [--port]        Run in the background at login
vmbridge service uninstall                        Remove the background service
vmbridge password                                 Set a new dashboard password
vmbridge opencode [--branch <name>]               Open OpenCode on a VM, in a new worktree
vmbridge opencode resume [<id>]                   Open a worktree again, picked from a list
vmbridge login <pairing link>                     Sign this terminal in to another VM Bridge
```

Data lives in `~/.vmbridge` (set `VMBRIDGE_HOME` to move it).

AWS, which uses EC2 instances you already have, is experimental: it shows under **Accounts** only when
VM Bridge starts with `--enable-aws-provider` (on `run` or `service install`) or with
`VMBRIDGE_ENABLE_AWS_PROVIDER=1` set. See [docs/PROVIDERS.md](docs/PROVIDERS.md).

## Starting MaynardApp on Agent37

A direct request such as “open a dev server” in a fresh private project root
starts dev during T3 setup. Other prompts, plan mode and separate worktrees
keep manual startup. Run `pnpm dev` at the prebuilt root to start or wait for
the same launcher. Use `maynard node /opt/maynard-image/health.cjs` to verify
the API and frontend. New private images include the pinned Antigravity CLI.
Connections to older images still install it when needed.

The optional Bun phone listener requires `VMBRIDGE_MAYNARD_PHONE_SOCKET` in a
private runtime directory, `VMBRIDGE_MAYNARD_PHONE_LOGIN` and a Tailscale HTTPS
origin on port 32671 in `VMBRIDGE_MAYNARD_PHONE_ORIGIN`. Use Tailscale Serve
directly on the Unix socket. It owns the identity header. Never expose this
listener through Funnel or another proxy. It can wake a private VM and reach
its prebuilt dev server through T3. Use the link in
`/workspace/.vmbridge/maynard-phone` while connected to Tailscale.
The most recently opened link selects the sandbox for that browser, across
tabs. Close old tabs before switching. Refresh manually to see code changes.
The HTTP relay supports requests up to 16 MiB and omits WebSockets.

T3 Preview opens the guest URL `http://127.0.0.1:32671`. T3 users and agents
can interact with the same tab. The independent phone link opens a separate
browser session. On private Agent37 VMs running T3 0.1.17, a launcher drops
Chrome to the dedicated `maynard-browser` account with an empty environment
apart from its home, user, PATH and locale. Playwright keeps its control pipe.
Every browser process gets a temporary profile, so logins and other browser
state may be lost when the browser closes. T3 or Chrome upgrades need a
matching reviewed version and digest. Browser installation failures are
reported in the bridge while terminal access remains available.

## Archiving private MaynardApp threads on Agent37

New dedicated sandboxes become eligible for cleanup seven days after the last
thread on the VM is archived. Until cleanup, unarchiving keeps the same sandbox.
After cleanup, the bridge keeps the saved conversation for reading. Start a
new thread for further work. The VM's processes and disk are gone, and its
slot is available again.

Push work before archiving. Save anything you need from ignored files and
outside Git separately. An hourly job briefly wakes eligible sleeping VMs,
checks every attached worktree for changes and verifies that local commits
are reachable from live GitHub branches or tags. It skips stashes, active
work, scheduled tasks, OpenCode VMs, incomplete history and failed checks.
After a failed check it waits a day to retry. Wakes can incur provider charges.
The job leaves older VMs, project registration VMs, other providers, Neon
branches and base images alone.

## OpenCode connections

Open a project's OpenCode address from the dashboard and sign in as `opencode` with the project
password. An authenticated `POST /api/pair` also creates a single-use code valid for five minutes.
Opening `/auth/connect/<code>` in a browser signs it in. An API client receives a session token instead.
Changing the project password revokes those sessions. Projects on one VM share the same OpenCode
server and filesystem. The project and worktree select the default directory.

On a shared hostname, the browser opens one project at a time at `/`. The dashboard stays at
`/dashboard`. For separate browser sessions, service workers and machine links that drop the project
path, set `VMBRIDGE_OPENCODE_DOMAIN` to a bare domain such as `oc.example.com` in the server
environment or Worker variables. Route `*.oc.example.com` to the bridge with wildcard DNS and TLS,
preserving the hostname and WebSocket upgrades. Use the new project addresses in the dashboard.

The bridge checks for active sessions, jobs and shells before idle sleep. It wakes the VM ahead of
scheduled OpenCode automations when the budget allows. Active event triggers keep the VM awake.

## More

- [Docs](https://vmbridge.ordinity.com/docs): shared VMs, sleep, skills, addresses, encryption and
  more
- [docs/PROVIDERS.md](docs/PROVIDERS.md): sizes and notes for each provider
- [docs/cloudflare.md](docs/cloudflare.md): running on Cloudflare Workers
- [docs/T3-COMPATIBILITY.md](docs/T3-COMPATIBILITY.md): which T3 Code methods and routes VM Bridge supports

## Sponsors and supporters

[![Greptile: The War on Bugs](https://www.greptile.com/badge.svg)](https://www.greptile.com/?utm_source=oss_badge&utm_medium=readme&utm_campaign=greptile_for_open_source)

## License

[MIT](LICENSE)
