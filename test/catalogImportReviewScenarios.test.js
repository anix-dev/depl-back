import test from "node:test";
import assert from "node:assert/strict";
import {
  assertCatalogImportFileHeaders,
  validateImportRow,
  buildProductCompareSnapshot,
  compareSnapshots,
  snapshotsEqual,
  classifyImportFileDuplicate,
  rememberImportFileBrandSku,
} from "../products-skus/catalogImportSchema.js";

function reviewSchema() {
  const productColumns = [
    { name: "sku_code", nullable: false, hasDefault: false, dataType: "text" },
    { name: "name", nullable: false, hasDefault: false, dataType: "text" },
    { name: "size_value", nullable: true, hasDefault: false, dataType: "numeric" },
    { name: "units_per_case", nullable: true, hasDefault: false, dataType: "integer" },
    { name: "size_unit", nullable: true, hasDefault: true, dataType: "text" },
  ];
  const productColumnNames = new Set(productColumns.map((c) => c.name));
  return {
    brandKey: "brand_code",
    productColumns,
    productColumnNames,
    mappingColumnNames: new Set(),
    mappingFkResolvers: [],
  };
}

const HEADERS = new Set([
  "brand_code",
  "sku_code",
  "name",
  "size_value",
  "units_per_case",
  "size_unit",
]);

function baseRow(overrides = {}) {
  return {
    brand_code: "DEMO",
    sku_code: "SKU-1",
    name: "Blanco",
    size_value: "750",
    units_per_case: "6",
    size_unit: "ML",
    ...overrides,
  };
}

const schema = reviewSchema();

test("file must include brand_code, sku_code, name, size_value, units_per_case", () => {
  assert.throws(
    () => assertCatalogImportFileHeaders(["brand_code", "sku_code"], schema),
    /name/,
  );
});

test("validation: missing brand, sku, name", () => {
  assert.ok(
    validateImportRow(baseRow({ brand_code: "" }), schema, HEADERS).some((m) =>
      m.includes("brand_code"),
    ),
  );
  assert.ok(
    validateImportRow(baseRow({ sku_code: "" }), schema, HEADERS).some((m) =>
      m.includes("sku_code"),
    ),
  );
  assert.ok(
    validateImportRow(baseRow({ name: "" }), schema, HEADERS).some((m) =>
      m.includes("name"),
    ),
  );
});

test("validation: invalid bottle size and pack", () => {
  assert.ok(
    validateImportRow(baseRow({ size_value: "-1" }), schema, HEADERS).some((m) =>
      m.includes("size_value"),
    ),
  );
  assert.ok(
    validateImportRow(baseRow({ size_value: "" }), schema, HEADERS).some((m) =>
      m.includes("size_value is required"),
    ),
  );
  assert.ok(
    validateImportRow(baseRow({ units_per_case: "0" }), schema, HEADERS).some((m) =>
      m.includes("units_per_case"),
    ),
  );
  assert.ok(
    validateImportRow(baseRow({ units_per_case: "6.5" }), schema, HEADERS).some((m) =>
      m.includes("units_per_case"),
    ),
  );
});

test("in-file: identical row duplicate, conflicting name or size error", () => {
  const seen = new Map();
  const key = "demo|sku-1";
  const row1 = baseRow();
  rememberImportFileBrandSku(seen, key, row1, schema, 2);

  const dup = classifyImportFileDuplicate(key, baseRow(), schema, seen, 3);
  assert.equal(dup.disposition, "DUPLICATE_FILE");

  const nameConflict = classifyImportFileDuplicate(
    key,
    baseRow({ name: "Reposado" }),
    schema,
    seen,
    4,
  );
  assert.equal(nameConflict.disposition, "ERROR");
  assert.match(nameConflict.message, /different name/i);

  const sizeConflict = classifyImportFileDuplicate(
    key,
    baseRow({ size_value: "1000" }),
    schema,
    seen,
    5,
  );
  assert.equal(sizeConflict.disposition, "ERROR");
});

test("db compare: unchanged vs update on name or size_value", () => {
  const dbProduct = {
    sku_code: "SKU-1",
    name: "Blanco",
    size_value: "750",
    units_per_case: "6",
    size_unit: "ML",
  };
  const dbSnap = buildProductCompareSnapshot(dbProduct, schema);
  const fileSnap = buildProductCompareSnapshot(baseRow(), schema);
  assert.ok(snapshotsEqual(schema, dbSnap, fileSnap, HEADERS));

  const nameChange = buildProductCompareSnapshot(baseRow({ name: "Reposado" }), schema);
  assert.notEqual(
    compareSnapshots(schema, dbSnap, nameChange, HEADERS).find((c) => c.field === "name")
      ?.to,
    undefined,
  );

  const sizeChange = buildProductCompareSnapshot(baseRow({ size_value: "1000" }), schema);
  assert.ok(
    compareSnapshots(schema, dbSnap, sizeChange, HEADERS).some((c) => c.field === "size_value"),
  );
});