import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // exceljs and the Postgres driver are server-only and must never be bundled
  // into the client or an edge runtime. node:sqlite is a Node builtin and is
  // externalised automatically by the `node:` prefix.
  serverExternalPackages: ["exceljs", "pg"],
};

export default nextConfig;
