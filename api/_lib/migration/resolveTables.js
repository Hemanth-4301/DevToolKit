import { sql } from "./mssqlClient.js";

export async function fetchColumns(pool, schema, table) {
  const request = pool.request();
  request.input("schema", sql.NVarChar, schema);
  request.input("table", sql.NVarChar, table);
  const result = await request.query(`
    SELECT
      COLUMN_NAME AS name,
      DATA_TYPE AS dataType,
      COLUMNPROPERTY(OBJECT_ID(QUOTENAME(TABLE_SCHEMA) + '.' + QUOTENAME(TABLE_NAME)), COLUMN_NAME, 'IsIdentity') AS isIdentity
    FROM INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_SCHEMA = @schema AND TABLE_NAME = @table
    ORDER BY ORDINAL_POSITION
  `);
  return result.recordset.map((r) => ({ name: r.name, dataType: r.dataType, isIdentity: !!r.isIdentity }));
}

// Checks sys.objects to find out whether the given name is a table/view or
// a stored procedure. Returns 'table', 'proc', or null (not found).
async function resolveObjectType(pool, schema, name) {
  const req = pool.request();
  req.input("schema", sql.NVarChar, schema);
  req.input("name", sql.NVarChar, name);
  const result = await req.query(`
    SELECT o.type
    FROM sys.objects o
    JOIN sys.schemas s ON o.schema_id = s.schema_id
    WHERE s.name = @schema AND o.name = @name
      AND o.type IN ('U','V','P')
  `);
  if (result.recordset.length === 0) return null;
  const t = result.recordset[0].type.trim();
  if (t === "P") return "proc";
  return "table";
}

// Reads the stored procedure's SQL definition from sys.sql_modules.
async function fetchProcDefinition(pool, schema, proc) {
  const req = pool.request();
  req.input("schema", sql.NVarChar, schema);
  req.input("proc", sql.NVarChar, proc);
  const result = await req.query(`
    SELECT m.definition
    FROM sys.sql_modules m
    JOIN sys.objects o ON m.object_id = o.object_id
    JOIN sys.schemas s ON o.schema_id = s.schema_id
    WHERE s.name = @schema AND o.name = @proc AND o.type = 'P'
  `);
  return result.recordset.length > 0 ? result.recordset[0].definition : null;
}

const METADATA_CONCURRENCY = 8;

// Caches the *promise* for a key so concurrent / repeated lookups of the
// same table (very common when thousands of queries hit a handful of
// tables with different WHERE clauses) cost one round trip total.
function memoized(cache, key, fn) {
  let p = cache.get(key);
  if (!p) {
    p = fn();
    cache.set(key, p);
  }
  return p;
}

// Runs `worker` over `items` with at most `limit` in flight, preserving
// result order.
async function mapLimit(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await worker(items[i], i);
    }
  });
  await Promise.all(runners);
  return results;
}

// Metadata-only planning pass. For each parsed query it resolves what the
// migration consists of — the column list (the target's own column
// types/identity flags when `targetPool` is given, which also catches a
// missing/mismatched column before anything is generated or run), or the
// stored procedure definition — but does NOT read any data rows. Row data
// is streamed later, batch by batch (see streamRows.js), so memory stays
// flat no matter how many rows a query returns. Shared by both the
// generate and execute endpoints so they can never disagree about what a
// table's migration consists of.
export async function planTables(sourcePool, targetPool, parsedQueries) {
  const usingTarget = !!targetPool;
  const objTypeCache = new Map();
  const procCache = new Map();
  const sourceColsCache = new Map();
  const targetColsCache = new Map();

  const planOne = async ({ schema, table, whereClause, selectText, fullTable }) => {
    const key = `${schema}.${table}`.toLowerCase();

    if (fullTable) {
      // For bare names, check what the object actually is in the source DB.
      const objType = await memoized(objTypeCache, key, () => resolveObjectType(sourcePool, schema, table));
      if (!objType) {
        throw Object.assign(
          new Error(`Object not found in source database: ${schema}.${table}`),
          { userFacing: true },
        );
      }
      if (objType === "proc") {
        // Stored procedure — read its definition and output CREATE OR ALTER PROCEDURE.
        const definition = await memoized(procCache, key, () => fetchProcDefinition(sourcePool, schema, table));
        if (!definition) {
          throw Object.assign(
            new Error(`Could not read definition for stored procedure [${schema}].[${table}]. Check permissions on sys.sql_modules.`),
            { userFacing: true },
          );
        }
        return { schema, table, isProc: true, procDefinition: definition };
      }
      // It's a table/view — fall through with SELECT * (no WHERE = full table).
    }

    const sourceColumns = await memoized(sourceColsCache, key, () => fetchColumns(sourcePool, schema, table));
    if (sourceColumns.length === 0) {
      throw Object.assign(new Error(`Table not found in source: ${schema}.${table}`), { userFacing: true });
    }

    let columns = sourceColumns;
    if (usingTarget) {
      const targetColumns = await memoized(targetColsCache, key, () => fetchColumns(targetPool, schema, table));
      if (targetColumns.length === 0) {
        throw Object.assign(new Error(`Table not found in target: ${schema}.${table}`), { userFacing: true });
      }
      const targetByName = new Map(targetColumns.map((c) => [c.name.toLowerCase(), c]));
      const missing = sourceColumns.filter((c) => !targetByName.has(c.name.toLowerCase()));
      if (missing.length > 0) {
        throw Object.assign(
          new Error(`Target table ${schema}.${table} is missing column(s): ${missing.map((c) => c.name).join(", ")}`),
          { userFacing: true },
        );
      }
      columns = sourceColumns.map((c) => targetByName.get(c.name.toLowerCase()));
    }

    return { schema, table, whereClause, selectText, columns };
  };

  return mapLimit(parsedQueries, METADATA_CONCURRENCY, planOne);
}
