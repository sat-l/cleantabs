// Shared test helper: finds Playwright (local or global install) and launches Chromium with the extension.
import { createRequire } from "node:module";
import { execSync } from "node:child_process";
import os from "node:os";
import path from "node:path";

async function loadPlaywright() {
  try {
    return await import("playwright");
  } catch {
    const root = execSync("npm root -g").toString().trim();
    return createRequire(path.join(root, "/"))("playwright");
  }
}

export async function launch(ext, { width = 440, height = 800 } = {}) {
  const { chromium } = await loadPlaywright();
  return chromium.launchPersistentContext(path.join(os.tmpdir(), `cleantabs-test-${Date.now()}-${Math.random().toString(36).slice(2)}`), {
    // Chrome for Testing or Chromium; set CHROME_PATH to pick a specific build.
    executablePath: process.env.CHROME_PATH || undefined,
    headless: true,
    args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`, "--headless=new"],
    viewport: { width, height },
  });
}

export const tmp = (name) => path.join(os.tmpdir(), name);
