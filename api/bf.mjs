// Vercel function: forwards the hosted app's chain queries to Demeter's
// Blockfrost-compatible API on preprod. The key stays server-side in the
// DEMETER_API_KEY environment variable; visitors never see it.
//
// /api/bf/<path>?<query>  →  https://<key>.cardano-preprod.blockfrost-m1.demeter.run/api/v0/<path>?<query>
// (vercel.json rewrites /api/bf/<path> to /api/bf?path=<path>.)

const ALLOWED = /^[A-Za-z0-9_\-/.]+$/;

async function forward(request) {
  const key = process.env.DEMETER_API_KEY;
  if (!key) return Response.json({ error: "DEMETER_API_KEY is not set" }, { status: 500 });

  const url = new URL(request.url);
  const path = url.searchParams.get("path") ?? "";
  if (!ALLOWED.test(path) || path.includes("..")) {
    return Response.json({ error: "bad path" }, { status: 400 });
  }
  url.searchParams.delete("path");
  const query = url.searchParams.toString();
  const target = `https://${key}.cardano-preprod.blockfrost-m1.demeter.run/api/v0/${path}${query ? `?${query}` : ""}`;

  const init = { method: request.method, headers: {} };
  const type = request.headers.get("content-type");
  if (type) init.headers["content-type"] = type;
  if (request.method !== "GET" && request.method !== "HEAD") {
    init.body = await request.arrayBuffer();
  }
  const upstream = await fetch(target, init);
  return new Response(upstream.body, {
    status: upstream.status,
    headers: {
      "content-type": upstream.headers.get("content-type") ?? "application/json",
      "cache-control": "no-store",
    },
  });
}

export const GET = forward;
export const POST = forward;
