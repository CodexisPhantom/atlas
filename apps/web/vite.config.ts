import { sveltekit } from "@sveltejs/kit/vite";
import tailwindcss from "@tailwindcss/vite";
import { varlockVitePlugin } from "@varlock/vite-integration";
import adapter from "@sveltejs/adapter-static";
import evlog from "evlog/vite";
import { defineConfig } from "vite-plus";

export default defineConfig({
  // The server's CORS_ORIGIN and Better Auth trusted origin are http://localhost:5174.
  server: { port: 5174, strictPort: true },
  plugins: [
    varlockVitePlugin({ ssrInjectMode: "auto-load" }),
    tailwindcss(),
    sveltekit({
      compilerOptions: {
        // Force runes mode for the project, except for libraries. Can be removed in svelte 6.
        runes: ({ filename }) => (filename.includes("node_modules") ? undefined : true),
      },
      // adapter-static emits files Electrobun and Tauri can bundle directly.
      adapter: adapter({ pages: "build", assets: "build", fallback: "index.html" }),
    }),
    evlog({ service: "atlas-web" }),
  ],
});
