// Local preview: serves public/ and the two API routes as Vercel would. `pnpm dev`, then open the URL.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { GET as info } from "./api/info.ts";
import { POST as check } from "./api/check.ts";
import { GET as market } from "./api/market.ts";

const PORT = Number(process.env.PORT || 3000);
const ROOT = join(import.meta.dirname, "public");
const TYPES: Record<string, string> = { ".html": "text/html; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".js": "text/javascript", ".css": "text/css" };

createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://${req.headers.host}`);
  let out: Response;
  if (url.pathname === "/api/info" && req.method === "GET") out = await info();
  else if (url.pathname === "/api/market" && req.method === "GET") out = await market();
  else if (url.pathname === "/api/check" && req.method === "POST") {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    out = await check(new Request(url, { method: "POST", headers: { "content-type": "application/json" }, body: Buffer.concat(chunks) }));
  } else {
    const path = normalize(join(ROOT, url.pathname === "/" ? "index.html" : url.pathname));
    if (!path.startsWith(ROOT)) out = new Response("not found", { status: 404 });
    else out = await readFile(path).then((b) => new Response(b, { headers: { "content-type": TYPES[extname(path)] ?? "application/octet-stream" } }), () => new Response("not found", { status: 404 }));
  }
  res.writeHead(out.status, Object.fromEntries(out.headers));
  res.end(Buffer.from(await out.arrayBuffer()));
}).listen(PORT, "127.0.0.1", () => console.log(`check page on http://127.0.0.1:${PORT}`));
