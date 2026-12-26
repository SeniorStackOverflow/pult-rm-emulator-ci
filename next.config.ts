import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  serverExternalPackages: ["@electric-sql/pglite", "pg"],
  experimental: {
    middlewareClientMaxBodySize: "512mb",
  },
  outputFileTracingIncludes: {
    "/*": ["./src/panel/app.html"],
  },
};

export default nextConfig;
