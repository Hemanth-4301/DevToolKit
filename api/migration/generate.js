import { isRateLimited, clientKeyFor } from "../_lib/rateLimit.js";
import { requireAdminOrFlag } from "../_lib/featureFlags.js";
import { withConnection, friendlyConnectionError } from "../_lib/migration/mssqlClient.js";
import { parseQuery } from "../_lib/migration/parseQuery.js";
import { buildProcScript, createInsertEmitter, tableScriptHead, tableScriptTail } from "../_lib/migration/buildInsert.js";
import { planTables } from "../_lib/migration/resolveTables.js";
import { streamRows } from "../_lib/migration/streamRows.js";
import { decryptCreds } from "../_lib/migration/decryptCreds.js";

// Query *text* is tiny; the output is what scales (rows are streamed, never
// held in memory), so these caps only guard the request itself. The total
// stays under Vercel's 4.5 MB request-body limit.
const MAX_QUERIES = 20_000;
const MAX_TOTAL_QUERY_LENGTH = 4_000_000;

// Marker appended to the stream if something fails after the 200 header has
// already gone out (HTTP can't change status mid-body). The client looks
// for it at the end of the stream.
export const STREAM_ERROR_MARKER = "-- !!MIGRATION_ERROR:";

function validateCreds(creds, label) {
  const { server, database, username, password, port } = creds || {};
  if (
    typeof server !== "string" || !server.trim() ||
    typeof database !== "string" || !database.trim() ||
    typeof username !== "string" || !username.trim() ||
    typeof password !== "string" || !password
  ) {
    return { error: `${label}: server, database, username, and password are all required.` };
  }
  if (port !== undefined && port !== "" && Number.isNaN(Number(port))) {
    return { error: `${label}: port must be a number.` };
  }
  return { creds: { server: server.trim(), database: database.trim(), username: username.trim(), password, port } };
}

function validateBody(body) {
  const { source, target, queries, includeDelete, includeIdentityInsert } = body || {};

  // source/target are already decrypted plain-creds objects by this point
  const sourceValidated = validateCreds(source, "Source database");
  if (sourceValidated.error) return { error: sourceValidated.error };

  let targetCreds = null;
  if (target) {
    const targetValidated = validateCreds(target, "Target database");
    if (targetValidated.error) return { error: targetValidated.error };
    targetCreds = targetValidated.creds;
  }

  if (!Array.isArray(queries) || queries.length === 0) {
    return { error: "At least one query is required." };
  }
  if (queries.length > MAX_QUERIES) {
    return { error: `Too many queries — max ${MAX_QUERIES} per run.` };
  }
  const totalLength = queries.reduce((sum, q) => sum + (typeof q === "string" ? q.length : 0), 0);
  if (totalLength > MAX_TOTAL_QUERY_LENGTH) {
    return { error: "Combined query text is too large." };
  }
  if (queries.some((q) => typeof q !== "string" || !q.trim())) {
    return { error: "Invalid query in list." };
  }

  return {
    source: sourceValidated.creds,
    target: targetCreds,
    queries,
    includeDelete: includeDelete !== false,
    includeIdentityInsert: includeIdentityInsert !== false,
  };
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "Method not allowed." });
  }

  if (isRateLimited(`migration-generate:${clientKeyFor(req)}`, 10)) {
    return res.status(429).json({ error: "Too many requests — please slow down." });
  }

  const session = await requireAdminOrFlag(req, res, "migrationGenerator");
  if (!session) return;

  // Decrypt source and target credential envelopes before validation
  let decryptedBody;
  try {
    const { sourceEnv, targetEnv, ...rest } = req.body || {};
    const source = decryptCreds(sourceEnv);
    const target = targetEnv ? decryptCreds(targetEnv) : null;
    decryptedBody = { ...rest, source, target };
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }

  const validated = validateBody(decryptedBody);
  if (validated.error) {
    return res.status(400).json({ error: validated.error });
  }

  const parsedQueries = [];
  for (const queryText of validated.queries) {
    const parsed = parseQuery(queryText);
    if (parsed.error) {
      return res.status(400).json({ error: parsed.error });
    }
    parsedQueries.push(parsed);
  }

  let aborted = false;
  res.on("close", () => { if (!res.writableFinished) aborted = true; });
  const isAborted = () => aborted;

  try {
    // Streaming migrations can run for minutes — no per-request timeout.
    const noTimeout = { requestTimeout: 0 };
    const run = (sourcePool, targetPool) => generateStream(res, sourcePool, targetPool, parsedQueries, validated, isAborted);

    await withConnection(validated.source, (sourcePool) =>
      validated.target
        ? withConnection(validated.target, (targetPool) => run(sourcePool, targetPool), noTimeout)
        : run(sourcePool, null),
      noTimeout,
    );
    res.end();
  } catch (err) {
    if (res.headersSent) {
      // Mid-stream failure: surface it in-band, then close.
      if (!aborted) {
        console.error("Migration generate failed mid-stream:", err.message);
        const msg = err.userFacing ? err.message : friendlyStreamError(err);
        res.write(`\n${STREAM_ERROR_MARKER} ${msg.replace(/\s+/g, " ")}\n`);
      }
      return res.end();
    }
    if (err.userFacing) {
      return res.status(400).json({ error: err.message });
    }
    console.error("Migration generate failed:", err.message);
    return res.status(400).json({ error: friendlyConnectionError(err) });
  }
}

function friendlyStreamError(err) {
  // Row-read failures after connect are usually bad SQL in the user's
  // SELECT (invalid column, type conversion) — the server's own message is
  // what they need to fix it, and carries no connection details.
  return err?.message ? `Failed while reading rows: ${err.message}` : "Failed while reading rows.";
}

// Buffers small writes into ~64 KB chunks and honours backpressure: when
// the client (or the platform's response buffer) can't keep up, we wait for
// 'drain' instead of piling the script up in memory.
function createSink(res, isAborted) {
  let buf = "";
  const FLUSH_AT = 64 * 1024;
  const flush = async () => {
    if (!buf) return;
    const chunk = buf;
    buf = "";
    if (isAborted()) throw Object.assign(new Error("Client disconnected."), { aborted: true });
    if (!res.write(chunk)) {
      await new Promise((resolve) => {
        const done = () => { res.off("drain", done); res.off("close", done); resolve(); };
        res.once("drain", done);
        res.once("close", done);
      });
    }
  };
  return {
    async push(text) {
      buf += text;
      if (buf.length >= FLUSH_AT) await flush();
    },
    flush,
  };
}

async function generateStream(res, sourcePool, targetPool, parsedQueries, opts, isAborted) {
  // Metadata first, while we can still answer with a proper 4xx JSON error
  // (missing table, column mismatch, ...) — nothing has been sent yet.
  const plans = await planTables(sourcePool, targetPool, parsedQueries);

  res.status(200);
  res.setHeader("Content-Type", "text/plain; charset=utf-8");
  res.setHeader("Cache-Control", "no-store, no-transform");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders?.();

  const sink = createSink(res, isAborted);

  await sink.push([
    "-- ============================================================",
    "-- Generated by DevToolKit Migration Generator",
    "-- Each table below runs inside its own transaction: if any",
    "-- statement for that table fails, its changes are rolled back",
    "-- automatically and the error is re-thrown (script execution",
    "-- stops there). Tables already committed before the failure",
    "-- are NOT affected — review the failed table, fix the issue,",
    "-- and re-run just that section if needed.",
    "-- ============================================================",
    "",
    "",
  ].join("\n"));

  for (let i = 0; i < plans.length; i++) {
    const t = plans[i];
    if (i > 0) await sink.push("\n\n");

    if (t.isProc) {
      await sink.push(buildProcScript(t));
      continue;
    }

    await sink.push(tableScriptHead({ ...t, includeDelete: opts.includeDelete }));
    const emitter = createInsertEmitter({
      schema: t.schema,
      table: t.table,
      columns: t.columns,
      includeIdentityInsert: opts.includeIdentityInsert,
    });
    for await (const rows of streamRows(sourcePool, t.selectText, { isAborted })) {
      for (const stmt of emitter.statementsForBatch(rows)) await sink.push(stmt + "\n");
    }
    for (const stmt of emitter.finishStatements()) await sink.push(stmt + "\n");
    await sink.push(tableScriptTail({
      schema: t.schema,
      table: t.table,
      rowCount: emitter.rowCount,
      hasIdentity: emitter.hasIdentity && opts.includeIdentityInsert,
    }));
    await sink.flush();
  }
  await sink.flush();
}
