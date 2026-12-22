import { cpSync, existsSync } from "node:fs";

const output = ".next/standalone";
if (!existsSync(`${output}/server.js`)) {
  console.error("Run npm run build before starting the production server.");
  process.exit(1);
}

cpSync(".next/static", `${output}/.next/static`, { recursive: true });
if (existsSync("public")) cpSync("public", `${output}/public`, { recursive: true });

process.env.HOSTNAME = process.env.BIND_HOST || "127.0.0.1";
await import(`../${output}/server.js`);
