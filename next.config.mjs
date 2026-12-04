import path from "node:path";
import { fileURLToPath } from "node:url";
import withSerwistInit from "@serwist/next";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/** @type {import('next').NextConfig} */
const nextConfig = {
  images: {
    // On Cloudflare, Next.js image optimization only works through Cloudflare
    // Images (a paid product). miTi uses `next/image` solely for the static
    // top-bar logo, so serve images untouched instead of wiring that up.
    unoptimized: true,
  },
  webpack: (config) => {
    config.resolve.alias = {
      ...config.resolve.alias,
      "@": path.resolve(__dirname, "src"),
      // tseep's default EventEmitter compiles listener dispatch with eval(),
      // which Cloudflare Workers forbid ("Code generation from strings
      // disallowed"). NDK uses tseep as its event emitter, so on Workers every
      // server-side relay fetch failed (ICS, OG data, dynamic metadata). tseep
      // ships an eval-free drop-in with the same API — use it everywhere (it
      // also sidesteps strict-CSP surprises in the browser).
      "tseep$": path.resolve(__dirname, "node_modules/tseep/lib/ee-safe.js"),
    };
    return config;
  },
};

const withSerwist = withSerwistInit({
  swSrc: "src/app/sw.ts",
  swDest: "public/sw.js",
  // The service worker only makes sense for the deployed app; skipping it in
  // dev keeps HMR fast and avoids stale-cache surprises while iterating.
  disable: process.env.NODE_ENV === "development",
});

export default withSerwist(nextConfig);
