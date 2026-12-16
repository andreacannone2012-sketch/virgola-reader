import { cpSync, existsSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";

const require = createRequire(import.meta.url);
const packageBuildDirectory = dirname(require.resolve("pdfjs-dist"));
const pdfjsDirectory = resolve(packageBuildDirectory, "..");
const destination = resolve("public/pdfjs");
const resources = ["cmaps", "standard_fonts", "wasm", "iccs"];

mkdirSync(destination, { recursive: true });

for (const resource of resources) {
  const source = resolve(pdfjsDirectory, resource);
  if (!existsSync(source)) {
    throw new Error(`Required PDF.js resource directory is missing: ${source}`);
  }
  cpSync(source, resolve(destination, resource), { recursive: true });
}

console.log("PDF.js offline resources copied:", resources.join(", "));
