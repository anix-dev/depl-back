/**
 * Products & SKUs API — schema from scripts/sql/product_sku_sql.sql (migration 12).
 * Tables: product_lines, products, brand_distributors, brand_distributor_states,
 * distributor_product_mappings.
 */
import { parse as parseCSV } from "csv-parse/sync";

const err = (code, message) =>
  Object.assign(new Error(message), { status: code });
const uid = (v) =>
  Number.isSafeInteger(Number(v)) && Number(v) > 0 ? Number(v) : null;
const arr = (v) => (Array.isArray(v) ? v : []);
const normalize = (s) => String(s ?? "").trim();

async function tx(pool, fn) {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    const result = await fn(c);
    await c.query("COMMIT");
    return result;
  } catch (e) {
    await c.query("ROLLBACK");
    throw e;
  } finally {
    c.release();
  }
}

async function one(client, sql, params = []) {
  const r = await client.query(sql, params);
  return r.rows[0];
}

async function loadBrands(pool, brandScope = null) {
  const { rows: cols } = await pool.query(
    `
    SELECT column_name FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'brands'
    `,
  );
  const names = new Set(cols.map((c) => c.column_name));
  const nameCol = names.has("brand_name")
    ? "brand_name"
    : names.has("name")
      ? "name"
      : null;
  const codeCol = names.has("brand_code")
    ? "brand_code"
    : names.has("code")
      ? "code"
      : null;
  if (!nameCol) throw err(500, "brands table has no name column");

  const active = names.has("deleted_at") ? "deleted_at IS NULL AND" : "";
  const { rows } = await pool.query(
    `
    SELECT id,
      ${nameCol} AS brand_name,
      ${codeCol ? `${codeCol} AS brand_code` : "''::text AS brand_code"}
    FROM public.brands
    WHERE ${active} ($1::bigint IS NULL OR id = $1)
    ORDER BY 2
    `,
    [brandScope],
  );
  return rows.map((r) => ({
    id: Number(r.id),
    brand_name: String(r.brand_name || "").trim(),
    brand_code: String(r.brand_code || "").trim(),
  }));
}

async function loadDistributors(pool) {
  const { rows: cols } = await pool.query(
    `
    SELECT column_name FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'distributors'
    `,
  );
  const names = new Set(cols.map((c) => c.column_name));
  const codeSql = names.has("distributor_code")
    ? `COALESCE(NULLIF(BTRIM(distributor_code), ''), '')`
    : `''::text`;

  const { rows } = await pool.query(
    `
    SELECT id, distributor_name, ${codeSql} AS distributor_code
    FROM public.distributors
    WHERE deleted_at IS NULL
    ORDER BY distributor_name
    `,
  );
  return rows.map((r) => ({
    id: Number(r.id),
    distributor_name: String(r.distributor_name || "").trim(),
    distributor_code: String(r.distributor_code || "").trim(),
  }));
}

async function loadStates(pool) {
  const { rows } = await pool.query(
    `
    SELECT id, state_code, state_name
    FROM public.states
    WHERE deleted_at IS NULL
    ORDER BY state_code
    `,
  );
  return rows.map((r) => ({
    id: Number(r.id),
    state_code: String(r.state_code || "").trim().toUpperCase(),
    state_name: String(r.state_name || "").trim(),
  }));
}

async function lookupBrand(c, brandId) {
  const v = await one(
    c,
    `SELECT id FROM public.brands WHERE id=$1 AND deleted_at IS NULL`,
    [brandId],
  );
  if (!v) throw err(422, "Brand not found");
}

async function saveProductRow(c, body, userId, productId = null) {
  const brandId = uid(body.brand_id);
  const code = normalize(body.sku_code);
  const name = normalize(body.name);
  if (!brandId || !code || !name) {
    throw err(422, "Brand, SKU code and product name are required");
  }
  await lookupBrand(c, brandId);

  const size =
    body.size_value === "" || body.size_value == null
      ? null
      : Number(body.size_value);
  const unit = normalize(body.size_unit || "").toUpperCase() || null;
  const pack =
    body.units_per_case === "" || body.units_per_case == null
      ? null
      : Number(body.units_per_case);
  if (
    !size ||
    size <= 0 ||
    !pack ||
    pack <= 0 ||
    !["ML", "L", "OZ", "CL"].includes(unit)
  ) {
    throw err(422, "Valid size, size unit and units per case are required");
  }
  if (!["ACTIVE", "INACTIVE"].includes(body.status || "ACTIVE")) {
    throw err(422, "Invalid product status");
  }

  const lineId = uid(body.product_line_id);
  if (lineId) {
    const line = await one(
      c,
      `SELECT id FROM public.product_lines WHERE id=$1 AND brand_id=$2 AND deleted_at IS NULL`,
      [lineId, brandId],
    );
    if (!line) throw err(422, "Product line not found for this brand");
  }

  const abv = body.abv === "" || body.abv == null ? null : Number(body.abv);
  if (abv !== null && (abv < 0 || abv > 100)) {
    throw err(422, "ABV must be between 0 and 100");
  }

  const values = [
    brandId,
    lineId,
    code,
    name,
    normalize(body.description) || null,
    size,
    unit,
    pack,
    normalize(body.upc_code) || null,
    normalize(body.scc_code) || null,
    abv,
    normalize(body.inventory_label) || null,
    body.status || "ACTIVE",
    userId,
  ];

  let id;
  if (productId) {
    const prev = await one(
      c,
      `SELECT id, brand_id FROM public.products WHERE id=$1 AND deleted_at IS NULL FOR UPDATE`,
      [productId],
    );
    if (!prev) throw err(404, "Product not found");
    if (Number(prev.brand_id) !== brandId) {
      throw err(
        422,
        "Changing a product brand is not supported: create a separate SKU",
      );
    }
    const r = await one(
      c,
      `UPDATE public.products SET brand_id=$1,product_line_id=$2,sku_code=$3,name=$4,description=$5,
       size_value=$6,size_unit=$7,units_per_case=$8,upc_code=$9,scc_code=$10,abv=$11,inventory_label=$12,
       status=$13,updated_by=$14 WHERE id=$15 RETURNING id`,
      [...values, productId],
    );
    id = Number(r.id);
  } else {
    const r = await one(
      c,
      `INSERT INTO public.products(
         brand_id,product_line_id,sku_code,name,description,size_value,size_unit,units_per_case,
         upc_code,scc_code,abv,inventory_label,status,created_by,updated_by
       ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$14) RETURNING id`,
      values,
    );
    id = Number(r.id);
  }

  for (const rel of arr(body.relations)) {
    const did = uid(rel.distributor_id);
    if (!did) continue;
    let row = await one(
      c,
      `SELECT id FROM public.brand_distributors WHERE brand_id=$1 AND distributor_id=$2 AND deleted_at IS NULL ORDER BY id LIMIT 1`,
      [brandId, did],
    );
    if (!row) {
      row = await one(
        c,
        `INSERT INTO public.brand_distributors (brand_id,distributor_id,status,created_by,updated_by)
         VALUES($1,$2,'ACTIVE',$3,$3) RETURNING id`,
        [brandId, did, userId],
      );
    }
    for (const stateId of arr(rel.state_ids || rel.states)) {
      const sid = uid(stateId);
      if (!sid) continue;
      const sd = await one(
        c,
        `SELECT id FROM public.state_distributors WHERE distributor_id=$1 AND state_id=$2 AND deleted_at IS NULL`,
        [did, sid],
      );
      if (!sd) {
        throw err(
          422,
          `Distributor ${did} is not registered in state ${sid}. Add that state in Distributor Master first.`,
        );
      }
      await c.query(
        `INSERT INTO public.brand_distributor_states (brand_distributor_id,state_distributor_id,created_by,updated_by)
         SELECT $1,$2,$3,$3 WHERE NOT EXISTS (
           SELECT 1 FROM public.brand_distributor_states
           WHERE brand_distributor_id=$1 AND state_distributor_id=$2 AND deleted_at IS NULL
         )`,
        [row.id, sd.id, userId],
      );
    }
  }

  if (Array.isArray(body.aliases)) {
    const existing = (
      await c.query(
        `SELECT * FROM public.distributor_product_mappings WHERE product_id=$1 AND deleted_at IS NULL FOR UPDATE`,
        [id],
      )
    ).rows;
    const seen = [];
    for (const a of body.aliases) {
      const dist = uid(a.distributor_id);
      const state = uid(a.state_id);
      const sku = normalize(a.distributor_sku);
      const sourceName = normalize(a.distributor_product_name);
      const stat = normalize(a.mapping_status || "PENDING");
      if (!dist || (!sku && !sourceName)) {
        throw err(422, "Alias requires distributor and source SKU/name");
      }
      if (!["PENDING", "APPROVED", "REJECTED"].includes(stat)) {
        throw err(422, "Invalid mapping status");
      }
      if (stat === "APPROVED") {
        const relation = await one(
          c,
          `SELECT id FROM public.brand_distributors WHERE brand_id=$1 AND distributor_id=$2 AND deleted_at IS NULL`,
          [brandId, dist],
        );
        if (!relation) {
          throw err(422, "Add brand-distributor relationship before approving alias");
        }
      }

      const current = existing.find((m) => Number(m.id) === Number(a.id));
      if (current) {
        await c.query(
          `UPDATE public.distributor_product_mappings SET
             distributor_id=$1, state_id=$2, distributor_sku=$3, distributor_product_name=$4,
             mapping_status=$5,
             approved_by=CASE WHEN $5='APPROVED' THEN COALESCE(approved_by,$6) ELSE NULL END,
             approved_at=CASE WHEN $5='APPROVED' THEN COALESCE(approved_at,NOW()) ELSE NULL END,
             updated_by=$6
           WHERE id=$7`,
          [
            dist,
            state,
            sku || null,
            sourceName || null,
            stat,
            userId,
            current.id,
          ],
        );
        seen.push(Number(current.id));
      } else {
        const row = await one(
          c,
          `INSERT INTO public.distributor_product_mappings(
             distributor_id,state_id,product_id,distributor_sku,distributor_product_name,mapping_status,
             approved_by,approved_at,created_by,updated_by
           ) VALUES($1,$2,$3,$4,$5,$6,
             CASE WHEN $6='APPROVED' THEN $7 ELSE NULL END,
             CASE WHEN $6='APPROVED' THEN NOW() ELSE NULL END,
             $7,$7) RETURNING id`,
          [
            dist,
            state,
            id,
            sku || null,
            sourceName || null,
            stat,
            userId,
          ],
        );
        seen.push(Number(row.id));
      }
    }
    if (existing.length) {
      await c.query(
        `UPDATE public.distributor_product_mappings SET deleted_at=NOW(),deleted_by=$2,updated_by=$2,is_active=false
         WHERE product_id=$1 AND deleted_at IS NULL AND NOT(id=ANY($3::bigint[]))`,
        [id, userId, seen],
      );
    }
  }

  return { id };
}

export async function fetchSetupPayload(pool, { brandId = null } = {}) {
  const bid = brandId ? Number(brandId) : null;
  const [brands, distributors, states, lines, products, relationships, mappings] =
    await Promise.all([
      loadBrands(pool, bid),
      loadDistributors(pool),
      loadStates(pool),
      pool.query(
        `SELECT id, brand_id, name, status FROM public.product_lines
         WHERE deleted_at IS NULL AND ($1::bigint IS NULL OR brand_id=$1) ORDER BY name`,
        [bid],
      ),
      pool.query(
        `SELECT id, brand_id, product_line_id, sku_code, name, description, size_value, size_unit,
                units_per_case, upc_code, scc_code, abv, inventory_label, status
         FROM public.products WHERE deleted_at IS NULL AND ($1::bigint IS NULL OR brand_id=$1)
         ORDER BY created_at DESC`,
        [bid],
      ),
      pool.query(
        `SELECT bd.id, bd.brand_id, bd.distributor_id, bd.status,
                COALESCE(array_agg(DISTINCT sd.state_id) FILTER (WHERE sd.state_id IS NOT NULL), ARRAY[]::bigint[]) AS states
         FROM public.brand_distributors bd
         LEFT JOIN public.brand_distributor_states bds ON bds.brand_distributor_id=bd.id AND bds.deleted_at IS NULL
         LEFT JOIN public.state_distributors sd ON sd.id=bds.state_distributor_id AND sd.deleted_at IS NULL
         WHERE bd.deleted_at IS NULL AND ($1::bigint IS NULL OR bd.brand_id=$1)
         GROUP BY bd.id`,
        [bid],
      ),
      pool.query(
        `SELECT m.id, m.distributor_id, m.state_id, m.product_id, m.distributor_sku, m.distributor_product_name, m.mapping_status
         FROM public.distributor_product_mappings m
         LEFT JOIN public.products p ON p.id=m.product_id
         WHERE m.deleted_at IS NULL AND ($1::bigint IS NULL OR p.brand_id=$1)
         ORDER BY m.id DESC`,
        [bid],
      ),
    ]);

  return {
    brands,
    distributors: distributors,
    states,
    productLines: lines.rows,
    products: products.rows.map((p) => ({
      ...p,
      id: Number(p.id),
      brand_id: Number(p.brand_id),
      product_line_id: p.product_line_id != null ? Number(p.product_line_id) : null,
      size_value: p.size_value != null ? Number(p.size_value) : null,
      units_per_case: p.units_per_case != null ? Number(p.units_per_case) : null,
    })),
    relationships: relationships.rows.map((r) => ({
      ...r,
      id: Number(r.id),
      brand_id: Number(r.brand_id),
      distributor_id: Number(r.distributor_id),
      states: (r.states || []).map(Number),
    })),
    mappings: mappings.rows.map((m) => ({
      ...m,
      id: Number(m.id),
      distributor_id: Number(m.distributor_id),
      state_id: m.state_id != null ? Number(m.state_id) : null,
      product_id: Number(m.product_id),
    })),
  };
}

export async function fetchSkuDetail(pool, productId) {
  const p = await one(
    pool,
    `SELECT * FROM public.products WHERE id=$1 AND deleted_at IS NULL`,
    [productId],
  );
  if (!p) throw err(404, "Not found");

  const [aliases, rel] = await Promise.all([
    pool.query(
      `SELECT id, distributor_id, state_id, distributor_sku, distributor_product_name, mapping_status
       FROM public.distributor_product_mappings WHERE product_id=$1 AND deleted_at IS NULL ORDER BY id`,
      [productId],
    ),
    pool.query(
      `SELECT bd.id, bd.distributor_id, bd.status,
              COALESCE(array_agg(DISTINCT sd.state_id) FILTER (WHERE sd.state_id IS NOT NULL), ARRAY[]::bigint[]) AS state_ids
       FROM public.brand_distributors bd
       LEFT JOIN public.brand_distributor_states bds ON bds.brand_distributor_id=bd.id AND bds.deleted_at IS NULL
       LEFT JOIN public.state_distributors sd ON sd.id=bds.state_distributor_id AND sd.deleted_at IS NULL
       WHERE bd.brand_id=$1 AND bd.deleted_at IS NULL
       GROUP BY bd.id ORDER BY bd.id`,
      [p.brand_id],
    ),
  ]);

  return {
    ...p,
    id: Number(p.id),
    brand_id: Number(p.brand_id),
    product_line_id:
      p.product_line_id != null ? Number(p.product_line_id) : null,
    aliases: aliases.rows,
    relations: rel.rows.map((r) => ({
      ...r,
      distributor_id: Number(r.distributor_id),
      state_ids: (r.state_ids || []).map(Number),
    })),
  };
}

export async function saveSkuFromUiBody(pool, body, productId = null, userId) {
  return tx(pool, (c) => saveProductRow(c, body, userId, productId));
}

export async function softDeleteSku(pool, productId, userId) {
  return tx(pool, async (c) => {
    const p = await one(
      c,
      `SELECT id, brand_id FROM public.products WHERE id=$1 AND deleted_at IS NULL FOR UPDATE`,
      [productId],
    );
    if (!p) throw err(404, "Product not found");
    await c.query(
      `UPDATE public.products SET status='INACTIVE', deleted_at=NOW(), deleted_by=$2, updated_by=$2 WHERE id=$1`,
      [productId, userId],
    );
    await c.query(
      `UPDATE public.distributor_product_mappings SET is_active=false, deleted_at=NOW(), deleted_by=$2, updated_by=$2
       WHERE product_id=$1 AND deleted_at IS NULL`,
      [productId, userId],
    );
    return { id: productId, deleted: true };
  });
}

export async function importCatalogFile(pool, buffer, filename, userId) {
  let rows;
  try {
    rows = parseCSV(buffer, {
      columns: true,
      skip_empty_lines: true,
      bom: true,
      relax_column_count: false,
    });
  } catch (e) {
    throw err(422, `Invalid CSV: ${e.message}`);
  }
  if (rows.length > 5000) throw err(422, "Maximum 5000 data rows per import");

  const distributors = await loadDistributors(pool);
  const states = await loadStates(pool);
  let imported = 0;
  let failed = 0;
  const failures = [];

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    try {
      await tx(async (c) => {
        const b = await one(
          c,
          `SELECT id FROM public.brands WHERE lower(brand_code)=lower($1) AND deleted_at IS NULL`,
          [normalize(row.brand_code)],
        );
        if (!b) throw err(422, "Unknown brand_code");

        const distCode = normalize(row.distributor_code);
        const stateCode = normalize(row.state_code);
        const rel = [];
        const aliases = [];
        if (distCode) {
          const d =
            distributors.find(
              (x) =>
                normalize(x.distributor_code).toLowerCase() ===
                  distCode.toLowerCase() ||
                normalize(x.distributor_name).toLowerCase() ===
                  distCode.toLowerCase(),
            ) ||
            (await one(
              c,
              `SELECT id FROM public.distributors WHERE lower(distributor_code)=lower($1) AND deleted_at IS NULL`,
              [distCode],
            ));
          const did = d?.id != null ? Number(d.id) : null;
          if (!did) throw err(422, "Unknown distributor_code");

          let sid = null;
          if (stateCode) {
            const s =
              states.find(
                (x) => x.state_code === stateCode.toUpperCase(),
              ) ||
              (await one(
                c,
                `SELECT id FROM public.states WHERE state_code=$1 AND deleted_at IS NULL`,
                [stateCode.toUpperCase()],
              ));
            if (!s?.id) throw err(422, "Unknown state_code");
            sid = Number(s.id);
          }
          rel.push({ distributor_id: did, state_ids: sid ? [sid] : [] });
          if (normalize(row.source_sku)) {
            aliases.push({
              distributor_id: did,
              state_id: sid,
              distributor_sku: row.source_sku,
              distributor_product_name: row.source_product_name,
              mapping_status: "PENDING",
            });
          }
        }

        const lineName = normalize(row.product_line);
        let lineId = null;
        if (lineName) {
          let line = await one(
            c,
            `SELECT id FROM public.product_lines WHERE brand_id=$1 AND lower(name)=lower($2) AND deleted_at IS NULL`,
            [b.id, lineName],
          );
          if (!line) {
            line = await one(
              c,
              `INSERT INTO public.product_lines(brand_id,name,created_by,updated_by) VALUES($1,$2,$3,$3) RETURNING id`,
              [b.id, lineName, userId],
            );
          }
          lineId = line.id;
        }

        await saveProductRow(
          c,
          {
            brand_id: b.id,
            product_line_id: lineId,
            sku_code: row.sku_code,
            name: row.name,
            description: row.description,
            size_value: row.size_value || null,
            size_unit: row.size_unit || "ML",
            units_per_case: row.units_per_case || null,
            upc_code: row.upc_code,
            scc_code: row.scc_code,
            inventory_label: row.inventory_label || "Trackable Inventory",
            status: row.status || "ACTIVE",
            relations: rel,
            aliases,
          },
          userId,
        );
      });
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