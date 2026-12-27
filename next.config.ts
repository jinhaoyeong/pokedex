import type { NextConfig } from "next";

const OFFICIAL_JP_DATA_FILES = [
  "./data/official-japanese-set-supplements.json",
  "./data/official-japanese-browse-seed.json",
];

const nextConfig: NextConfig = {
  reactStrictMode: true,
  output: "standalone",
  // Tells the card search whether its saved copy is older than this version of the site.
  env: { SITE_BUILT_AT: String(Date.now()) },
  experimental: {
    // Default dynamic staleTime is 0, so tab switches refetch RSC every time.
    // Reuse the last payload long enough for Home/Dex/Binder/Settings to feel
    // instant; a new search URL is still a new cache entry.
    staleTimes: {
      dynamic: 30,
      static: 180,
    },
    optimizePackageImports: ["@clerk/nextjs"],
  },
  serverExternalPackages: ["better-sqlite3", "@huggingface/transformers", "onnxruntime-node"],
  // Test photos, which would otherwise make up half of what a server loads to start.
  outputFileTracingExcludes: { "/*": ["./data/scan-fixtures/**"] },
  outputFileTracingIncludes: {
    // Include the scan visual index globally so serverless/cold routes never
    // miss the 25k-card hash catalog (App Router tracing can miss route-only
    // includes depending on entry shape).
    "/*": [
      "./data/pokemon-names.sqlite",
      "./data/pokemon-sets.sqlite",
      "./data/pokemon-sets-seed.json",
      "./data/scan-visual-index.sqlite",
      "./data/scan-visual-hashes.json.gz",
      ...OFFICIAL_JP_DATA_FILES,
    ],
    "/api/search-sets": [
      "./data/pokemon-sets.sqlite",
      "./data/pokemon-sets-seed.json",
      ...OFFICIAL_JP_DATA_FILES,
    ],
    "/api/bootstrap": [
      "./data/pokemon-sets.sqlite",
      "./data/pokemon-sets-seed.json",
      "./data/pokemon-names.sqlite",
      ...OFFICIAL_JP_DATA_FILES,
    ],
    "/api/todays-picks": [
      "./data/pokemon-sets.sqlite",
      "./data/pokemon-sets-seed.json",
      "./data/pokemon-names.sqlite",
      ...OFFICIAL_JP_DATA_FILES,
    ],
    "/api/live-search": [
      "./data/pokemon-sets.sqlite",
      "./data/pokemon-sets-seed.json",
      "./data/pokemon-names.sqlite",
      ...OFFICIAL_JP_DATA_FILES,
    ],
    "/search": [
      "./data/pokemon-sets.sqlite",
      "./data/pokemon-sets-seed.json",
      "./data/pokemon-names.sqlite",
      ...OFFICIAL_JP_DATA_FILES,
    ],
    "/api/visual-search": [
      "./data/scan-visual-index.sqlite",
      "./data/scan-visual-hashes.json.gz",
    ],
  },
  turbopack: {
    root: __dirname,
  },
  images: {
    // Marquee uses quality={75}; Next.js 16 only emits configured qualities.
    qualities: [60, 75],
    remotePatterns: [
      {
        protocol: "https",
        hostname: "images.pokemontcg.io",
      },
      {
        protocol: "https",
        hostname: "tcgplayer-cdn.tcgplayer.com",
      },
      {
        protocol: "https",
        hostname: "images.scrydex.com",
      },
      {
        protocol: "https",
        hostname: "assets.tcgdex.net",
      },
      {
        protocol: "https",
        hostname: "tcgdex.net",
      },
      {
        protocol: "https",
        hostname: "**.tcgdex.net",
      },
      {
        protocol: "https",
        hostname: "www.pokemon-card.com",
      },
      {
        protocol: "https",
        hostname: "storage.googleapis.com",
      },
      {
        protocol: "https",
        hostname: "serebii.net",
      },
      {
        protocol: "https",
        hostname: "www.serebii.net",
      },
      {
        protocol: "https",
        hostname: "archives.bulbagarden.net",
      },
      {
        protocol: "https",
        hostname: "cdn2.bulbagarden.net",
      },
    ],
  },
};

export default nextConfig;
