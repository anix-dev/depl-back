import { spawn } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function resolveParserDir() {
  const fromEnv = String(process.env.PARSER_LOCAL_DIR || "").trim();
  if (fromEnv && fs.existsSync(fromEnv)) return path.resolve(fromEnv);

  const sibling = path.resolve(__dirname, "..", "..", "depl_Parser");
  if (fs.existsSync(sibling)) return sibling;
  return null;
}

function resolvePython(parserDir) {
  const win = path.join(parserDir, ".venv", "Scripts", "python.exe");
  const nix = path.join(parserDir, ".venv", "bin", "python");
  if (fs.existsSync(win)) return win;
  if (fs.existsSync(nix)) return nix;
  return process.platform === "win32" ? "python" : "python3";
}

/**
 * Run parser rematch locally (same code path as Lambda rematch_entities).
 * Used in dev when Lambda is not yet redeployed with rematch support.
 */
export function rematchEntitiesLocally(importId) {
  const id = Number(importId);
  if (!Number.isFinite(id) || id <= 0) {
    return Promise.resolve({ ok: false, error: "invalid file_import_id" });
  }

  const parserDir = resolveParserDir();
  if (!parserDir) {
    return Promise.resolve({
      ok: false,
      error: "PARSER_LOCAL_DIR / sibling depl_Parser not found",
    });
  }

  const python = resolvePython(parserDir);
  const scriptPath = path.join(
    os.tmpdir(),
    `depl-rematch-${id}-${Date.now()}.py`,
  );
  const script = `
import json
from src.db import connect
from src.matching import rematch_entities_for_import
with connect() as conn:
    print(json.dumps(rematch_entities_for_import(conn, ${id})))
`;

  try {
    fs.writeFileSync(scriptPath, script, "utf8");
  } catch (err) {
    return Promise.resolve({
      ok: false,
      mode: "local",
      error: err.message,
      parserDir,
    });
  }

  return new Promise((resolve) => {
    const child = spawn(python, [scriptPath], {
      cwd: parserDir,
      env: { ...process.env, PYTHONPATH: parserDir },
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (buf) => {
      stdout += String(buf);
    });
    child.stderr.on("data", (buf) => {
      stderr += String(buf);
    });
    const cleanup = () => {
      try {
        fs.unlinkSync(scriptPath);
      } catch {
        /* ignore */
      }
    };
    child.on("error", (err) => {
      cleanup();
      resolve({ ok: false, mode: "local", error: err.message, parserDir });
    });
    child.on("close", (codeExit) => {
      cleanup();
      const line = stdout
        .trim()
        .split(/\r?\n/)
        .filter(Boolean)
        .pop();
      try {
        const payload = JSON.parse(line || "{}");
        resolve({
          ok: payload?.ok !== false && codeExit === 0,
          mode: "local",
          parserDir,
          result: payload,
          error:
            payload?.ok === false
              ? payload?.error || payload?.message
              : codeExit !== 0
                ? stderr.slice(0, 400) || `python exit ${codeExit}`
                : undefined,
        });
      } catch {
        resolve({
          ok: false,
          mode: "local",
          parserDir,
          error: stderr.slice(0, 400) || "failed to parse rematch output",
          raw: stdout.slice(0, 400),
        });
      }
    });
  });
}
