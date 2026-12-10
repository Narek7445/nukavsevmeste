import { defineMiddleware } from "astro:middleware";

export const onRequest = defineMiddleware((context, next) => {
  const hostname = context.url.hostname.toLowerCase();
  const isAdminHost = hostname === "admin.nukavsevmeste.org";

  if (
    isAdminHost &&
    (context.url.pathname === "/" ||
      context.url.pathname === "/admin" ||
      context.url.pathname === "/admin.html")
  ) {
    return Response.redirect(new URL("/admin/", context.url), 302);
  }

  const isPublicSite =
    hostname === "nukavsevmeste.org" ||
    hostname === "www.nukavsevmeste.org";
  const isLegacyAdminPath = /^\/admin(?:\/|$)/i.test(context.url.pathname);

  if (isPublicSite && isLegacyAdminPath) {
    return new Response("Not Found", {
      status: 404,
      headers: {
        "Cache-Control": "no-store",
        "Content-Type": "text/plain; charset=utf-8",
        "X-Robots-Tag": "noindex, nofollow",
      },
    });
  }

  return next();
});
