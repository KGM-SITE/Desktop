const fs = require("node:fs");
const path = require("node:path");

const mobileDirectory = path.resolve(__dirname, "..");
const sourceDirectory = path.resolve(mobileDirectory, "..");
const webDirectory = path.join(mobileDirectory, "www");

fs.mkdirSync(webDirectory, { recursive: true });

for (const file of ["index.html", "firebase-config.js", "manifest.webmanifest"]) {
  const source = path.join(sourceDirectory, file);
  if (!fs.existsSync(source)) {
    throw new Error(`Required app file is missing: ${source}`);
  }
  fs.copyFileSync(source, path.join(webDirectory, file));
}

const sourceAssetsDirectory = path.join(sourceDirectory, "assets");
const webAssetsDirectory = path.join(webDirectory, "assets");
const appIcon = path.join(sourceAssetsDirectory, "daymay-icon.svg");
if (!fs.existsSync(appIcon)) {
  throw new Error(`Required app icon is missing: ${appIcon}`);
}
fs.mkdirSync(webAssetsDirectory, { recursive: true });
fs.copyFileSync(appIcon, path.join(webAssetsDirectory, "daymay-icon.svg"));

console.log("Prepared the latest daymay store page, manifest, icon, and Firebase configuration for Capacitor.");
