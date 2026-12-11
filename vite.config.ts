import { jsxLocPlugin } from "@builder.io/vite-plugin-jsx-loc";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import fs from "node:fs";
import path from "node:path";
import { defineConfig, type Plugin, type ViteDevServer } from "vite";
import { VitePWA } from "vite-plugin-pwa";
import { vitePluginManusRuntime } from "vite-plugin-manus-runtime";

// vitePluginManusRuntime injects a ~360KB dev-preview overlay (bundles its
// own copy of React) as a blocking inline <body> script, with no
// production/build guard of its own. Root (/) was the only app that had it —
// tenant-portal/platform-admin's own vite configs never imported it — and
// was the only one showing the intermittent black-screen-on-load bug: the
// huge synchronous script was aborting the sibling module/modulepreload
// requests for the real app bundle. Dev-server only, never in a build.

// =============================================================================
// Manus Debug Collector - Vite Plugin
// Writes browser logs directly to files, trimmed when exceeding size limit
// =============================================================================

const PROJECT_ROOT = import.meta.dirname;
const LOG_DIR = path.join(PROJECT_ROOT, ".manus-logs");
const MAX_LOG_SIZE_BYTES = 1 * 1024 * 1024; // 1MB per log file
const TRIM_TARGET_BYTES = Math.floor(MAX_LOG_SIZE_BYTES * 0.6); // Trim to 60% to avoid constant re-trimming

type LogSource = "browserConsole" | "networkRequests" | "sessionReplay";

function ensureLogDir() {
  if (!fs.existsSync(LOG_DIR)) {
    fs.mkdirSync(LOG_DIR, { recursive: true });
  }
}

function trimLogFile(logPath: string, maxSize: number) {
  try {
    if (!fs.existsSync(logPath) || fs.statSync(logPath).size <= maxSize) {
      return;
    }

    const lines = fs.readFileSync(logPath, "utf-8").split("\n");
    const keptLines: string[] = [];
    let keptBytes = 0;

    // Keep newest lines (from end) that fit within 60% of maxSize
    const targetSize = TRIM_TARGET_BYTES;
    for (let i = lines.length - 1; i >= 0; i--) {
      const lineBytes = Buffer.byteLength(`${lines[i]}\n`, "utf-8");
      if (keptBytes + lineBytes > targetSize) break;
      keptLines.unshift(lines[i]);
      keptBytes += lineBytes;
    }

    fs.writeFileSync(logPath, keptLines.join("\n"), "utf-8");
  } catch {
    /* ignore trim errors */
  }
}

function writeToLogFile(source: LogSource, entries: unknown[]) {
  if (entries.length === 0) return;

  ensureLogDir();
  const logPath = path.join(LOG_DIR, `${source}.log`);

  // Format entries with timestamps
  const lines = entries.map((entry) => {
    const ts = new Date().toISOString();
    return `[${ts}] ${JSON.stringify(entry)}`;
  });

  // Append to log file
  fs.appendFileSync(logPath, `${lines.join("\n")}\n`, "utf-8");

  // Trim if exceeds max size
  trimLogFile(logPath, MAX_LOG_SIZE_BYTES);
}

/**
 * Vite plugin to collect browser debug logs
 * - POST /__manus__/logs: Browser sends logs, written directly to files
 * - Files: browserConsole.log, networkRequests.log, sessionReplay.log
 * - Auto-trimmed when exceeding 1MB (keeps newest entries)
 */
function vitePluginManusDebugCollector(): Plugin {
  return {
    name: "manus-debug-collector",

    transformIndexHtml(html) {
      if (process.env.NODE_ENV === "production") {
        return html;
      }
      return {
        html,
        tags: [
          {
            tag: "script",
            attrs: {
              src: "/__manus__/debug-collector.js",
              defer: true,
            },
            injectTo: "head",
          },
        ],
      };
    },

    configureServer(server: ViteDevServer) {
      // POST /__manus__/logs: Browser sends logs (written directly to files)
      server.middlewares.use("/__manus__/logs", (req, res, next) => {
        if (req.method !== "POST") {
          return next();
        }

        const handlePayload = (payload: any) => {
          // Write logs directly to files
          if (payload.consoleLogs?.length > 0) {
            writeToLogFile("browserConsole", payload.consoleLogs);
          }
          if (payload.networkRequests?.length > 0) {
            writeToLogFile("networkRequests", payload.networkRequests);
          }
          if (payload.sessionEvents?.length > 0) {
            writeToLogFile("sessionReplay", payload.sessionEvents);
          }

          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ success: true }));
        };

        const reqBody = (req as { body?: unknown }).body;
        if (reqBody && typeof reqBody === "object") {
          try {
            handlePayload(reqBody);
          } catch (e) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ success: false, error: String(e) }));
          }
          return;
        }

        let body = "";
        req.on("data", (chunk) => {
          body += chunk.toString();
        });

        req.on("end", () => {
          try {
            const payload = JSON.parse(body);
            handlePayload(payload);
          } catch (e) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ success: false, error: String(e) }));
          }
        });
      });
    },
  };
}

// === W48 perf (PERF-FE-1): PWA service worker via vite-plugin-pwa ===
// autoUpdate: new SW activates immediately once downloaded (pairs with the
// vite:preloadError reload guard in main.tsx). offline.html (in client/public)
// is the navigation fallback; static assets/icons/fonts are precached.
const pwaPlugin = VitePWA({
  registerType: "autoUpdate",
  injectRegister: false, // registered explicitly in client/src/main.tsx
  includeAssets: ["offline.html", "icons/*.png"],
  manifest: false, // client/public/manifest.json is served as-is
  workbox: {
    // SPA nav fallback MUST be the app shell, not offline.html — otherwise the
    // SW serves "You're Offline" for every client-side route even when online.
    // No page ever asks a waiting worker to take over, so without these an old one lingers until
    // every tab of the site is closed.
    skipWaiting: true,
    clientsClaim: true,
    navigateFallback: "/index.html",
    // The two other apps have their own pages under these paths. Without this the
    // shop app answers for them, and an admin gets the shop menu at /platform-admin/.
    navigateFallbackDenylist: [/^\/api\//, /^\/__manus__\//, /^\/shop(\/|$)/, /^\/store-preview(\/|$)/, /^\/platform-admin(\/|$)/, /^\/tenant-portal(\/|$)/],
    globPatterns: ["**/*.{js,css,html,png,svg,woff2}"],
    // Store fonts are for the shops that choose them, not worth every visitor's data up front.
    globIgnores: ["fonts/store/**"],
    // Self-hosted woff2 fonts + hashed assets are immutable: cache-first.
    runtimeCaching: [
      {
        urlPattern: /\/assets\/.*\.(?:woff2|js|css)$/,
        handler: "CacheFirst",
        options: {
          cacheName: "w48-static-assets",
          expiration: { maxEntries: 64, maxAgeSeconds: 30 * 24 * 60 * 60 },
        },
      },
      // === W55 pwa (MOB-5): offline runtime caching for SAFE READS ONLY ===
      // tRPC queries are GET /api/trpc/<proc>; ALL mutations (orders,
      // payments, escrow, wallet, evidence upload) are POST and can never
      // match this entry — money-moving writes are never cached or queued.
      // NetworkFirst with a short TTL: fresh data wins, cache is a 4s-timeout
      // offline fallback only. navigateFallbackDenylist above already keeps
      // /api/ out of the SPA fallback, so writes fail loudly offline.
      {
        urlPattern: /\/api\/trpc\/[\w.]+/,
        method: "GET",
        handler: "NetworkFirst",
        options: {
          cacheName: "w55-api-reads",
          networkTimeoutSeconds: 4,
          expiration: { maxEntries: 128, maxAgeSeconds: 5 * 60 },
        },
      },
    ],
  },
  devOptions: { enabled: false },
});

export default defineConfig(({ command }) => ({
  plugins: [
    react(),
    tailwindcss(),
    ...(command === "build" ? [] : [jsxLocPlugin()]),
    // vitePluginManusRuntime is dev-only tooling — never shipped to a production build.
    ...(command === "build" ? [] : [vitePluginManusRuntime()]),
    vitePluginManusDebugCollector(),
    pwaPlugin,
  ],
  resolve: {
    alias: {
      "@": path.resolve(import.meta.dirname, "client", "src"),
      "@shared": path.resolve(import.meta.dirname, "shared"),
      "@assets": path.resolve(import.meta.dirname, "attached_assets"),
    },
  },
  envDir: path.resolve(import.meta.dirname),
  root: path.resolve(import.meta.dirname, "client"),
  publicDir: path.resolve(import.meta.dirname, "client", "public"),
  build: {
    outDir: path.resolve(import.meta.dirname, "dist/public"),
    emptyOutDir: true,
    rollupOptions: {
      output: {
        // Split heavy vendor libs out of the app chunks: the map and chart
        // stacks are only fetched by routes that actually import them.
        manualChunks(id: string) {
          if (!id.includes("node_modules")) return undefined;
          if (id.includes("maplibre-gl") || id.includes("@maplibre")) return "vendor-map";
          if (id.includes("recharts") || id.includes("d3-")) return "vendor-charts";
          if (/node_modules\/(react|react-dom|scheduler|wouter)\//.test(id)) return "vendor-react";
          // === W48 perf (PERF-FE-8): shared vendor chunk for the shell-common
          // stack (queried on every page). Route-only deps stay in their route
          // chunks so the initial payload doesn't regress.
          if (
            /node_modules\/(@tanstack|@trpc|superjson|lucide-react|@radix-ui|sonner|clsx|tailwind-merge|class-variance-authority|date-fns)\//.test(id)
          ) {
            return "vendor";
          }
          return undefined;
        },
      },
    },
  },
  server: {
    host: true,
    allowedHosts: [
      ".manuspre.computer",
      ".manus.computer",
      ".manus-asia.computer",
      ".manuscomputer.ai",
      ".manusvm.computer",
      "localhost",
      "127.0.0.1",
    ],
    fs: {
      strict: true,
      deny: ["**/.*"],
    },
  },
}));
