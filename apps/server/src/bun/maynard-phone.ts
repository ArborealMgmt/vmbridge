import { chmodSync, rmSync } from "node:fs";
import type { Hub } from "../gateway/hub.ts";
import type { Backend } from "../vm/backend.ts";
import { maynardPointer, maynardRoot } from "../vm/maynard.ts";
import { peerRequestBytes } from "../vm/peer-agent.ts";
import { peerChannel, type PeerFetch } from "./peer-channel.ts";

const cookie = "__Host-maynard-vm";

// Only Tailscale Serve can supply the login header on this private Unix socket.
// No routes on the dashboard, public tunnels, or the Agent37 provider network.
export function phoneRequest(request: Request, origin: string, owner: string) {
  const headers = request.headers;
  const url = new URL(request.url);
  // Serve rewrites Host for a Unix backend and overwrites X-Forwarded-Host
  // with the original authority. Only trust this on the private Serve socket.
  if (!owner || headers.get("tailscale-user-login") !== owner || headers.has("tailscale-funnel-request") ||
      headers.get("host") !== "localhost" || headers.get("x-forwarded-host") !== new URL(origin).host ||
      (headers.has("origin") && headers.get("origin") !== origin) ||
      (!["GET", "HEAD"].includes(request.method) && headers.get("origin") !== origin) ||
      headers.has("upgrade") || url.pathname.startsWith("//")) return;
  const selection = /^\/_maynard\/([a-f0-9]{12})$/.exec(url.pathname);
  if (selection && request.method === "GET") return { id: selection[1]!, select: true };
  if (headers.get("sec-fetch-mode") !== "navigate" && headers.has("sec-fetch-site") && !["same-origin", "none"].includes(headers.get("sec-fetch-site")!)) return;
  const id = headers.get("cookie")?.split(/;\s*/).find(entry => entry.startsWith(cookie + "="))?.slice(cookie.length + 1);
  if (id && /^[a-f0-9]{12}$/.test(id)) return { id, select: false };
}

export function serveMaynard(hub: Hub) {
  const { VMBRIDGE_MAYNARD_PHONE_ORIGIN: origin, VMBRIDGE_MAYNARD_PHONE_LOGIN: owner,
    VMBRIDGE_MAYNARD_PHONE_SOCKET: unix } = process.env;
  if (!origin || !owner || !unix) return;
  if (!/^https:\/\/[a-z0-9.-]+\.ts\.net:32671$/.test(origin)) throw Error("Invalid MaynardApp tailnet origin");
  const channels = new Map<string, { backend: Backend; lifetime: AbortController; ready: Promise<PeerFetch> }>();
  const offline = (id: string) => channels.get(id)?.lifetime.abort();
  hub.on("offline", offline);
  rmSync(unix, { force: true });
  // Unix sockets ignore listener.timeout(req, ...). A cold wake can exceed the 10s default.
  // @ts-expect-error Bun 1.4 supports idleTimeout on Unix sockets but its UnixServeOptions omits it.
  const server = Bun.serve({
    unix, idleTimeout: 120, maxRequestBodySize: peerRequestBytes,
    async fetch(req) {
      const route = phoneRequest(req, origin, owner);
      if (!route) return new Response("Private MaynardApp link required.", { status: 403 });
      const { id } = route;
      const vm = hub.store.vm(id);
      const project = vm?.privateProjectId && hub.store.project(vm.privateProjectId);
      if (!vm || vm.state === "gone" || !project || !maynardPointer(project, vm.provider, vm.size) ||
          !project.vms.some(entry => entry.vmId === id && entry.checkoutPath === maynardRoot)) {
        return new Response("This sandbox is unavailable.", { status: 404 });
      }
      if (route.select) return new Response(null, { status: 303, headers: {
        location: "/", "cache-control": "no-store", "referrer-policy": "no-referrer",
        "set-cookie": `${cookie}=${id}; Secure; HttpOnly; SameSite=Lax; Path=/`,
      } });
      // Vite polls here on websocket loss. The phone route is HTTP only.
      if (req.headers.get("accept") === "text/x-vite-ping") return new Response(null, { status: 503 });
      const release = hub.fleet.lease(id);
      try {
        const backend = await hub.fleet.ensure(id, req.signal);
        const box = hub.fleet.box(id);
        if (!box) throw Error();
        let channel = channels.get(id);
        if (channel?.backend !== backend) {
          offline(id);
          const lifetime = new AbortController();
          const ready = peerChannel(box, backend, { maynard: true }, lifetime);
          lifetime.signal.addEventListener("abort", () => channels.delete(id), { once: true });
          channel = { backend, ready, lifetime };
          channels.set(id, channel);
          ready.catch(() => lifetime.abort());
        }
        const url = new URL(req.url);
        const headers = new Headers();
        for (const key of ["accept", "content-type", "x-sveltekit-invalidated", "x-sveltekit-action"]) {
          if (req.headers.has(key)) headers.set(key, req.headers.get(key)!);
        }
        const response = await (await channel.ready)(url.pathname + url.search, req.method, headers,
          req.body ? await req.arrayBuffer() : undefined, req.signal);
        // A guest must never be able to set cookies on cena, or receive its credentials.
        const out = new Headers({ "cache-control": "no-store", "referrer-policy": "no-referrer",
          "content-security-policy": "frame-ancestors 'none'; worker-src 'none'; connect-src 'self'", "x-content-type-options": "nosniff" });
        for (const key of ["content-type", "content-disposition", "location"]) {
          const value = response.headers.get(key);
          if (value && (key !== "location" || /^\/(?![\/\\])/.test(value))) out.set(key, value);
        }
        return new Response(response.body, { status: response.status, headers: out });
      } catch {
        return new Response("MaynardApp is unavailable. Start pnpm dev at the project root and retry.", { status: 503 });
      } finally {
        release();
      }
    },
  });
  chmodSync(unix, 0o600);
  hub.once("close", () => {
    hub.off("offline", offline);
    for (const id of channels.keys()) offline(id);
    void server.stop(true);
  });
  return server;
}
