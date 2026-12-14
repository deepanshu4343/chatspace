"use strict";

const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const root = path.join(__dirname, "..");
const htmlFiles = fs.readdirSync(root).filter(name => name.endsWith(".html"));
let checked = 0;

for (const name of htmlFiles) {
  const filename = path.join(root, name);
  const html = fs.readFileSync(filename, "utf8");
  const scripts = html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi);
  for (const match of scripts) {
    const attrs = match[1] || "";
    if (/\bsrc\s*=/.test(attrs)) continue;
    const type = attrs.match(/\btype\s*=\s*["']([^"']+)["']/i)?.[1];
    if (type && !/^(text|application)\/(javascript|ecmascript)$/i.test(type) && type !== "module") continue;
    const source = match[2].trim();
    if (!source) continue;
    new vm.Script(source, { filename: name + " inline script " + (checked + 1) });
    checked++;
  }
}

console.log("Inline JavaScript syntax checks passed (" + checked + " scripts across " + htmlFiles.length + " HTML files).");
