import express, { type Express } from "express";
import fs from "fs";
import { type Server } from "http";
import { nanoid } from "nanoid";
import path from "path";
import { createServer as createViteServer } from "vite";
import viteConfig from "../../vite.config";
import { useBrotliPrecompression } from "./staticCompression";

export async function setupVite(app: Express, server: Server) {
  const serverOptions = {
    middlewareMode: true,
    hmr: { server },
    allowedHosts: true as const,
  };

  const vite = await createViteServer({
    ...viteConfig,
    configFile: false,
    server: serverOptions,
    appType: "custom",
  });

  app.use(vite.middlewares);
  app.use("*", async (req, res, next) => {
    const url = req.originalUrl;

    try {
      const clientTemplate = path.resolve(
        import.meta.dirname,
        "../..",
        "client",
        "index.html"
      );

      // always reload the index.html file from disk incase it changes
      let template = await fs.promises.readFile(clientTemplate, "utf-8");
      template = template.replace(
        `src="/src/main.tsx"`,
        `src="/src/main.tsx?v=${nanoid()}"`
      );
      const page = await vite.transformIndexHtml(url, template);
      res.status(200).set({ "Content-Type": "text/html" }).end(page);
    } catch (e) {
      vite.ssrFixStacktrace(e as Error);
      next(e);
    }
  });
}

/**
 * Serve a standalone Vite app (ui/platform-admin, ui/tenant-portal) mounted
 * at `urlPrefix`, built with a matching Vite `base` so its own asset URLs
 * already carry that prefix. Registered before the main client's catch-all
 * so its own SPA fallback (not the main client's index.html) wins for
 * unmatched paths under the prefix — client-side routing still works on
 * refresh/deep-link.
 */
function serveStaticApp(app: Express, urlPrefix: string, distPath: string) {
  if (!fs.existsSync(distPath)) {
    console.error(`Could not find the build directory: ${distPath}, make sure to build ${urlPrefix} first`);
    return;
  }
  useBrotliPrecompression(app, urlPrefix, distPath);
  app.use(urlPrefix, express.static(distPath));
  app.get(`${urlPrefix}*`, (_req, res) => {
    res.sendFile(path.resolve(distPath, "index.html"));
  });
}

/** Public marketing pages built into client/public/<slug>/index.html (scripts/public-pages/build.mjs). */
export const PUBLIC_PAGES = ["social-commerce", "merchants", "whatsapp", "storefronts", "shopping", "faq", "about"] as const;

export function serveStatic(app: Express) {
  const isDev = process.env.NODE_ENV === "development";
  const distRoot = isDev
    ? path.resolve(import.meta.dirname, "../..", "dist")
    : path.resolve(import.meta.dirname);

  serveStaticApp(app, "/platform-admin", path.resolve(distRoot, "platform-admin"));
  serveStaticApp(app, "/tenant-portal", path.resolve(distRoot, "tenant-portal"));

  const distPath = path.resolve(distRoot, "public");
  if (!fs.existsSync(distPath)) {
    console.error(
      `Could not find the build directory: ${distPath}, make sure to build the client first`
    );
  }

  // A browser must always be able to learn there's a new version. A cached worker keeps serving old pages.
  for (const file of ["sw.js", "registerSW.js"]) {
    app.get(`/${file}`, (_req, res) => {
      res.set("Cache-Control", "no-store");
      res.sendFile(path.resolve(distPath, file));
    });
  }

  // Public, crawlable pages (scripts/public-pages/build.mjs): served at their own address, no trailing-slash redirect. Registered before the
  // pre-compressed static middleware, which would otherwise serve /<slug>/ as a second copy of each page.
  for (const slug of PUBLIC_PAGES) {
    // Express routing isn't strict, so this also matches /<slug>/: send that to the canonical address.
    app.get(`/${slug}`, (req, res) =>
      req.path.endsWith("/") ? res.redirect(301, `/${slug}`) : res.sendFile(path.resolve(distPath, slug, "index.html")));
  }
  useBrotliPrecompression(app, "/", distPath);
  // Brand photos are heavy and rarely change, so let browsers and Cloudflare keep them.
  // To replace one, give the new file a new name, or old copies linger for up to 30 days.
  app.use("/images/oak", express.static(path.resolve(distPath, "images/oak"), { maxAge: "30d" }));
  app.use(express.static(distPath));

  // fall through to index.html if the file doesn't exist
  app.use("*", (_req, res) => {
    res.sendFile(path.resolve(distPath, "index.html"));
  });
}
