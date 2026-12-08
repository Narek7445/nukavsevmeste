import type { APIRoute } from "astro";
export const GET: APIRoute = () => new Response(
  "User-agent: *\nAllow: /\nDisallow: /admin/\nDisallow: /api/admin/\n\nSitemap: https://v3.nukavsevmeste.org/sitemap.xml\n",
  { headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "public, max-age=3600" } },
);