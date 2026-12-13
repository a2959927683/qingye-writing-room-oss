import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
const raw = readFileSync("package-lock.json", "utf8").replaceAll("\r\n","\n");
const lock = JSON.parse(raw);
for (const [name,x] of Object.entries(lock.packages)) {
  if (!name) continue;
  if (!name.startsWith("node_modules/") || name.includes("..") || !x.integrity?.startsWith("sha512-")
    || !x.resolved?.startsWith("https://registry.npmjs.org/")) throw new Error("Unpinned dependency: "+name);
}
console.log("npm lock (LF) SHA256:",createHash("sha256").update(raw).digest("hex"));
