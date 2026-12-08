import { defineConfig } from "astro/config";
import cloudflare from "@astrojs/cloudflare";

export default defineConfig({
  output: "server",
  adapter: cloudflare(),
  site: "https://v3.nukavsevmeste.org",
  build: { format: "directory" },
  security: { checkOrigin: true },
});
