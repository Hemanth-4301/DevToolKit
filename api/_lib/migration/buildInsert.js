const STRING_TYPES = new Set(["varchar", "nvarchar", "char", "nchar", "text", "ntext", "xml"]);
const NUMERIC_TYPES = new Set([
  "int", "bigint", "smallint", "tinyint", "decimal", "numeric", "float", "real",
]);
const DATE_TYPES = new Set(["datetime", "datetime2", "date", "smalldatetime", "datetimeoffset", "time"]);
const BINARY_TYPES = new Set(["binary", "varbinary", "image"]);
const MONEY_TYPES = new Set(["money", "smallmoney"]);

function escapeString(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function formatDate(value) {
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return "NULL";
  const pad = (n, len = 2) => String(n).padStart(len, "0");
  const datePart = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
  const timePart = `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}.${pad(d.getUTCMilliseconds(), 3)}`;
  return escapeString(`${datePart} ${timePart}`);
}

function formatBinary(value) {
  const buf = Buffer.isBuffer(value) ? value : Buffer.from(value);
  return `0x${buf.toString("hex").toUpperCase()}`;
}

// Formats a single column value for use inside a VALUES(...) list,
// dispatching on the column's SQL Server data type. NULL is always
// unquoted regardless of type.
export function formatValue(value, dataType) {
  if (value === null || value === undefined) return "NULL";

  const type = String(dataType).toLowerCase();

  if (type === "bit") return value ? "1" : "0";
  if (type === "uniqueidentifier") return escapeString(value);
  if (NUMERIC_TYPES.has(type)) return String(value);
  if (MONEY_TYPES.has(type)) return Number(value).toFixed(4);
  if (DATE_TYPES.has(type)) return formatDate(value);
  if (BINARY_TYPES.has(type)) return formatBinary(value);
  if (STRING_TYPES.has(type)) return escapeString(value);

  // Unknown/exotic type (geometry, geography, sql_variant, ...) — fall
  // back to a quoted string representation rather than failing outright.
  return escapeString(value);
}

// Builds a CREATE OR ALTER PROCEDURE script section for a stored procedure,
// replacing the leading CREATE PROCEDURE with CREATE OR ALTER PROCEDURE so it
// is safe to run on the target whether or not the SP already exists.
export function buildProcScript({ schema, table, procDefinition }) {
  const qualified = `[${schema}].[${table}]`;
  // Replace CREATE PROCEDURE (with optional whitespace/schema prefix) with
  // CREATE OR ALTER PROCEDURE so it is idempotent on the target.
  const normalized = procDefinition.replace(
    /^\s*CREATE\s+(PROC\b|PROCEDURE\b)/im,
    "CREATE OR ALTER PROCEDURE",
  );

  const lines = [];
  lines.push("-- --------------------------------------------------------");
  lines.push(`-- Procedure: ${qualified}`);
  lines.push("-- --------------------------------------------------------");
  lines.push("");
  lines.push(normalized.trimEnd());
  lines.push("");
  lines.push("GO");
  return lines.join("\n");
}

// Soft cap on the size of one INSERT statement's text. Wide rows or
// blob/hex columns could otherwise make a 1000-row statement many MB.
const MAX_INSERT_CHARS = 1_500_000;

function transactionName(schema, table) {
  // SQL Server limits transaction names to 32 characters — truncate and
  // append a short hash so names stay unique even after truncation.
  const raw = `Migrate_${schema}_${table}`.replace(/[^A-Za-z0-9_]/g, "_");
  if (raw.length <= 32) return raw;
  return raw.slice(0, 28) + "_" + Math.abs(
    raw.split("").reduce((h, c) => (Math.imul(31, h) + c.charCodeAt(0)) | 0, 0),
  ).toString(36).slice(0, 3);
}

// Turns batches of rows into SQL statements, shared by the script
// generator (which writes the text out) and the executor (which runs it),
// so the two can never disagree. Rows are consumed batch by batch — nothing
// here needs the whole table in memory.
//
// Multi-row `INSERT ... VALUES (...),(...)` is used instead of one INSERT
// per row: far less text to ship/parse, and an order of magnitude faster
// to execute on the target.
//
// IDENTITY_INSERT is decided per batch: SQL Server rejects an explicit NULL
// identity value, so a batch containing one omits the identity column
// (letting the server assign it) while all-non-null batches keep original
// identity values. ON/OFF is only toggled when the mode actually changes.
export function createInsertEmitter({ schema, table, columns, includeIdentityInsert = true }) {
  const qualified = `${schema}.${table}`;
  const identityCol = columns.find((c) => c.isIdentity);
  const nonIdentityCols = columns.filter((c) => !c.isIdentity);
  const listFor = (cols) => cols.map((c) => `[${c.name}]`).join(",");
  const fullList = listFor(columns);
  const slimList = listFor(nonIdentityCols);
  let identityOn = false;
  let rowCount = 0;

  function* insertsFor(rows, cols, list) {
    let tuples = [];
    let size = 0;
    const flush = () =>
      `  INSERT INTO [${schema}].[${table}](${list})VALUES\n${tuples.join(",\n")}`;
    for (const row of rows) {
      const tuple = "(" + cols.map((c) => formatValue(row[c.name], c.dataType)).join(",") + ")";
      if (tuples.length && size + tuple.length > MAX_INSERT_CHARS) {
        yield flush();
        tuples = [];
        size = 0;
      }
      tuples.push(tuple);
      size += tuple.length + 2;
    }
    if (tuples.length) yield flush();
  }

  return {
    qualified,
    get rowCount() { return rowCount; },
    get hasIdentity() { return !!identityCol; },

    // Statements for one batch of rows, in execution order.
    statementsForBatch(rows) {
      const out = [];
      const useIdentity =
        includeIdentityInsert &&
        !!identityCol &&
        rows.every((r) => r[identityCol.name] !== null && r[identityCol.name] !== undefined);

      if (useIdentity && !identityOn) {
        out.push(`  SET IDENTITY_INSERT ${qualified} ON`);
        identityOn = true;
      } else if (!useIdentity && identityOn) {
        out.push(`  SET IDENTITY_INSERT ${qualified} OFF`);
        identityOn = false;
      }

      const cols = useIdentity || !identityCol ? columns : nonIdentityCols;
      const list = useIdentity || !identityCol ? fullList : slimList;
      for (const stmt of insertsFor(rows, cols, list)) out.push(stmt);
      rowCount += rows.length;
      return out;
    },

    // Statement(s) needed after the last batch (turn IDENTITY_INSERT off).
    finishStatements() {
      if (!identityOn) return [];
      identityOn = false;
      return [`  SET IDENTITY_INSERT ${qualified} OFF`];
    },
  };
}

// Script text that precedes a table's rows: header comment, TRY/BEGIN
// TRANSACTION and the optional DELETE. (Row count isn't known up front
// when streaming, so it is reported by the PRINT after the last INSERT.)
export function tableScriptHead({ schema, table, whereClause, includeDelete = true }) {
  const qualified = `${schema}.${table}`;
  const filterComment = whereClause
    ? `WHERE ${whereClause.replace(/\s*\n\s*/g, " ").replace(/\s+/g, " ").trim()}`
    : "(full table)";
  const txnName = transactionName(schema, table);
  const lines = [
    "-- --------------------------------------------------------",
    `-- Table  : ${qualified}`,
    `-- Filter : ${filterComment}`,
    "-- --------------------------------------------------------",
    "",
    "BEGIN TRY",
    `  BEGIN TRANSACTION ${txnName}`,
    "",
  ];
  if (includeDelete && whereClause !== null) {
    lines.push(whereClause ? `  DELETE FROM ${qualified} WHERE ${whereClause}` : `  DELETE FROM ${qualified}`);
    lines.push("");
  }
  return lines.join("\n") + "\n";
}

// Script text after a table's last INSERT: commit, success PRINT, and the
// CATCH block that rolls the whole table back on any failure.
export function tableScriptTail({ schema, table, rowCount, hasIdentity }) {
  const qualified = `${schema}.${table}`;
  const txnName = transactionName(schema, table);
  const lines = [
    "",
    `  COMMIT TRANSACTION ${txnName}`,
    `  PRINT 'OK: ${qualified} — ${rowCount} row(s) migrated.'`,
    "END TRY",
    "BEGIN CATCH",
    "  DECLARE @ErrMsg NVARCHAR(4000) = ERROR_MESSAGE()",
    "  DECLARE @ErrSev INT = ERROR_SEVERITY()",
    "  DECLARE @ErrSta INT = ERROR_STATE()",
    // XACT_STATE() = 1  → committable, roll back by name
    // XACT_STATE() = -1 → doomed (e.g. FK violation killed it), must ROLLBACK without name
    // XACT_STATE() = 0  → no active transaction, nothing to roll back
    `  IF XACT_STATE() = 1 ROLLBACK TRANSACTION ${txnName}`,
    "  IF XACT_STATE() = -1 ROLLBACK",
  ];
  if (hasIdentity) lines.push(`  SET IDENTITY_INSERT ${qualified} OFF`);
  lines.push(
    `  PRINT 'ROLLED BACK: ${qualified} — ' + @ErrMsg`,
    "  RAISERROR(@ErrMsg, @ErrSev, @ErrSta);",
    "END CATCH",
    "GO",
  );
  return lines.join("\n");
}
