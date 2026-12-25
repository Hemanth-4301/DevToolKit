import { isRateLimited, clientKeyFor } from "../_lib/rateLimit.js";
import { requireAdminOrFlag } from "../_lib/featureFlags.js";
import { withConnection, friendlyConnectionError } from "../_lib/migration/mssqlClient.js";
import { parseQuery } from "../_lib/migration/parseQuery.js";
import { planTables } from "../_lib/migration/resolveTables.js";
import { executeTableStatements } from "../_lib/migration/executeTable.js";
import { buildProcScript } from "../_lib/migration/buildInsert.js";
import { decryptCreds } from "../_lib/migration/decryptCreds.js";

// Same caps as generate.js — rows are streamed, so these only guard the
// request body (kept under Vercel's 4.5 MB limit).
const MAX_QUERIES = 20_000;
const MAX_TOTAL_QUERY_LENGTH = 4_000_000;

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
  const { source, target, queries, includeDelete, includeIdentityInsert, confirm } = body || {};

  const sourceValidated = validateCreds(source, "Source database");
  if (sourceValidated.error) return { error: sourceValidated.error };

  // Executing requires an explicit target — running "into itself" isn't
  // a real migration and DELETE+INSERT-ing the source from the source's
  // own just-read rows is a foot-gun this endpoint shouldn't allow.
  const targetValidated = validateCreds(target, "Target database");
  if (targetValidated.error) return { error: targetValidated.error };

  // A second, explicit confirmation flag required in the body (on top of
  // whatever the UI's own confirm dialog does) — belt-and-suspenders
  // against this endpoint ever being called by accident or by a stray
  // retry that doesn't carry real user intent.
  if (confirm !== true) {
    return { error: "Execution must be explicitly confirmed." };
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
    target: targetValidated.creds,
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

  // Tighter than generate/test-connection — this endpoint writes to a
  // real database, so it gets the same ceiling as Code Share's save
  // route rather than a read-like allowance.
  if (isRateLimited(`migration-execute:${clientKeyFor(req)}`, 10)) {
    return res.status(429).json({ error: "Too many requests — please slow down." });
  }

  const session = await requireAdminOrFlag(req, res, "migrationGenerator");
  if (!session) return;

  let decryptedBody;
  try {
    const { sourceEnv, targetEnv, ...rest } = req.body || {};
    const source = decryptCreds(sourceEnv);
    const target = decryptCreds(targetEnv);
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

  // Progress is streamed as newline-delimited JSON so the UI can show live
  // row counts and the connection never sits idle for minutes:
  //   {"type":"progress","schema","table","rows"}   (throttled)
  //   {"type":"result","schema","table","ok",...}   (one per finished table)
  //   {"type":"done"}
  const send = (obj) => { if (!aborted) res.write(JSON.stringify(obj) + "\n"); };
  const noTimeout = { requestTimeout: 0 };

  try {
    await withConnection(validated.source, (sourcePool) =>
      withConnection(validated.target, async (targetPool) => {
        const tables = await planTables(sourcePool, targetPool, parsedQueries);

        // Planning succeeded — from here on we stream.
        res.status(200);
        res.setHeader("Content-Type", "application/x-ndjson; charset=utf-8");
        res.setHeader("Cache-Control", "no-store, no-transform");
        res.setHeader("X-Accel-Buffering", "no");
        res.flushHeaders?.();

        // Tables run sequentially, each in its own transaction (see
        // executeTableStatements) — a failure on one table stops the
        // run and leaves later tables untouched, while every table that
        // already committed stays committed. The stream reports exactly
        // how far it got so the admin knows what to re-run.
        for (const t of tables) {
          if (aborted) return;
          try {
            if (t.isProc) {
              // For stored procedures, run the CREATE OR ALTER PROCEDURE script directly.
              // buildProcScript ends with an SSMS-only "GO" separator the driver can't parse.
              const script = buildProcScript(t).replace(/\r?\nGO\s*$/, "");
              await targetPool.request().batch(script);
              send({ type: "result", schema: t.schema, table: t.table, ok: true, rowsAffected: 0 });
            } else {
              let lastSent = 0;
              const outcome = await executeTableStatements(sourcePool, targetPool, {
                ...t,
                includeDelete: validated.includeDelete,
                includeIdentityInsert: validated.includeIdentityInsert,
                isAborted,
                onProgress: (rows) => {
                  const now = Date.now();
                  if (now - lastSent < 750) return;
                  lastSent = now;
                  send({ type: "progress", schema: t.schema, table: t.table, rows });
                },
              });
              send({ type: "result", ...outcome });
            }
          } catch (err) {
            send({
              type: "result",
              schema: t.schema,
              table: t.table,
              ok: false,
              error: err.tableError?.message || err.message,
            });
            // Stop at the first failure — later tables in the list are
            // simply never attempted, not run-and-ignored.
            return;
          }
        }
      }, noTimeout),
      noTimeout,
    );
    send({ type: "done" });
    return res.end();
  } catch (err) {
    if (res.headersSent) {
      send({ type: "fatal", error: err.userFacing ? err.message : friendlyConnectionError(err) });
      return res.end();
    }
    if (err.userFacing) {
      return res.status(400).json({ error: err.message });
    }
    console.error("Migration execute failed:", err.message);
    return res.status(400).json({ error: friendlyConnectionError(err) });
  }
}
