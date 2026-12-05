// Builds the web app into web-dist/: the files in web/ plus the modules it
// shares with the browser extension, and a config.js with the server address.
//
//   TELEBEE_SERVER_URL=wss://your-server.example node scripts/build-web.mjs
//
// Leave TELEBEE_SERVER_URL empty when the site is served by server.js itself
// (it then connects back to the same address).

import { cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { EXTENSION_FILES } from "./extension.mjs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const out = join(root, "web-dist");
const shared = ["call.js", "session.js", "sync.js", "stage.js"];

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
cpSync(join(root, "web"), out, { recursive: true });
for (const file of shared) cpSync(join(root, file), join(out, file));
// The extension, so the server can hand it out as a zip.
for (const file of EXTENSION_FILES) cpSync(join(root, file), join(out, "extension", file));

const serverUrl = (process.env.TELEBEE_SERVER_URL || "").trim().replace(/\/$/, "");
if (serverUrl && !/^wss?:\/\//i.test(serverUrl)) {
  console.error("TELEBEE_SERVER_URL must start with wss:// or ws://");
  process.exit(1);
}
writeFileSync(join(out, "config.js"), `window.TELEBEE_CONFIG = ${JSON.stringify({ serverUrl })};\n`);

console.log(`Built web app into web-dist/ (server: ${serverUrl || "same address as the site"})`);
