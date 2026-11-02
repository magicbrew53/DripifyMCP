import { timingSafeEqual } from "node:crypto";
import { createMcpHandler } from "mcp-handler";
import { registerDripifyTools } from "@/lib/dripify-tools";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const handler = createMcpHandler(
  (server) => {
    registerDripifyTools(server as any);
  },
  {
    serverInfo: { name: "dripify-mcp", version: "0.1.0" },
    verboseLogs: process.env.MCP_VERBOSE === "true",
  },
);

function secretOk(given: string): boolean {
  const expected = process.env.MCP_PATH_SECRET ?? "";
  if (expected.length < 16) return false; // refuse to run with a weak or missing secret
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

type Ctx = { params: Promise<{ secret: string }> };

async function guarded(req: Request, ctx: Ctx): Promise<Response> {
  const { secret } = await ctx.params;
  if (!secretOk(secret)) return new Response("Not found", { status: 404 });
  const res = await handler(req);
  // Make the charset explicit so non-UTF-8-default clients (PowerShell 5.1, some curl displays) decode correctly.
  const ct = res.headers.get("content-type");
  if (ct && !/charset=/i.test(ct)) {
    const headers = new Headers(res.headers);
    headers.set("content-type", `${ct}; charset=utf-8`);
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  }
  return res;
}

export { guarded as GET, guarded as POST, guarded as DELETE };
