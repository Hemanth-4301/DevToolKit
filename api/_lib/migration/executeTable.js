import { sql } from "./mssqlClient.js";
import { createInsertEmitter } from "./buildInsert.js";
import { streamRows } from "./streamRows.js";

// Executes one table's migration (DELETE + INSERTs) directly against the
// target via the driver's real transaction API — NOT by running the
// generated script text, since that uses `GO` batch separators which are
// an SSMS-only convention the mssql driver doesn't understand. Same safety
// contract as the generated script's BEGIN TRY/TRANSACTION: any failure
// rolls back everything done for this table and the error propagates, but
// tables already committed (a separate call each) are unaffected.
//
// Rows are streamed from the source in batches and written as multi-row
// INSERTs, so a table with tens of millions of rows never has to fit in
// memory. Reading the next batch overlaps with writing the current one.
export async function executeTableStatements(sourcePool, targetPool, {
  schema,
  table,
  whereClause,
  selectText,
  columns,
  includeDelete = true,
  includeIdentityInsert = true,
  isAborted = () => false,
  onProgress = () => {},
}) {
  const emitter = createInsertEmitter({ schema, table, columns, includeIdentityInsert });

  const transaction = new sql.Transaction(targetPool);
  await transaction.begin();

  const run = (text) => new sql.Request(transaction).batch(text);

  try {
    if (includeDelete) {
      await run(whereClause
        ? `DELETE FROM [${schema}].[${table}] WHERE ${whereClause}`
        : `DELETE FROM [${schema}].[${table}]`);
    }

    // One write in flight at a time (they share a single transaction
    // connection), but the next batch is pulled from the source while it
    // runs.
    // A rejection is captured instead of left dangling, so it can't
    // surface as an unhandled rejection while the next batch is awaited.
    let pending = null;
    let writeError = null;
    const settle = async () => {
      if (pending) await pending;
      if (writeError) throw writeError;
    };
    const write = async (statements) => {
      try {
        for (const stmt of statements) await run(stmt);
        onProgress(emitter.rowCount);
      } catch (err) {
        writeError = err;
      }
    };

    for await (const rows of streamRows(sourcePool, selectText, { isAborted })) {
      const statements = emitter.statementsForBatch(rows);
      await settle();
      pending = write(statements);
    }
    await settle();

    const closing = emitter.finishStatements();
    for (const stmt of closing) await run(stmt);

    await transaction.commit();
    return { schema, table, rowsAffected: emitter.rowCount, ok: true };
  } catch (err) {
    // Always safe to attempt — a transaction that already failed simply
    // rejects the rollback too, which we don't need to surface further
    // since the original error is what matters to the caller.
    await transaction.rollback().catch(() => {});
    const wrapped = new Error(`${schema}.${table}: ${err.message}`);
    wrapped.tableError = { schema, table, message: err.message };
    wrapped.aborted = !!err.aborted;
    throw wrapped;
  }
}
