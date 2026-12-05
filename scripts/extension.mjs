// Shared by build-web.mjs, server.js and the `npm run zip` command: the list of
// files that make up the browser extension, and a tiny zip writer (no dependencies).

import { deflateRawSync } from "node:zlib";

export const EXTENSION_FILES = [
  "manifest.json", "background.js", "content.js", "overlay.js", "bridge.js",
  "call.js", "session.js", "sync.js", "stage.js", "engine.html", "engine.js", "engine-client.js",
  "sidepanel.html", "sidepanel.css", "sidepanel.js",
  "popout.html", "popout.css", "popout.js",
  "popup.html", "popup.css", "popup.js"
];

const DEFAULT_SERVER_LINE = 'const DEFAULT_SERVER = "ws://127.0.0.1:3001";';

// Point the extension's server field at the site the zip came from.
export function withServer(files, serverUrl) {
  if (!serverUrl) return files;
  return files.map(file => {
    if (file.name !== "sidepanel.js") return file;
    const text = file.data.toString("utf8");
    if (!text.includes(DEFAULT_SERVER_LINE)) return file;
    return { ...file, data: Buffer.from(text.replace(DEFAULT_SERVER_LINE, `const DEFAULT_SERVER = ${JSON.stringify(serverUrl)};`)) };
  });
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

// files: [{ name, data: Buffer }] -> Buffer of a .zip. Everything sits in one
// folder so it unzips to a single "telebee-extension" directory.
export function makeZip(files, folder = "telebee-extension") {
  const parts = [];
  const central = [];
  let offset = 0;
  const stamp = new Date();
  const time = (stamp.getHours() << 11) | (stamp.getMinutes() << 5) | (stamp.getSeconds() >> 1);
  const date = ((stamp.getFullYear() - 1980) << 9) | ((stamp.getMonth() + 1) << 5) | stamp.getDate();

  for (const file of files) {
    const name = Buffer.from(`${folder}/${file.name}`);
    const data = file.data;
    const packed = deflateRawSync(data);
    const crc = crc32(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    parts.push(local, name, packed);

    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(20, 4);
    entry.writeUInt16LE(20, 6);
    entry.writeUInt16LE(0x0800, 8);
    entry.writeUInt16LE(8, 10);
    entry.writeUInt16LE(time, 12);
    entry.writeUInt16LE(date, 14);
    entry.writeUInt32LE(crc, 16);
    entry.writeUInt32LE(packed.length, 20);
    entry.writeUInt32LE(data.length, 24);
    entry.writeUInt16LE(name.length, 28);
    entry.writeUInt32LE(offset, 42);
    central.push(entry, name);

    offset += local.length + name.length + packed.length;
  }

  const centralSize = central.reduce((sum, part) => sum + part.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, ...central, end]);
}
