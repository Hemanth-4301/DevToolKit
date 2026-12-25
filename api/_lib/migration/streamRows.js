// Rows per batch pulled from the source. 1000 is also SQL Server's hard
// limit on row-value constructors in a single INSERT ... VALUES, so one
// batch maps to (at most) one INSERT statement.
export const BATCH_ROWS = 1000;

// Streams the result of `selectText` from `pool` as arrays of at most
// `batchSize` rows, using the driver's row-streaming mode with real
// backpressure: once a batch is full the underlying request is paused, so
// the source never runs ahead of whoever is consuming (the HTTP response
// or the target database). Memory stays at roughly one or two batches
// regardless of whether the query returns a thousand rows or a hundred
// million — unlike `request.query()`, which buffers the entire recordset.
//
// `isAborted` is polled between batches so a disconnected client stops the
// scan instead of letting it run to completion for nobody.
export async function* streamRows(pool, selectText, { batchSize = BATCH_ROWS, isAborted = () => false } = {}) {
  const request = pool.request();
  request.stream = true;

  let buffer = [];
  const ready = [];
  let done = false;
  let error = null;
  let paused = false;
  let wake = null;

  const notify = () => {
    if (wake) {
      const w = wake;
      wake = null;
      w();
    }
  };

  request.on("row", (row) => {
    buffer.push(row);
    if (buffer.length >= batchSize) {
      ready.push(buffer);
      buffer = [];
      if (!paused) {
        paused = true;
        request.pause();
      }
      notify();
    }
  });
  request.on("error", (err) => {
    error = err;
    notify();
  });
  request.on("done", () => {
    done = true;
    notify();
  });

  request.query(selectText);

  try {
    while (true) {
      if (error) throw error;
      if (isAborted()) throw Object.assign(new Error("Client disconnected."), { aborted: true });

      if (ready.length) {
        yield ready.shift();
        // The consumer has asked for more — let the source flow again once
        // we've drained what's already buffered.
        if (paused && ready.length === 0) {
          paused = false;
          request.resume();
        }
        continue;
      }
      if (done) {
        if (buffer.length) {
          const last = buffer;
          buffer = [];
          yield last;
        }
        return;
      }
      await new Promise((resolve) => {
        wake = resolve;
      });
    }
  } finally {
    // Early exit (error, abort, consumer threw) — stop the server-side scan.
    if (!done) {
      try { request.cancel(); } catch { /* already finished */ }
    }
  }
}
