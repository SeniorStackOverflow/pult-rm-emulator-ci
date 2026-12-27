import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  ...(process.env.PULT_STANDALONE === "1" ? { output: "standalone" as const } : {}),
  serverExternalPackages: ["@electric-sql/pglite", "pg"],
  experimental: {
    middlewareClientMaxBodySize: "512mb",
  },
  outputFileTracingIncludes: {
    "/*": ["./src/panel/app.html"],
  },
};

export default nextConfig;
