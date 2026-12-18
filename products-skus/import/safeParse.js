/**
 * Safe spreadsheet parsing — preserve text identifiers, enforce limits.
 */
import { parse as parseCSV } from "csv-parse/sync";
import * as XLSX from "xlsx";
import { createHash } from "node:crypto";

const MAX_BYTES = 10 * 1024 * 1024;
const MAX_ROWS = 10000;
const MAX_COLS = 100;
const MAX_CELL_LEN = 4000;

const err = (code, message) => Object.assign(new Error(message), { status: code });
const normalize = (s) => String(s ?? "").trim();

function sha256(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

function trimCell(v) {
  const s = v == null ? "" : String(v);
  if (s.length > MAX_CELL_LEN) {
    throw err(422, `Cell exceeds ${MAX_CELL_LEN} characters`);
  }
  return s;
}

function looksLikeExecutable(name) {
  const lower = String(name || "").toLowerCase();
  return /\.(exe|dll|js|bat|cmd|ps1|zip|rar|7z)$/i.test(lower);
}

export function validateUploadFile(file) {
  if (!file?.buffer) throw err(422, "File missing");
  if (file.buffer.length > MAX_BYTES) throw err(422, "File exceeds 10 MB limit");
  if (looksLikeExecutable(file.originalname)) throw err(422, "Unsupported file type");

  const lower = String(file.originalname || "").toLowerCase();
  const allowed = lower.endsWith(".csv") || lower.endsWith(".xlsx");
  if (!allowed) throw err(422, "Upload .xlsx or .csv only");

  const digest = sha256(file.buffer);
  return { digest, lower };
}

export function parseWorkbookToMatrix(buffer, originalname, { sheetName = null } = {}) {
  const { lower } = validateUploadFile({ buffer, originalname });

  if (lower.endsWith(".csv")) {
    const text = buffer.toString("utf8");
    const parsed = parseCSV(buffer, {
      bom: true,
      skip_empty_lines: true,
      relax_column_count: false,
    });
    if (!parsed.length) throw err(422, "CSV is empty");
    if (parsed.length > MAX_ROWS + 1) throw err(422, `Maximum ${MAX_ROWS} data rows`);
    const headers = parsed[0].map((h) => trimCell(h));
    if (headers.length > MAX_COLS) throw err(422, `Maximum ${MAX_COLS} columns`);
    const rows = [];
    for (let i = 1; i < parsed.length; i++) {
      const line = parsed[i];
      if (line.every((c) => normalize(c) === "")) continue;
      rows.push(line.map((c) => trimCell(c)));
    }
    return {
      sheetName: "Sheet1",
      headers,
      dataRows: rows,
      contentSha256: sha256(buffer),
    };
  }

  const wb = XLSX.read(buffer, { type: "buffer", cellDates: false, cellFormula: false });
  const chosen =
    sheetName && wb.SheetNames.includes(sheetName) ? sheetName : wb.SheetNames[0];
  if (!chosen) throw err(422, "Workbook has no worksheets");

  const sheet = wb.Sheets[chosen];
  const matrix = XLSX.utils.sheet_to_json(sheet, {
    header: 1,
    defval: "",
    raw: true,
  });
  if (!matrix.length) throw err(422, "Worksheet is empty");

  const headers = matrix[0].map((h) => trimCell(h));
  if (headers.length > MAX_COLS) throw err(422, `Maximum ${MAX_COLS} columns`);

  const identifierCols = new Set();
  headers.forEach((h, i) => {
    const n = normalize(h).toLowerCase().replace(/[\s\-]+/g, "_");
    if (["sku_code", "sku", "item_code", "upc", "upc_code"].includes(n)) {
      identifierCols.add(i);
    }
  });

  const dataRows = [];
  for (let r = 1; r < matrix.length; r++) {
    const line = matrix[r] || [];
    if (line.every((c) => normalize(c) === "")) continue;
    if (dataRows.length >= MAX_ROWS) throw err(422, `Maximum ${MAX_ROWS} data rows`);

    const outLine = [];
    for (let c = 0; c < headers.length; c++) {
      const addr = XLSX.utils.encode_cell({ r, c });
      const cell = sheet[addr];
      let val = line[c] ?? "";
      if (identifierCols.has(c) && cell?.w != null) {
        val = cell.w;
      } else if (cell?.t === "s") {
        val = cell.v;
      } else if (cell?.t === "n" && identifierCols.has(c)) {
        val = cell.w ?? String(cell.v);
      } else if (val != null) {
        val = String(val);
      }
      outLine.push(trimCell(val));
    }
    dataRows.push(outLine);
  }

  return {
    sheetName: chosen,
    sheetNames: wb.SheetNames,
    headers,
    dataRows,
    contentSha256: sha256(buffer),
  };
}

export function profileSignature(sheetName, headers) {
  const normalized = headers.map((h) =>
    String(h ?? "")
      .trim()
      .toLowerCase(),
  );
  return createHash("sha256")
    .update(JSON.stringify({ sheetName, headers: normalized }))
    .digest("hex")
    .slice(0, 32);
}