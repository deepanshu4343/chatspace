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

const chatHtml = fs.readFileSync(path.join(root, "chat.html"), "utf8");
const nav = chatHtml.match(/<nav class="mobile-app-nav"[^>]*>([\\s\\S]*?)<\\/nav>/i)?.[1] || "";
const requiredTabs = [
  /id="mobileNavChats"[^>]*>[\\s\\S]*?<small>Chats<\\/small>/,
  /id="mobileNavCamera"[^>]*>[\\s\\S]*?<small>Camera<\\/small>/,
  /id="mobileNavFriends"[^>]*>[\\s\\S]*?<small>Friends<\\/small>/,
  /<a href="\\/reels">[\\s\\S]*?<small>Reels<\\/small>/,
  /id="mobileNavProfile"[^>]*>[\\s\\S]*?<small>Profile<\\/small>/
];
if (requiredTabs.some(pattern => !pattern.test(nav))) {
  throw new Error("ChatSpace must expose exactly the five required main navigation tabs.");
}
if (/Stories/i.test(nav) || !/id="openChatStories"/.test(chatHtml)) {
  throw new Error("Stories must remain accessible from Chats, not as a sixth main navigation tab.");
}
if (/demoStories|Demo story|creator:"Demo"/i.test(chatHtml)) {
  throw new Error("Fake demo Stories must not be included in the real Stories feed.");
}

console.log("Inline JavaScript syntax checks passed (" + checked + " scripts across " + htmlFiles.length + " HTML files).");
