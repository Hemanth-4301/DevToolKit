const API_BASE = "/api/migration";

async function parseJsonSafe(res) {
  try {
    return await res.json();
  } catch {
    return null;
  }
}

async function request(url, options) {
  let res;
  try {
    res = await fetch(url, { credentials: "same-origin", ...options });
  } catch {
    throw new Error("Network error — check your connection and try again.");
  }

  if (!res.ok) {
    const body = await parseJsonSafe(res);
    throw new Error(body?.error || `Request failed (${res.status}).`);
  }

  return parseJsonSafe(res);
}

// Fetch a signed key-wrap token + raw AES key from the server.
async function fetchEncryptionKey() {
  let res;
  try {
    res = await fetch(`${API_BASE}/creds-key`, { credentials: "same-origin" });
  } catch {
    throw new Error("Network error — could not fetch encryption key.");
  }
  if (!res.ok) {
    const body = await parseJsonSafe(res);
    throw new Error(body?.error || "Failed to fetch encryption key.");
  }
  const { token, keyHex } = await res.json();
  const keyBytes = Uint8Array.from(keyHex.match(/.{2}/g).map((b) => parseInt(b, 16)));
  const cryptoKey = await crypto.subtle.importKey(
    "raw", keyBytes, { name: "AES-GCM" }, false, ["encrypt"],
  );
  return { token, cryptoKey };
}

// Encrypt a credentials object with AES-256-GCM.
// Returns { token, iv, tag, data } — token is opaque, rest are hex strings.
async function encryptCreds(creds, token, cryptoKey) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plain = new TextEncoder().encode(JSON.stringify(creds));
  const cipher = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, cryptoKey, plain);
  const cipherArr = new Uint8Array(cipher);
  const data = cipherArr.slice(0, -16);
  const tag = cipherArr.slice(-16);
  const toHex = (buf) => Array.from(buf).map((b) => b.toString(16).padStart(2, "0")).join("");
  return { token, iv: toHex(iv), tag: toHex(tag), data: toHex(data) };
}

// Encrypt each creds object with its own fresh server-issued key.
async function encryptAll(...credsObjects) {
  return Promise.all(
    credsObjects.map(async (c) => {
      const { token, cryptoKey } = await fetchEncryptionKey();
      return encryptCreds(c, token, cryptoKey);
    }),
  );
}

export async function testMigrationConnection(creds) {
  const [envelope] = await encryptAll(creds);
  return request(`${API_BASE}/test-connection`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(envelope),
  });
}

// Raw fetch that returns the Response so callers can stream the body.
// Non-2xx still comes back as a JSON { error } like `request`.
async function streamingRequest(url, options) {
  let res;
  try {
    res = await fetch(url, { credentials: "same-origin", ...options });
  } catch {
    throw new Error("Network error — check your connection and try again.");
  }
  if (!res.ok) {
    const body = await parseJsonSafe(res);
    throw new Error(body?.error || `Request failed (${res.status}).`);
  }
  if (!res.body) throw new Error("This browser can't read streamed responses.");
  return res;
}

// Must match STREAM_ERROR_MARKER in api/migration/generate.js.
const STREAM_ERROR_MARKER = "-- !!MIGRATION_ERROR:";
const PREVIEW_BYTES = 512 * 1024;
const CONSOLIDATE_BYTES = 8 * 1024 * 1024;

// Streams the generated script. The full script can be gigabytes, so it is
// never turned into one JS string: chunks are folded into a Blob (which the
// browser can back with disk) and only a small preview is decoded for the
// editor. Returns { blob, size, preview, previewTruncated }.
export async function generateMigrationScript({ source, target, queries, includeDelete, includeIdentityInsert, onProgress }) {
  const envelopes = target
    ? await encryptAll(source, target)
    : await encryptAll(source);
  const [sourceEnv, targetEnv] = envelopes;
  const res = await streamingRequest(`${API_BASE}/generate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sourceEnv, targetEnv: target ? targetEnv : null, queries, includeDelete, includeIdentityInsert }),
  });

  const reader = res.body.getReader();
  let blob = new Blob([]);
  let pending = [];
  let pendingBytes = 0;
  let size = 0;
  let previewChunks = [];
  let previewBytes = 0;
  let tail = new Uint8Array(0);
  let lastReport = 0;

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;

    if (previewBytes < PREVIEW_BYTES) {
      previewChunks.push(value);
      previewBytes += value.length;
    }
    // Keep the last couple KB around to look for the in-band error marker.
    const joined = new Uint8Array(tail.length + value.length);
    joined.set(tail);
    joined.set(value, tail.length);
    tail = joined.length > 4096 ? joined.subarray(joined.length - 4096) : joined;

    pending.push(value);
    pendingBytes += value.length;
    if (pendingBytes >= CONSOLIDATE_BYTES) {
      blob = new Blob([blob, ...pending]);
      pending = [];
      pendingBytes = 0;
    }

    const now = Date.now();
    if (onProgress && now - lastReport > 250) {
      lastReport = now;
      onProgress({ bytes: size });
    }
  }
  if (pending.length) blob = new Blob([blob, ...pending]);
  onProgress?.({ bytes: size });

  const tailText = new TextDecoder().decode(tail);
  const at = tailText.lastIndexOf(STREAM_ERROR_MARKER);
  if (at !== -1) {
    const msg = tailText.slice(at + STREAM_ERROR_MARKER.length).trim();
    throw new Error(msg || "Script generation failed part-way through.");
  }

  // Decode only the head of the script for the editor, cut at a line break
  // so we never show half a statement.
  let previewBuf = new Uint8Array(Math.min(previewBytes, PREVIEW_BYTES));
  let off = 0;
  for (const c of previewChunks) {
    if (off >= previewBuf.length) break;
    const part = c.subarray(0, previewBuf.length - off);
    previewBuf.set(part, off);
    off += part.length;
  }
  let preview = new TextDecoder().decode(previewBuf, { stream: size > PREVIEW_BYTES });
  const previewTruncated = size > PREVIEW_BYTES;
  if (previewTruncated) {
    const nl = preview.lastIndexOf("\n");
    if (nl > 0) preview = preview.slice(0, nl);
  }
  return { blob, size, preview, previewTruncated };
}

// Streams execution progress (NDJSON). Calls onProgress({schema,table,rows})
// while a table is running and onResult(result) as each table finishes;
// resolves with the full results array.
export async function executeMigration({ source, target, queries, includeDelete, includeIdentityInsert, onProgress, onResult }) {
  const [sourceEnv, targetEnv] = await encryptAll(source, target);
  const res = await streamingRequest(`${API_BASE}/execute`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sourceEnv, targetEnv, queries, includeDelete, includeIdentityInsert, confirm: true }),
  });

  const results = [];
  let fatal = null;
  let finished = false;
  const handle = (line) => {
    if (!line.trim()) return;
    let evt;
    try { evt = JSON.parse(line); } catch { return; }
    if (evt.type === "progress") onProgress?.(evt);
    else if (evt.type === "result") {
      const { type: _t, ...r } = evt;
      results.push(r);
      onResult?.(r);
    } else if (evt.type === "fatal") fatal = evt.error;
    else if (evt.type === "done") finished = true;
  };

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let nl;
    while ((nl = buf.indexOf("\n")) !== -1) {
      handle(buf.slice(0, nl));
      buf = buf.slice(nl + 1);
    }
  }
  handle(buf);

  if (fatal) throw new Error(fatal);
  if (!finished && !results.some((r) => !r.ok)) {
    // Stream ended without the done marker — typically the platform's
    // function time limit. Don't claim success.
    throw new Error(
      `Connection closed before the run finished (${results.length} table(s) completed). ` +
      "The server may have hit its time limit — tables already shown are committed; re-run the rest.",
    );
  }
  return { results };
}
