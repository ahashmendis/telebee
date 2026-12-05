// node scripts/make-extension-zip.mjs [wss://your-site.example] [output.zip]
// Writes a ready-to-install copy of the extension, pointed at your server.

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { EXTENSION_FILES, makeZip, withServer } from "./extension.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const [server = "", output = "telebee-extension.zip"] = process.argv.slice(2);
const files = EXTENSION_FILES.map(name => ({ name, data: readFileSync(join(root, name)) }));
writeFileSync(output, makeZip(withServer(files, server)));
console.log(`Wrote ${output}${server ? ` (server: ${server})` : ""}`);
