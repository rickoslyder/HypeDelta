import type { NextConfig } from "next";
import path from "path";

const nextConfig: NextConfig = {
  output: "standalone",

  // Allow pg and other Node.js modules in server components
  serverExternalPackages: ["pg"],

  // Turbopack configuration (Next.js 16+):
  // Relative resolveAlias paths with monorepo root so Turbopack bundles @hypedelta/* cleanly.
  turbopack: {
    root: path.resolve(__dirname, "../.."),
    resolveAlias: {
      "@hypedelta/core": "../../src/core/index.ts",
      "@hypedelta/types": "../../src/types.ts",
      "@hypedelta/storage": "../../src/storage.ts",
    },
  },

  // Webpack config for resolving backend types (fallback for production builds)
  webpack: (config) => {
    config.resolve.alias = {
      ...config.resolve.alias,
      "@hypedelta/core": path.resolve(__dirname, "../../src/core/index.ts"),
      "@hypedelta/types": path.resolve(__dirname, "../../src/types.ts"),
      "@hypedelta/storage": path.resolve(__dirname, "../../src/storage.ts"),
    };
    return config;
  },
};

export default nextConfig;
