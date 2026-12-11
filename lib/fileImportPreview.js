import { contentTypeForFileName, fileExtensionFromName } from "./depletionUploadS3.js";

const HEADER_ALIASES = {
  retailer: ["retailer", "customer", "account", "store", "location", "ship to", "sold to"],
  sku: ["sku", "item", "item number", "product code", "upc", "item #"],
  product: ["product", "description", "item description", "brand", "product name"],
  cases: ["cases", "case", "qty cases", "quantity cases"],
  bottles: ["bottles", "bottle", "units", "qty", "quantity"],
};

function normHeader(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[_]+/g, " ")
    .replace(/\s+/g, " ");
}

function pickColumnKey(headers, aliases) {
  const normalized = headers.map((h) => normHeader(h));
  for (const alias of aliases) {
    const index = normalized.findIndex(
      (h) => h === alias || h.includes(alias),
    );
    if (index >= 0) return headers[index];
  }
  return null;
}

function cellText(value) {
  if (value == null) return "";
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  return String(value).trim();
}

function toNumber(value) {
  const n = Number.parseFloat(String(value ?? "").replace(/,/g, ""));
  return Number.isFinite(n) ? n : 0;
}

function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = "";
  let inQuotes = false;

  const pushField = () => {
    row.push(field);
    field = "";
  };
  const pushRow = () => {
    if (row.length > 1 || (row.length === 1 && String(row[0]).trim() !== "")) {
      rows.push(row);
    }
    row = [];
  };

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const next = text[i + 1];

    if (inQuotes) {
      if (ch === `"` && next === `"`) {
        field += `"`;
        i += 1;
      } else if (ch === `"`) {
        inQuotes = false;
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === `"`) {
      inQuotes = true;
    } else if (ch === ",") {
      pushField();
    } else if (ch === "\n") {
      pushField();
      pushRow();
    } else if (ch === "\r") {
      if (next === "\n") i += 1;
      pushField();
      pushRow();
    } else {
      field += ch;
    }
  }

  pushField();
  pushRow();

  if (rows.length === 0) return [];

  const headers = rows[0].map((h) => String(h).trim());
  return rows.slice(1).map((cells) => {
    const record = {};
    headers.forEach((header, index) => {
      record[header] = cells[index] ?? "";
    });
    return record;
  });
}

async function parseXlsx(buffer) {
  try {
    const mod = await import("xlsx");
    const XLSX = mod.default ?? mod;
    const wb = XLSX.read(buffer, { type: "buffer" });
    const sheet = wb.Sheets[wb.SheetNames[0]];
    return XLSX.utils.sheet_to_json(sheet, { defval: "" });
  } catch {
    return null;
  }
}

export function mapRowsToReviewRecords(rawRows, limit = 500) {
  if (!Array.isArray(rawRows) || rawRows.length === 0) {
    return { records: [], columns: [] };
  }

  const headers = Object.keys(rawRows[0]);
  const retailerKey = pickColumnKey(headers, HEADER_ALIASES.retailer);
  const skuKey = pickColumnKey(headers, HEADER_ALIASES.sku);
  const productKey = pickColumnKey(headers, HEADER_ALIASES.product);
  const casesKey = pickColumnKey(headers, HEADER_ALIASES.cases);
  const bottlesKey = pickColumnKey(headers, HEADER_ALIASES.bottles);

  const records = rawRows.slice(0, limit).map((row, index) => {
    const retailer = cellText(retailerKey ? row[retailerKey] : "");
    const sku = cellText(skuKey ? row[skuKey] : "");
    const product = cellText(productKey ? row[productKey] : "");
    const casesVal = casesKey ? toNumber(row[casesKey]) : 0;
    const bottlesVal = bottlesKey ? toNumber(row[bottlesKey]) : 0;
    const hasMatchHints = retailer && sku && product;

    return {
      id: index + 1,
      retailer: retailer || "—",
      sku: sku || "—",
      product: product || "—",
      cases: casesVal,
      bottles: bottlesVal,
      matchStatus: hasMatchHints ? "Preview" : "Unprocessed",
      matchVariant: hasMatchHints ? "default" : "pending",
    };
  });

  return { records, columns: headers };
}

export async function parseUploadPreview(buffer, fileName, { limit = 500 } = {}) {
  const ext = fileExtensionFromName(fileName);
  if (ext === "pdf") {
    return {
      records: [],
      columns: [],
      preview_type: "pdf",
      message: "Open View File to preview this PDF in your browser.",
    };
  }

  let rawRows = null;

  if (ext === "csv") {
    const text = buffer.toString("utf8");
    rawRows = parseCsv(text);
  } else if (ext === "xlsx" || ext === "xls") {
    rawRows = await parseXlsx(buffer);
    if (!rawRows) {
      return {
        records: [],
        columns: [],
        preview_type: "spreadsheet",
        message:
          "Row preview for Excel files will appear after the xlsx package is installed on the server. Use View File to open the upload.",
      };
    }
  } else {
    return {
      records: [],
      columns: [],
      preview_type: "unknown",
      message: `Preview is not available for .${ext || "bin"} files. Use View File to download.`,
    };
  }

  const mapped = mapRowsToReviewRecords(rawRows, limit);
  return {
    ...mapped,
    preview_type: "tabular",
    mime_type: contentTypeForFileName(fileName),
    total_rows: rawRows.length,
  };
}