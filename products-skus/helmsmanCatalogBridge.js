import { listBrands } from "./brandMeta.js";
import { listDistributors } from "./distributorMeta.js";
import {
  fetchCatalog,
  createProduct,
  updateProduct,
  createSku,
  updateSku,
  createAlias,
  deleteAlias,
  importCatalogCsv,
} from "./catalogService.js";
import { parse as parseCSV } from "csv-parse/sync";
import { trimText } from "./validators.js";

const err = (code, message) =>
  Object.assign(new Error(message), { status: code });

function parseSizeNumber(size) {
  const n = Number(String(size ?? "").replace(/\D/g, ""));
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function skuUiStatus(archivedAt, deletedAt) {
  if (deletedAt || archivedAt) return "INACTIVE";
  return "ACTIVE";
}

function mapBrands(rows) {
  return rows.map((b) => ({
    id: b.id,
    brand_name: b.name,
    brand_code: b.code || "",
  }));
}

async function loadDistributors(pool) {
  const { rows: cols } = await pool.query(
    `
    SELECT column_name
    FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'distributors'
    `,
  );
  const names = new Set(cols.map((c) => c.column_name));
  const codeSql = names.has("distributor_code")
    ? `COALESCE(NULLIF(BTRIM(distributor_code), ''), '')`
    : `''::text`;

  const rows = await pool.query(
    `
    SELECT id, distributor_name, ${codeSql} AS distributor_code
    FROM distributors
    WHERE deleted_at IS NULL
    ORDER BY distributor_name ASC
    `,
  );
  return rows.rows.map((r) => ({
    id: Number(r.id),
    distributor_name: String(r.distributor_name || "").trim(),
    distributor_code: String(r.distributor_code || "").trim(),
  }));
}

async function loadStates(pool) {
  const { rows } = await pool.query(
    `
    SELECT id, state_code, state_name
    FROM states
    WHERE deleted_at IS NULL
    ORDER BY state_code ASC
    `,
  );
  return rows.map((r) => ({
    id: Number(r.id),
    state_code: String(r.state_code || "").trim().toUpperCase(),
    state_name: String(r.state_name || "").trim(),
  }));
}

async function loadProductLines(pool, brandId = null) {
  const params = [];
  let clause = "";
  if (brandId) {
    params.push(brandId);
    clause = `AND pl.supplier_id = $${params.length}::bigint`;
  }
  const { rows } = await pool.query(
    `
    SELECT pl.id, pl.supplier_id AS brand_id, pl.name, pl.status
    FROM product_lines pl
    WHERE TRUE ${clause}
    ORDER BY pl.name ASC NULLS LAST
    `,
    params,
  );
  return rows.map((r) => ({
    id: Number(r.id),
    brand_id: Number(r.brand_id),
    name: String(r.name || "").trim(),
    status: String(r.status || "ACTIVE").toUpperCase().includes("INACT")
      ? "INACTIVE"
      : "ACTIVE",
  }));
}

async function enrichSkuColumns(pool, products) {
  if (!products.length) return products;
  const ids = products.map((p) => p.id);
  const { rows } = await pool.query(
    `
    SELECT id, inventory_label, scc_code, abv
    FROM products
    WHERE id = ANY($1::bigint[]) AND deleted_at IS NULL
    `,
    [ids],
  );
  const byId = new Map(rows.map((r) => [Number(r.id), r]));
  return products.map((p) => {
    const row = byId.get(p.id);
    return {
      ...p,
      inventory_label: row?.inventory_label || p.inventory_label || "",
      scc_code: row?.scc_code || p.scc_code || "",
      abv: row?.abv ?? p.abv,
    };
  });
}

function flattenCatalogToUiProducts(catalog) {
  const products = [];
  const mappings = [];

  for (const line of catalog.products) {
    for (const sku of line.skus) {
      products.push({
        id: sku.id,
        brand_id: line.brandId,
        product_line_id: line.id,
        sku_code: sku.code,
        name: line.name,
        description: line.category || "",
        size_value: sku.size,
        size_unit: "ML",
        units_per_case: sku.pack,
        upc_code: sku.barcode || "",
        scc_code: "",
        abv: null,
        inventory_label: "",
        status: sku.status === "Active" ? "ACTIVE" : "INACTIVE",
      });
      for (const a of sku.aliases) {
        mappings.push({
          id: a.id,
          distributor_id: a.distributorId,
          state_id: a.stateId,
          product_id: sku.id,
          distributor_sku: a.code,
          distributor_product_name: a.label || "",
          mapping_status: "APPROVED",
        });
      }
    }
  }
  return { products, mappings };
}

function buildRelationships(products, mappings) {
  const keyMap = new Map();
  let seq = 1;
  const productBrand = new Map(products.map((p) => [p.id, p.brand_id]));

  for (const m of mappings) {
    const brandId = productBrand.get(m.product_id);
    if (!brandId) continue;
    const key = `${brandId}:${m.distributor_id}`;
    if (!keyMap.has(key)) {
      keyMap.set(key, {
        id: seq++,
        brand_id: brandId,
        distributor_id: m.distributor_id,
        states: [],
        status: "ACTIVE",
      });
    }
    const rel = keyMap.get(key);
    if (m.state_id && !rel.states.includes(m.state_id)) {
      rel.states.push(m.state_id);
    }
  }
  return [...keyMap.values()];
}

export async function fetchSetupPayload(pool, { brandId = null } = {}) {
  const [brandRows, distributors, states, productLines, catalog] =
    await Promise.all([
      listBrands(pool),
      loadDistributors(pool),
      loadStates(pool),
      loadProductLines(pool, brandId),
      fetchCatalog(pool, {}),
    ]);

  const brands = mapBrands(brandRows);
  let { products, mappings } = flattenCatalogToUiProducts(catalog);
  products = await enrichSkuColumns(pool, products);

  if (brandId) {
    products = products.filter((p) => Number(p.brand_id) === Number(brandId));
    const ids = new Set(products.map((p) => p.id));
    mappings = mappings.filter((m) => ids.has(m.product_id));
  }

  const relationships = buildRelationships(products, mappings);

  return {
    brands,
    distributors,
    states,
    productLines,
    products,
    mappings,
    relationships,
  };
}

async function getSkuContext(pool, skuId) {
  const { rows } = await pool.query(
    `
    SELECT
      p.*,
      pl.id AS line_id,
      pl.supplier_id AS brand_id,
      pl.name AS line_name,
      pl.description AS line_description,
      pl.alpha_id AS line_code,
      pl.status AS line_status
    FROM products p
    INNER JOIN product_lines pl ON pl.id = p.product_line_id
    WHERE p.id = $1::bigint AND p.deleted_at IS NULL
    LIMIT 1
    `,
    [skuId],
  );
  if (!rows.length) throw err(404, "Product not found");
  return rows[0];
}

export async function fetchSkuDetail(pool, skuId) {
  const row = await getSkuContext(pool, skuId);
  const setup = await fetchSetupPayload(pool);
  const product = setup.products.find((p) => p.id === Number(skuId));
  if (!product) throw err(404, "Product not found");

  const aliases = setup.mappings
    .filter((m) => m.product_id === Number(skuId))
    .map((m) => ({
      id: m.id,
      distributor_id: m.distributor_id,
      state_id: m.state_id,
      distributor_sku: m.distributor_sku,
      distributor_product_name: m.distributor_product_name,
      mapping_status: m.mapping_status,
    }));

  const relations = setup.relationships
    .filter(
      (r) =>
        Number(r.brand_id) === Number(product.brand_id) &&
        aliases.some((a) => a.distributor_id === r.distributor_id),
    )
    .map((r) => ({
      id: r.id,
      distributor_id: r.distributor_id,
      state_ids: r.states || [],
      status: r.status,
    }));

  return {
    ...product,
    aliases,
    relations,
    line_name: row.line_name,
    line_code: row.line_code,
  };
}

async function resolveLineId(pool, body, brandId) {
  const lineId = Number(body.product_line_id);
  if (lineId > 0) {
    const { rows } = await pool.query(
      `SELECT id FROM product_lines WHERE id = $1::bigint AND supplier_id = $2::bigint LIMIT 1`,
      [lineId, brandId],
    );
    if (!rows.length) throw err(422, "Product line not found for this brand");
    return lineId;
  }

  const lineName = trimText(body.name);
  const lineCode =
    trimText(body.product_code) ||
    trimText(body.sku_code)?.split("-")?.slice(0, 2)?.join("-") ||
    lineName;

  const existing = await pool.query(
    `
    SELECT id FROM product_lines
    WHERE supplier_id = $1::bigint
      AND LOWER(BTRIM(alpha_id)) = LOWER(BTRIM($2))
    LIMIT 1
    `,
    [brandId, lineCode || lineName],
  );
  if (existing.rows.length) {
    return Number(existing.rows[0].id);
  }

  const product = await createProduct(pool, {
    brandId,
    name: lineName,
    code: lineCode || lineName,
    category: trimText(body.description) || "Other",
    status: body.status === "INACTIVE" ? "Inactive" : "Active",
  });
  return product.id;
}

async function syncAliases(pool, skuId, aliases = []) {
  const setup = await fetchSetupPayload(pool);
  const existing = setup.mappings.filter((m) => m.product_id === Number(skuId));
  const keep = new Set();

  for (const a of aliases) {
    const sourceCode = trimText(a.distributor_sku);
    if (!a.distributor_id || !sourceCode) continue;
    const stateId = Number(a.state_id);
    if (!stateId) {
      throw err(422, "State is required for each distributor alias");
    }
  }

  for (const a of aliases) {
    const sourceCode = trimText(a.distributor_sku);
    if (!a.distributor_id || !sourceCode) continue;

    const match = existing.find((e) => Number(e.id) === Number(a.id));
    if (match) {
      keep.add(match.id);
      if (
        match.distributor_id !== Number(a.distributor_id) ||
        match.state_id !== Number(a.state_id) ||
        match.distributor_sku !== sourceCode ||
        (match.distributor_product_name || "") !==
          trimText(a.distributor_product_name)
      ) {
        await deleteAlias(pool, match.id);
        const created = await createAlias(pool, skuId, {
          distributor_id: a.distributor_id,
          state_id: a.state_id,
          code: sourceCode,
          label: trimText(a.distributor_product_name),
        });
        keep.add(created.id);
      }
      continue;
    }

    const created = await createAlias(pool, skuId, {
      distributor_id: a.distributor_id,
      state_id: a.state_id,
      code: sourceCode,
      label: trimText(a.distributor_product_name),
    });
    keep.add(created.id);
  }

  for (const e of existing) {
    if (!keep.has(e.id)) {
      await deleteAlias(pool, e.id);
    }
  }
}

export async function saveSkuFromUiBody(pool, body, skuId = null) {
  const brandId = Number(body.brand_id);
  if (!brandId) throw err(422, "Brand is required");

  const skuCode = trimText(body.sku_code);
  const name = trimText(body.name);
  const sizeValue = Number(body.size_value);
  const pack = Number(body.units_per_case);
  if (!skuCode || !name || !(sizeValue > 0) || !(pack > 0)) {
    throw err(422, "SKU code, name, size and units per case are required");
  }

  async function applyExtraProductFields(id) {
    const inventory = trimText(body.inventory_label) || null;
    const scc = trimText(body.scc_code) || null;
    const abv =
      body.abv === "" || body.abv == null ? null : Number(body.abv);
    if (inventory == null && scc == null && abv == null) return;
    await pool.query(
      `
      UPDATE products
      SET inventory_label = COALESCE($2, inventory_label),
          scc_code = COALESCE($3, scc_code),
          abv = COALESCE($4, abv),
          updated_at = NOW()
      WHERE id = $1::bigint AND deleted_at IS NULL
      `,
      [id, inventory, scc, abv],
    );
  }

  if (skuId) {
    const ctx = await getSkuContext(pool, skuId);
    await updateProduct(pool, Number(ctx.line_id), {
      brandId,
      name,
      code: ctx.line_code,
      category: trimText(body.description),
      status: body.status === "INACTIVE" ? "Inactive" : "Active",
    });
    await updateSku(pool, skuId, {
      code: skuCode,
      size: sizeValue,
      pack,
      barcode: trimText(body.upc_code),
      status: body.status === "INACTIVE" ? "Inactive" : "Active",
    });
    await applyExtraProductFields(skuId);
    await syncAliases(pool, skuId, body.aliases || []);
    return { id: skuId };
  }

  const lineId = await resolveLineId(pool, body, brandId);
  const created = await createSku(pool, lineId, {
    code: skuCode,
    size: sizeValue,
    pack,
    barcode: trimText(body.upc_code),
    status: body.status === "INACTIVE" ? "Inactive" : "Active",
  });
  const newSkuId = created.sku?.id ?? created.skuId;
  if (!newSkuId) throw err(500, "SKU create failed");

  await applyExtraProductFields(newSkuId);
  if (body.aliases?.length) {
    await syncAliases(pool, newSkuId, body.aliases);
  }
  return { id: newSkuId };
}

export async function softDeleteSku(pool, skuId) {
  const result = await pool.query(
    `
    UPDATE products
    SET deleted_at = NOW(), updated_at = NOW()
    WHERE id = $1::bigint AND deleted_at IS NULL
    RETURNING id
    `,
    [skuId],
  );
  if (!result.rows.length) throw err(404, "Product not found");

  await pool.query(
    `
    UPDATE distributor_product_mappings
    SET deleted_at = NOW(), updated_at = NOW()
    WHERE product_id = $1::bigint AND deleted_at IS NULL
    `,
    [skuId],
  );
  return { id: skuId, deleted: true };
}

async function resolveBrandIdFromCode(pool, brandCode) {
  const brands = mapBrands(await listBrands(pool));
  const token = String(brandCode || "").trim().toLowerCase();
  const hit =
    brands.find((b) => String(b.brand_code || "").toLowerCase() === token) ||
    brands.find((b) => String(b.brand_name || "").toLowerCase() === token);
  return hit?.id ?? null;
}

export async function importCatalogFile(pool, buffer, filename, userId) {
  let rows;
  try {
    rows = parseCSV(buffer, {
      columns: true,
      skip_empty_lines: true,
      bom: true,
      relax_column_count: true,
    });
  } catch (e) {
    throw err(422, `Invalid CSV: ${e.message}`);
  }
  if (!rows.length) throw err(422, "CSV has no rows");

  const head = Object.keys(rows[0] || {}).map((k) => k.toLowerCase().trim());
  const isHelmsmanTemplate = head.some((h) => h.includes("product code"));

  if (isHelmsmanTemplate) {
    const brandId = await resolveBrandIdFromCode(pool, rows[0]?.brand);
    if (!brandId) {
      throw err(422, "Unknown brand in first CSV row (brand column)");
    }
    const result = await importCatalogCsv(
      pool,
      brandId,
      buffer.toString("utf8"),
      userId,
    );
    return {
      imported: result.imported,
      failed: Math.max(0, rows.length - result.imported),
      failures: [],
    };
  }

  const distributors = await loadDistributors(pool);
  const states = await loadStates(pool);
  const existing = await fetchSetupPayload(pool);
  const existingSkus = new Set(
    existing.products.map((p) => String(p.sku_code).toLowerCase()),
  );

  let imported = 0;
  let failed = 0;
  const failures = [];

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    try {
      const brandId = await resolveBrandIdFromCode(pool, row.brand_code);
      if (!brandId) throw err(422, "Unknown brand_code");
      const skuCode = trimText(row.sku_code);
      if (!skuCode || existingSkus.has(skuCode.toLowerCase())) {
        throw err(422, "Missing or duplicate sku_code");
      }

      const aliases = [];
      const distCode = trimText(row.distributor_code);
      const stateCode = trimText(row.state_code);
      const sourceSku = trimText(row.source_sku);
      if (distCode && stateCode && sourceSku) {
        const dist =
          distributors.find(
            (d) =>
              String(d.distributor_code).toLowerCase() === distCode.toLowerCase() ||
              String(d.distributor_name).toLowerCase() === distCode.toLowerCase(),
          ) || null;
        const state =
          states.find(
            (s) => String(s.state_code).toUpperCase() === stateCode.toUpperCase(),
          ) || null;
        if (!dist || !state) {
          throw err(422, "Unknown distributor_code or state_code");
        }
        aliases.push({
          distributor_id: dist.id,
          state_id: state.id,
          distributor_sku: sourceSku,
          distributor_product_name: trimText(row.source_product_name),
          mapping_status: "PENDING",
        });
      }

      await saveSkuFromUiBody(pool, {
        brand_id: brandId,
        product_line_id: "",
        sku_code: skuCode,
        name: trimText(row.name) || skuCode,
        description: trimText(row.description),
        size_value: row.size_value || 750,
        size_unit: row.size_unit || "ML",
        units_per_case: row.units_per_case || 6,
        upc_code: row.upc_code,
        status: row.status || "ACTIVE",
        aliases,
      });

      existingSkus.add(skuCode.toLowerCase());
      imported++;
    } catch (e) {
      failed++;
      if (failures.length < 100) {
        failures.push({ row: i + 2, reason: e.message });
      }
    }
  }

  return { imported, failed, failures, name: filename };
}