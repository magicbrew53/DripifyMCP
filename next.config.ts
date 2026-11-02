import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // The connector has no UI; keep the build minimal.
  reactStrictMode: true,
  poweredByHeader: false,
};

export default nextConfig;
