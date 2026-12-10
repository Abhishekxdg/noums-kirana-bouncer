// Single-command runner:
//   1. Starts the isolated sandbox MCP servers (logistics, payments, comms)
//   2. Exposes them via cloudflared quick-tunnel (unless SANDBOX_PUBLIC_URL is already set)
//      so hosted Forkbase can call them over HTTPS through its MCP tool gateway
//   3. Runs idempotent hosted Forkbase setup (migration, seed, Groq + MCP connections, tool pinning, policy)
//   4. Starts the Support Ops Agent web app on http://127.0.0.1:3000

import "dotenv/config";
import { spawn, type ChildProcess } from "node:child_process";
import { setup } from "../forkbase/setup.ts";

const SANDBOX_PORT = Number(process.env.SANDBOX_PORT ?? 4100);
const children: ChildProcess[] = [];

function shutdown() {
  for (const c of children) {
    try { c.kill("SIGTERM"); } catch {}
  }
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

function spawnTsx(script: string, label: string): ChildProcess {
  const child = spawn("npx", ["tsx", script], { stdio: "inherit", env: process.env });
  child.on("exit", (code) => {
    if (code && code !== 0) {
      console.error(`[${label}] exited with code ${code}`);
      shutdown();
    }
  });
  children.push(child);
  return child;
}

async function waitHealth(url: string, ms = 15_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      const r = await fetch(url);
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

function startTunnel(port: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const cf = spawn("cloudflared", ["tunnel", "--url", `http://127.0.0.1:${port}`, "--no-autoupdate"], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    children.push(cf);
    let settled = false;
    const timeout = setTimeout(() => {
      if (!settled) { settled = true; reject(new Error("cloudflared tunnel URL timed out after 30s")); }
    }, 30_000);

    const onChunk = (buf: Buffer) => {
      const text = buf.toString("utf8");
      const m = text.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
      if (m && !settled) {
        settled = true;
        clearTimeout(timeout);
        console.log(`[tunnel] ${m[0]} -> http://127.0.0.1:${port}`);
        resolve(m[0]);
      }
    };
    cf.stdout.on("data", onChunk);
    cf.stderr.on("data", onChunk);
    cf.on("error", (err) => {
      if (!settled) { settled = true; clearTimeout(timeout); reject(err); }
    });
    cf.on("exit", (code) => {
      if (!settled) { settled = true; clearTimeout(timeout); reject(new Error(`cloudflared exited (${code})`)); }
    });
  });
}

async function main() {
  spawnTsx("src/sandbox/server.ts", "sandbox");
  await waitHealth(`http://127.0.0.1:${SANDBOX_PORT}/health`);

  let sandboxUrl = process.env.SANDBOX_PUBLIC_URL;
  const isLocalForkbase = /^https?:\/\/(127\.0\.0\.1|localhost)(:|\/|$)/i.test(process.env.FORKBASE_URL ?? "");
  if (!sandboxUrl) {
    if (isLocalForkbase) {
      sandboxUrl = `http://127.0.0.1:${SANDBOX_PORT}`;
    } else {
      sandboxUrl = await startTunnel(SANDBOX_PORT);
      // Give Cloudflare edge DNS a moment to propagate before Forkbase tests/syncs the MCP connections.
      await new Promise((r) => setTimeout(r, 3000));
    }
  }

  const reset = process.argv.includes("--reset");
  await setup({ reset, sandboxUrl });

  spawnTsx("src/app/server.ts", "app");
}

main().catch((e) => {
  console.error(`[start] ${e.message}`);
  shutdown();
});
