import dotenv from "dotenv";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
const root = path.dirname(fileURLToPath(import.meta.url));
let loaded = false;
function loadFile(filename, override = false) {
  const filePath = path.join(root, filename);
  if (fs.existsSync(filePath)) {
    dotenv.config({ path: filePath, override });
  }
}
export function loadEnv() {
  if (loaded) return;
  loaded = true;
  loadFile(".env");
  if (process.env.NODE_ENV === "development") {
    loadFile(".env.local", true);
    console.log("Loaded .env.local for development");
  } else if (process.env.NODE_ENV === "staging") {
    loadFile(".env.staging", true);
    console.log("Loaded .env.staging for staging");
  } else if (process.env.NODE_ENV === "production") {
    loadFile(".env.production", true);
    console.log("Loaded .env.production for production");
  }
}
loadEnv();
