import { existsSync } from "node:fs";

if (!existsSync(new URL("./dist/index.html", import.meta.url))) {
  console.error("未找到前端构建，请先执行 npm run build。");
  process.exit(1);
}

process.env.NODE_ENV = "production";
await import("./server/src/index.ts");
