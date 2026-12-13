// Cloudflare Worker: cefar-api
// API do CefarCloud Drive + Painel Admin + Plataforma Desenvolvedor (Banco, Auth, Storage, SQL, API REST)
// Zero dependências Node — compatível direto com GitHub / Cloudflare Workers

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-telegram-init-data, x-web-token, range",
  "Access-Control-Expose-Headers": "Content-Range, Accept-Ranges, Content-Length",
  "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
};

const MIN_PROJECT_BYTES = 10 * 1024 * 1024 * 1024; // 10 GB
const DEFAULT_DEV_QUOTA_BYTES = 500 * 1024 * 1024 * 1024; // 500 GB

const globalSearchFailures = new Map();
const tgFilePathCache = new Map();
const projDbCache = new Map();
const projMetaCache = new Map();
const projRateMap = new Map();

function edgeCacheUrl(key) {
  return `https://cache.cefarcloud.internal/${key}`;
}

async function edgeCacheGetJson(key) {
  try {
    const cache = typeof caches !== "undefined" ? caches.default : null;
    if (!cache) return null;
    const hit = await cache.match(edgeCacheUrl(key));
    if (!hit) return null;
    return await hit.json();
  } catch {
    return null;
  }
}

async function edgeCachePutJson(key, data, ttlSec = 60, ctx = null) {
  try {
    const cache = typeof caches !== "undefined" ? caches.default : null;
    if (!cache) return;
    const res = new Response(JSON.stringify(data), {
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": `public, max-age=${ttlSec}`,
      },
    });
    const p = cache.put(edgeCacheUrl(key), res);
    if (ctx?.waitUntil) ctx.waitUntil(p);
    else await p;
  } catch {}
}

async function edgeCacheDel(key, ctx = null) {
  try {
    const cache = typeof caches !== "undefined" ? caches.default : null;
    if (!cache) return;
    const p = cache.delete(edgeCacheUrl(key));
    if (ctx?.waitUntil) ctx.waitUntil(p);
    else await p;
  } catch {}
}

function invalidateProjectCaches(ref, ctx = null) {
  if (!ref) return;
  projDbCache.delete(ref);
  projMetaCache.delete(ref);
  edgeCacheDel(`proj-db/${ref}`, ctx);
  edgeCacheDel(`proj-meta/${ref}`, ctx);
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...CORS_HEADERS, "Content-Type": "application/json; charset=utf-8" },
  });
}

function sbHeaders(env, extra = {}) {
  const key = env.SUPABASE_SECRET_KEY || "";
  const h = {
    apikey: key,
    "Content-Type": "application/json",
    Accept: "application/json",
    ...extra,
  };
  if (!key.startsWith("sb_")) {
    h["Authorization"] = `Bearer ${key}`;
  }
  return h;
}

async function sbFetch(env, path, init = {}) {
  const base = (env.SUPABASE_URL || "").replace(/\/+$/, "");
  const res = await fetch(`${base}/rest/v1/${path}`, {
    ...init,
    headers: sbHeaders(env, init.headers || {}),
  });
  const text = await res.text();
  let parsed = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
  }
  if (!res.ok) {
    throw new Error(parsed?.message || `Supabase HTTP ${res.status}`);
  }
  return parsed;
}

async function sbRpc(env, fn, params = {}) {
  return sbFetch(env, `rpc/${fn}`, { method: "POST", body: JSON.stringify(params) });
}

const MULTIPART_CHUNK_BYTES = 18 * 1024 * 1024;

function maskBotToken(tok) {
  const s = String(tok || "");
  if (s.length < 14) return "••••••";
  return `${s.slice(0, 8)}••••${s.slice(-5)}`;
}

async function tgCallWithToken(botToken, method, body) {
  const res = await fetch(`https://api.telegram.org/bot${botToken}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  if (!data.ok) {
    const err = new Error(data.description || `Telegram ${data.error_code}`);
    if (data.error_code === 429 && data.parameters?.retry_after) {
      err.retryAfter = Number(data.parameters.retry_after);
    }
    throw err;
  }
  return data.result;
}

async function tgCall(env, method, body) {
  return tgCallWithToken(env.BOT_TOKEN, method, body);
}

async function getAvailableBotTokens(env, groupId = null) {
  const list = [];
  try {
    const ops = await sbFetch(env, "bot_operators?status=eq.active&order=requests_count.asc&limit=20");
    const nowMs = Date.now();
    for (const op of ops) {
      if (op.cooldown_until && new Date(op.cooldown_until).getTime() > nowMs) continue;
      if (groupId && Array.isArray(op.verified_groups) && op.verified_groups.length && !op.verified_groups.includes(groupId)) {
        continue;
      }
      if (op.bot_token) list.push({ id: op.id, token: op.bot_token });
    }
  } catch {}
  if (env.BOT_TOKEN && !list.some((x) => x.token === env.BOT_TOKEN)) {
    list.push({ id: null, token: env.BOT_TOKEN });
  }
  return list;
}

async function getCachedTgFilePath(env, tgFileId, botToken = null) {
  const now = Date.now();
  const cached = tgFilePathCache.get(tgFileId);
  if (cached && cached.exp > now) return cached;
  const edgeKey = `tg-fpath/${encodeURIComponent(tgFileId)}`;
  if (!botToken) {
    const edgeHit = await edgeCacheGetJson(edgeKey);
    if (edgeHit && edgeHit.path && edgeHit.token && Number(edgeHit.exp || 0) > now) {
      tgFilePathCache.set(tgFileId, edgeHit);
      return edgeHit;
    }
  }
  const tok = botToken || env.BOT_TOKEN;
  const fInfo = await tgCallWithToken(tok, "getFile", { file_id: tgFileId });
  const entry = { path: fInfo.file_path, token: tok, exp: now + 45 * 60 * 1000 };
  tgFilePathCache.set(tgFileId, entry);
  if (!botToken) {
    edgeCachePutJson(edgeKey, entry, 2700);
  }
  if (tgFilePathCache.size > 500) {
    const firstKey = tgFilePathCache.keys().next().value;
    if (firstKey) tgFilePathCache.delete(firstKey);
  }
  return entry;
}

async function hmacSha256Bytes(keyBytes, msg) {
  const cryptoKey = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", cryptoKey, new TextEncoder().encode(msg));
  return new Uint8Array(sig);
}

function toHex(bytes) {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function randToken(prefix, len = 28) {
  const chars = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
  const arr = new Uint8Array(len);
  crypto.getRandomValues(arr);
  let out = prefix;
  for (let i = 0; i < len; i++) out += chars[arr[i] % chars.length];
  return out;
}

async function sha256Hex(str) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(str || "")));
  return toHex(new Uint8Array(buf));
}

async function constantTimeEqual(a, b) {
  const ha = await sha256Hex(a);
  const hb = await sha256Hex(b);
  let diff = 0;
  for (let i = 0; i < ha.length; i++) diff |= ha.charCodeAt(i) ^ hb.charCodeAt(i);
  return diff === 0;
}

async function hashUserPassword(password, salt) {
  const s = salt || randToken("", 12);
  const h = await sha256Hex(`${s}:${password}`);
  return `sha256$${s}$${h}`;
}

async function verifyUserPassword(password, stored) {
  const parts = String(stored || "").split("$");
  if (parts.length !== 3 || parts[0] !== "sha256") return false;
  const expected = await hashUserPassword(password, parts[1]);
  return constantTimeEqual(expected, stored);
}

async function signDevJwt(env, payload) {
  const header = btoa(JSON.stringify({ alg: "HS256", typ: "JWT" })).replaceAll("=", "");
  const body = btoa(JSON.stringify(payload)).replaceAll("=", "");
  const sig = toHex(await hmacSha256Bytes(new TextEncoder().encode(env.BOT_TOKEN || "cefar"), `${header}.${body}`));
  return `${header}.${body}.${sig}`;
}

async function verifyDevJwt(env, token) {
  const parts = String(token || "").split(".");
  if (parts.length !== 3) return null;
  const expected = toHex(await hmacSha256Bytes(new TextEncoder().encode(env.BOT_TOKEN || "cefar"), `${parts[0]}.${parts[1]}`));
  if (expected !== parts[2]) return null;
  try {
    const pad = parts[1].length % 4 === 0 ? "" : "=".repeat(4 - (parts[1].length % 4));
    const payload = JSON.parse(atob(parts[1] + pad));
    if (payload.exp && Date.now() / 1000 > payload.exp) return null;
    return payload;
  } catch {
    return null;
  }
}

async function verifyTelegramInitData(env, initData) {
  if (!initData || !env.BOT_TOKEN) return null;
  const params = new URLSearchParams(initData);
  const hash = params.get("hash");
  if (!hash) return null;
  params.delete("hash");

  const pairs = [];
  for (const [k, v] of Array.from(params.entries()).sort(([a], [b]) => a.localeCompare(b))) {
    pairs.push(`${k}=${v}`);
  }
  const dataCheckString = pairs.join("\n");

  const secretKey = await hmacSha256Bytes(new TextEncoder().encode("WebAppData"), env.BOT_TOKEN);
  const calc = toHex(await hmacSha256Bytes(secretKey, dataCheckString));
  if (calc !== hash.toLowerCase()) return null;

  const authDate = Number(params.get("auth_date") ?? "0");
  if (authDate > 0 && Math.floor(Date.now() / 1000) - authDate > 86400) {
    return null;
  }
  const userJson = params.get("user");
  if (!userJson) return null;
  const u = JSON.parse(userJson);
  return { id: Number(u.id), username: u.username };
}

function generateFileCode() {
  const alpha = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
  let out = "CF-";
  const arr = new Uint8Array(6);
  crypto.getRandomValues(arr);
  for (let i = 0; i < 6; i++) out += alpha[arr[i] % alpha.length];
  return out;
}

function sanitizeIdent(raw) {
  return String(raw || "").trim().toLowerCase().replace(/[^a-z0-9_]/g, "").slice(0, 40);
}

function sanitizeFolder(raw) {
  return raw.trim().toLowerCase().replace(/[^a-z0-9_-]/g, "").slice(0, 30);
}

async function audit(env, adminId, action, target, details = {}) {
  await sbFetch(env, "admin_audit", {
    method: "POST",
    headers: { Prefer: "return=minimal" },
    body: JSON.stringify({ admin_id: adminId, action, target: target ?? null, details }),
  }).catch(() => {});
}

async function deleteFileEverywhere(env, fileRow, adminId, banHash = false, banReason) {
  const chunks = await sbFetch(env, `file_chunks?file_id=eq.${fileRow.id}`);
  const groupIds = new Set();
  const chunkIds = [];
  for (const c of chunks) {
    groupIds.add(c.group_id);
    chunkIds.push(c.id);
  }
  let replicas = [];
  if (chunkIds.length > 0) {
    replicas = await sbFetch(env, `chunk_replicas?chunk_id=in.(${chunkIds.join(",")})`);
    for (const r of replicas) groupIds.add(r.group_id);
  }
  const groupChatMap = new Map();
  if (groupIds.size > 0) {
    const groups = await sbFetch(env, `storage_groups?id=in.(${Array.from(groupIds).join(",")})&select=id,chat_id`);
    for (const g of groups) groupChatMap.set(g.id, g.chat_id);
  }
  for (const r of replicas) {
    const cid = groupChatMap.get(r.group_id);
    if (cid) await tgCall(env, "deleteMessage", { chat_id: cid, message_id: r.message_id }).catch(() => {});
  }
  for (const c of chunks) {
    const cid = groupChatMap.get(c.group_id);
    if (cid) await tgCall(env, "deleteMessage", { chat_id: cid, message_id: c.message_id }).catch(() => {});
  }
  if (chunkIds.length > 0) {
    await sbFetch(env, `file_chunks?file_id=eq.${fileRow.id}`, { method: "DELETE" });
  }
  if (banHash) {
    for (const h of [fileRow.fingerprint, fileRow.sha256].filter(Boolean)) {
      await sbFetch(env, "banned_hashes?on_conflict=hash", {
        method: "POST",
        headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
        body: JSON.stringify({ hash: h, reason: banReason || "Removido por moderação", created_by: adminId ?? null }),
      });
    }
  }
  if (fileRow.status !== "deleted") {
    await sbFetch(env, `files?id=eq.${fileRow.id}`, {
      method: "PATCH",
      body: JSON.stringify({ status: "deleted", deleted_at: new Date().toISOString() }),
    });
    if (Number(fileRow.size_bytes) > 0) {
      await sbRpc(env, "release_quota", { p_user: fileRow.user_id, p_bytes: Number(fileRow.size_bytes) });
    }
  }
}

// ---------------------------------------------------------------------
// Executor SQL seguro para tabelas virtuais do projeto (dev_tables + dev_rows)
// ---------------------------------------------------------------------
function parseSqlVal(raw) {
  const s = raw.trim();
  if (/^null$/i.test(s)) return null;
  if (/^true$/i.test(s)) return true;
  if (/^false$/i.test(s)) return false;
  if (/^now\(\)$/i.test(s)) return new Date().toISOString();
  if (/^'.*'$/.test(s) || /^".*"$/.test(s)) return s.slice(1, -1).replace(/''/g, "'");
  if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s);
  return s;
}

function splitSqlArgs(str) {
  const out = [];
  let cur = "";
  let quote = null;
  let depth = 0;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (quote) {
      cur += ch;
      if (ch === quote && str[i + 1] !== quote) quote = null;
      else if (ch === quote && str[i + 1] === quote) {
        cur += str[++i];
      }
      continue;
    }
    if (ch === "'" || ch === '"') quote = ch;
    else if (ch === "(") depth++;
    else if (ch === ")") depth--;
    else if (ch === "," && depth === 0) {
      out.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

function matchWhereClause(rowObj, whereStr) {
  if (!whereStr) return true;
  const parts = whereStr.split(/\s+AND\s+/i);
  for (const part of parts) {
    const m = part.trim().match(/^([a-zA-Z0-9_]+)\s*(=|!=|<>|>|<|>=|<=|ILIKE|LIKE)\s*(.+)$/i);
    if (!m) continue;
    const col = m[1];
    const op = m[2].toUpperCase();
    const expected = parseSqlVal(m[3]);
    const actual = rowObj[col];
    if (op === "=") {
      if (String(actual) !== String(expected)) return false;
    } else if (op === "!=" || op === "<>") {
      if (String(actual) === String(expected)) return false;
    } else if (op === ">") {
      if (!(Number(actual) > Number(expected))) return false;
    } else if (op === "<") {
      if (!(Number(actual) < Number(expected))) return false;
    } else if (op === ">=") {
      if (!(Number(actual) >= Number(expected))) return false;
    } else if (op === "<=") {
      if (!(Number(actual) <= Number(expected))) return false;
    } else if (op === "ILIKE" || op === "LIKE") {
      const needle = String(expected || "").replace(/%/g, "").toLowerCase();
      if (!String(actual || "").toLowerCase().includes(needle)) return false;
    }
  }
  return true;
}

function maskSecretValue(val) {
  const s = String(val || "");
  if (s.length <= 6) return "••••••";
  return `${s.slice(0, 3)}••••${s.slice(-3)}`;
}

async function loadProjectDb(env, project, ctx = null) {
  if (!project.db_tg_file_id) {
    return {
      tables: {},
      auth_users: [],
      env_vars: [],
      auth_providers: {},
      edge_functions: [],
      compute: { warm_cache: true, rate_limit_rpm: 120 },
      realtime_events: [],
      webhooks: [],
      cron_jobs: [],
      saved_queries: [],
      bucket_policies: {},
      triggers: [],
    };
  }
  const cached = projDbCache.get(project.project_ref);
  if (cached && cached.tgFileId === project.db_tg_file_id && cached.db?.compute?.warm_cache !== false) {
    return structuredClone(cached.db);
  }
  const edgeHit = await edgeCacheGetJson(`proj-db/${project.project_ref}`);
  if (edgeHit && edgeHit.tgFileId === project.db_tg_file_id && edgeHit.db?.compute?.warm_cache !== false) {
    projDbCache.set(project.project_ref, { tgFileId: project.db_tg_file_id, db: structuredClone(edgeHit.db) });
    return edgeHit.db;
  }
  const info = await getCachedTgFilePath(env, project.db_tg_file_id);
  const res = await fetch(`https://api.telegram.org/file/bot${info.token}/${info.path}`);
  if (!res.ok) {
    tgFilePathCache.delete(project.db_tg_file_id);
    throw new Error("Erro ao ler banco de dados no grupo do Telegram.");
  }
  const parsed = await res.json();
  const db = {
    tables: parsed?.tables && typeof parsed.tables === "object" ? parsed.tables : {},
    auth_users: Array.isArray(parsed?.auth_users) ? parsed.auth_users : [],
    env_vars: Array.isArray(parsed?.env_vars) ? parsed.env_vars : [],
    auth_providers: parsed?.auth_providers && typeof parsed.auth_providers === "object" ? parsed.auth_providers : {},
    edge_functions: Array.isArray(parsed?.edge_functions) ? parsed.edge_functions : [],
    compute: parsed?.compute && typeof parsed.compute === "object"
      ? { warm_cache: parsed.compute.warm_cache !== false, rate_limit_rpm: Number(parsed.compute.rate_limit_rpm || 120) }
      : { warm_cache: true, rate_limit_rpm: 120 },
    realtime_events: Array.isArray(parsed?.realtime_events) ? parsed.realtime_events.slice(0, 60) : [],
    webhooks: Array.isArray(parsed?.webhooks) ? parsed.webhooks : [],
    cron_jobs: Array.isArray(parsed?.cron_jobs) ? parsed.cron_jobs : [],
    saved_queries: Array.isArray(parsed?.saved_queries) ? parsed.saved_queries : [],
    bucket_policies: parsed?.bucket_policies && typeof parsed.bucket_policies === "object" ? parsed.bucket_policies : {},
    triggers: Array.isArray(parsed?.triggers) ? parsed.triggers : [],
  };
  if (db.compute.warm_cache !== false) {
    projDbCache.set(project.project_ref, { tgFileId: project.db_tg_file_id, db: structuredClone(db) });
    edgeCachePutJson(`proj-db/${project.project_ref}`, { tgFileId: project.db_tg_file_id, db }, 300, ctx);
  }
  return db;
}

function primeProjectDbCaches(project, db, ctx = null) {
  if (!project?.project_ref || db?.compute?.warm_cache === false) return;
  projDbCache.set(project.project_ref, { tgFileId: project.db_tg_file_id, db: structuredClone(db) });
  edgeCachePutJson(`proj-db/${project.project_ref}`, { tgFileId: project.db_tg_file_id, db }, 300, ctx);
}

function recordRealtimeEvent(db, tableName, eventType, rowObj, channel = "db") {
  db.realtime_events = Array.isArray(db.realtime_events) ? db.realtime_events : [];
  db.realtime_events.unshift({
    id: crypto.randomUUID(),
    table: tableName || null,
    channel,
    event: eventType,
    row: rowObj ?? null,
    ts: Date.now(),
    created_at: new Date().toISOString(),
  });
  if (db.realtime_events.length > 60) db.realtime_events.length = 60;
}

function dispatchProjectWebhooks(env, ctx, db, eventName, payload) {
  const hooks = (db.webhooks || []).filter((w) => w.enabled && Array.isArray(w.events) && w.events.includes(eventName));
  if (!hooks.length || !ctx?.waitUntil) return;
  for (const h of hooks) {
    ctx.waitUntil(
      fetch(h.url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-cefar-event": eventName,
          ...(h.secret ? { "x-cefar-secret": h.secret } : {}),
        },
        body: JSON.stringify({ event: eventName, timestamp: new Date().toISOString(), payload }),
      }).catch(() => {}),
    );
  }
}

async function executeProjectEdgeFunction(env, proj, db, fnObj, reqPayload, isTest = false) {
  const envMap = {};
  for (const v of (db.env_vars || [])) envMap[v.key] = v.value;

  const interpolate = (str) =>
    String(str || "").replace(/\{\{ENV\.([A-Z0-9_]+)\}\}/g, (_, k) => String(envMap[k] ?? ""));

  let upstreamData = null;
  let upstreamStatus = 200;
  if (fnObj.target_url) {
    const targetUrl = interpolate(fnObj.target_url);
    const fMethod = (fnObj.forward_method || "POST").toUpperCase();
    const fHeaders = { "Content-Type": "application/json" };
    if (fnObj.auth_header_name && fnObj.auth_header_value) {
      fHeaders[fnObj.auth_header_name] = interpolate(fnObj.auth_header_value);
    }
    const fOpts = { method: fMethod, headers: fHeaders };
    if (fMethod !== "GET" && fMethod !== "HEAD") {
      fOpts.body = JSON.stringify(reqPayload ?? {});
    }
    const fRes = await fetch(targetUrl, fOpts);
    upstreamStatus = fRes.status;
    const txt = await fRes.text();
    try { upstreamData = JSON.parse(txt); } catch { upstreamData = txt; }
  }

  let savedRow = null;
  if (fnObj.save_table && db.tables?.[fnObj.save_table]) {
    const tbl = db.tables[fnObj.save_table];
    const nowIso = new Date().toISOString();
    const rowData = {
      ...(reqPayload && typeof reqPayload === "object" ? reqPayload : { input: reqPayload }),
      ...(upstreamData && typeof upstreamData === "object" ? { api_response: upstreamData } : {}),
    };
    const row = { id: tbl.nextId++, data: rowData, created_at: nowIso, updated_at: nowIso };
    tbl.rows.unshift(row);
    savedRow = { id: row.id, ...row.data, created_at: row.created_at };
  }

  fnObj.invocations = Number(fnObj.invocations || 0) + 1;
  fnObj.last_run_at = new Date().toISOString();
  await saveProjectDb(env, proj, db);

  return {
    ok: upstreamStatus < 400,
    function: fnObj.slug,
    test: isTest,
    upstream_status: fnObj.target_url ? upstreamStatus : null,
    upstream_data: upstreamData,
    saved_row: savedRow,
    input: reqPayload,
  };
}

async function saveProjectDb(env, project, db) {
  const jsonText = JSON.stringify(db);
  const bytes = new TextEncoder().encode(jsonText);
  const newDbBytes = bytes.byteLength;
  const otherUsed = Math.max(0, Number(project.used_bytes || 0) - Number(project.db_size_bytes || 0));
  if (otherUsed + newDbBytes > Number(project.dedicated_bytes)) {
    throw new Error("Cota dedicada do projeto esgotada.");
  }

  let grp = null;
  if (project.db_group_id) {
    grp = (await sbFetch(env, `storage_groups?id=eq.${project.db_group_id}&status=eq.active&limit=1`))[0] || null;
  }
  if (!grp) {
    const groups = await sbFetch(env, `storage_groups?kind=eq.storage&status=eq.active&order=items_count.asc&limit=10`);
    if (!groups.length) throw new Error("Nenhum grupo de armazenamento ativo no Telegram.");
    grp = groups[Math.floor(Math.random() * groups.length)];
  }

  const tgForm = new FormData();
  tgForm.append("chat_id", String(grp.chat_id));
  tgForm.append("caption", `CefarCloud DB · ${project.name} (${project.project_ref})`);
  tgForm.append("document", new Blob([bytes], { type: "application/json" }), `cefar_db_${project.project_ref}.json`);

  const tgRes = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/sendDocument`, { method: "POST", body: tgForm });
  const tgData = await tgRes.json();
  if (!tgData.ok) throw new Error(tgData.description || "Falha ao salvar banco no grupo do Telegram.");

  const newMsgId = tgData.result.message_id;
  const newTgFileId = tgData.result.document?.file_id || null;
  const oldGroupId = project.db_group_id;
  const oldMsgId = project.db_message_id;

  const newUsed = otherUsed + newDbBytes;
  await sbFetch(env, `dev_projects?id=eq.${project.id}`, {
    method: "PATCH",
    body: JSON.stringify({
      db_group_id: grp.id,
      db_message_id: newMsgId,
      db_tg_file_id: newTgFileId,
      db_size_bytes: newDbBytes,
      used_bytes: newUsed,
    }),
  });

  if (oldGroupId && oldMsgId) {
    const oldGrp = oldGroupId === grp.id ? grp : (await sbFetch(env, `storage_groups?id=eq.${oldGroupId}&limit=1`))[0];
    if (oldGrp) {
      await tgCall(env, "deleteMessage", { chat_id: oldGrp.chat_id, message_id: oldMsgId }).catch(() => {});
    }
  }

  project.db_group_id = grp.id;
  project.db_message_id = newMsgId;
  project.db_tg_file_id = newTgFileId;
  project.db_size_bytes = newDbBytes;
  project.used_bytes = newUsed;
  projMetaCache.set(project.project_ref, { proj: { ...project }, exp: Date.now() + 30000 });
  const curCache = projDbCache.get(project.project_ref);
  if (curCache) {
    curCache.tgFileId = newTgFileId;
  } else {
    projDbCache.set(project.project_ref, { tgFileId: newTgFileId, db: structuredClone(db) });
  }
  if (db?.compute?.warm_cache !== false) {
    await Promise.all([
      edgeCachePutJson(`proj-meta/${project.project_ref}`, project, 60),
      edgeCachePutJson(`proj-db/${project.project_ref}`, { tgFileId: newTgFileId, db: curCache ? curCache.db : db }, 300),
    ]);
  }
}

function validateAndCoerceRow(tbl, rowData, isInsert = true, excludeId = null) {
  const out = { ...(rowData && typeof rowData === "object" ? rowData : {}) };
  for (const col of tbl.columns || []) {
    const cname = col.name;
    let val = out[cname];
    if (isInsert && (val === undefined || val === null || val === "") && col.default !== undefined) {
      val = col.default === "now()" ? new Date().toISOString() : col.default;
      out[cname] = val;
    }
    if (col.nullable === false && (val === undefined || val === null || val === "")) {
      if (isInsert || cname in out) throw new Error(`Coluna '${cname}' não pode ser nula (NOT NULL).`);
    }
    if (val !== undefined && val !== null && val !== "") {
      const t = String(col.type || "text").toLowerCase();
      if (t.includes("int") || t === "number" || t === "numeric" || t === "float") {
        const n = Number(val);
        if (Number.isNaN(n)) throw new Error(`Coluna '${cname}' exige um número válido.`);
        out[cname] = n;
      } else if (t.includes("bool")) {
        out[cname] = val === true || val === "true" || val === 1 || val === "1";
      } else if (t.includes("json") && typeof val === "string") {
        try { out[cname] = JSON.parse(val); } catch { throw new Error(`Coluna '${cname}' exige JSON válido.`); }
      }
      if (col.unique) {
        const dup = (tbl.rows || []).find((r) => r.id !== excludeId && String(r.data?.[cname] ?? "") === String(out[cname]));
        if (dup) throw new Error(`Valor duplicado para coluna única '${cname}'.`);
      }
    }
  }
  return out;
}

function matchRestFilter(val, rawExpr) {
  const expr = String(rawExpr ?? "");
  const sVal = val === undefined || val === null ? "" : String(val);
  if (expr.startsWith("eq.")) return sVal === expr.slice(3);
  if (expr.startsWith("neq.")) return sVal !== expr.slice(4);
  if (expr.startsWith("gt.")) return Number(val) > Number(expr.slice(3));
  if (expr.startsWith("gte.")) return Number(val) >= Number(expr.slice(4));
  if (expr.startsWith("lt.")) return Number(val) < Number(expr.slice(3));
  if (expr.startsWith("lte.")) return Number(val) <= Number(expr.slice(4));
  if (expr.startsWith("ilike.") || expr.startsWith("like.")) {
    const pat = expr.replace(/^i?like\./, "").replaceAll("%", "");
    return expr.startsWith("ilike.") ? sVal.toLowerCase().includes(pat.toLowerCase()) : sVal.includes(pat);
  }
  return sVal === expr;
}

function fireProjectTriggers(env, proj, db, ctx, tableName, eventType, payload) {
  const matches = (db.triggers || []).filter(
    (tr) => tr.enabled !== false && tr.table === tableName && (tr.event === eventType || tr.event === "*"),
  );
  if (!matches.length || !ctx?.waitUntil) return;
  for (const tr of matches) {
    const fnObj = (db.edge_functions || []).find((f) => f.slug === tr.function_slug);
    if (fnObj) {
      ctx.waitUntil(executeProjectEdgeFunction(env, proj, db, fnObj, { trigger: tr.id, event: eventType, table: tableName, ...payload }, true).catch(() => {}));
    }
  }
}

async function runProjectSql(env, project, sqlText) {
  const stmts = String(sqlText || "")
    .split(";")
    .map((s) => s.replace(/--.*$/gm, "").trim())
    .filter(Boolean);
  if (!stmts.length) throw new Error("Digite pelo menos um comando SQL.");

  const db = await loadProjectDb(env, project);
  let dirty = false;
  let lastResult = { message: "Executado.", rows: [], columns: [] };

  for (const stmt of stmts) {
    // SHOW TABLES
    if (/^SHOW\s+TABLES$/i.test(stmt)) {
      const tbls = Object.values(db.tables).sort((a, b) => a.name.localeCompare(b.name));
      lastResult = {
        message: `${tbls.length} tabela(s) encontrada(s).`,
        columns: ["name", "columns_count", "rows_count", "created_at"],
        rows: tbls.map((t) => ({
          name: t.name,
          columns_count: (t.columns || []).length,
          rows_count: (t.rows || []).length,
          created_at: t.created_at,
        })),
      };
      continue;
    }

    // CREATE TABLE [IF NOT EXISTS] nome (col tipo, ...)
    const createM = stmt.match(/^CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:public\.)?([a-zA-Z0-9_]+)\s*\(([\s\S]+)\)$/i);
    if (createM) {
      const tName = sanitizeIdent(createM[1]);
      if (!tName) throw new Error("Nome de tabela inválido.");
      const colDefs = splitSqlArgs(createM[2]);
      const cols = [];
      for (const def of colDefs) {
        if (/^(PRIMARY\s+KEY|CONSTRAINT|UNIQUE|FOREIGN\s+KEY)/i.test(def)) continue;
        const tok = def.trim().split(/\s+/);
        const cname = sanitizeIdent(tok[0]);
        const ctype = (tok[1] || "text").toLowerCase();
        if (cname) cols.push({ name: cname, type: ctype, nullable: !/NOT\s+NULL/i.test(def) });
      }
      if (db.tables[tName]) {
        if (/IF\s+NOT\s+EXISTS/i.test(stmt)) {
          lastResult = { message: `Tabela '${tName}' já existe.`, rows: [], columns: [] };
          continue;
        }
        throw new Error(`Tabela '${tName}' já existe.`);
      }
      db.tables[tName] = { name: tName, columns: cols, nextId: 1, rows: [], created_at: new Date().toISOString() };
      dirty = true;
      lastResult = { message: `Tabela '${tName}' criada com ${cols.length} coluna(s).`, rows: [], columns: [] };
      continue;
    }

    // ALTER TABLE nome ADD COLUMN col tipo
    const alterM = stmt.match(/^ALTER\s+TABLE\s+(?:public\.)?([a-zA-Z0-9_]+)\s+ADD\s+(?:COLUMN\s+)?([a-zA-Z0-9_]+)(?:\s+([a-zA-Z0-9_]+))?$/i);
    if (alterM) {
      const tName = sanitizeIdent(alterM[1]);
      const cName = sanitizeIdent(alterM[2]);
      const cType = (alterM[3] || "text").toLowerCase();
      const tbl = db.tables[tName];
      if (!tbl) throw new Error(`Tabela '${tName}' não existe.`);
      if (!cName) throw new Error("Nome de coluna inválido.");
      tbl.columns = tbl.columns || [];
      if (!tbl.columns.some((c) => c.name === cName)) {
        tbl.columns.push({ name: cName, type: cType, nullable: true });
        dirty = true;
      }
      lastResult = { message: `Coluna '${cName}' adicionada em '${tName}'.`, rows: [], columns: [] };
      continue;
    }

    // DROP TABLE [IF EXISTS] nome
    const dropM = stmt.match(/^DROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:public\.)?([a-zA-Z0-9_]+)$/i);
    if (dropM) {
      const tName = sanitizeIdent(dropM[1]);
      if (db.tables[tName]) {
        delete db.tables[tName];
        dirty = true;
      }
      lastResult = { message: `Tabela '${tName}' removida.`, rows: [], columns: [] };
      continue;
    }

    // INSERT INTO nome (c1, c2) VALUES (v1, v2)
    const insM = stmt.match(/^INSERT\s+INTO\s+(?:public\.)?([a-zA-Z0-9_]+)\s*\(([^)]+)\)\s*VALUES\s*\(([\s\S]+)\)$/i);
    if (insM) {
      const tName = sanitizeIdent(insM[1]);
      const tbl = db.tables[tName];
      if (!tbl) throw new Error(`Tabela '${tName}' não existe.`);
      const colNames = splitSqlArgs(insM[2]).map(sanitizeIdent);
      const vals = splitSqlArgs(insM[3]).map(parseSqlVal);
      const dataObj = {};
      colNames.forEach((c, idx) => {
        if (c) dataObj[c] = vals[idx] ?? null;
      });
      const nowIso = new Date().toISOString();
      const row = { id: tbl.nextId++, data: dataObj, created_at: nowIso, updated_at: nowIso };
      tbl.rows.unshift(row);
      dirty = true;
      const flat = { id: row.id, ...row.data, created_at: row.created_at };
      lastResult = { message: `1 linha inserida em '${tName}'.`, columns: Object.keys(flat), rows: [flat] };
      continue;
    }

    // SELECT ... FROM t1 JOIN t2 ON t1.c1 = t2.c2 [LIMIT n]
    const joinM = stmt.match(
      /^SELECT\s+([\s\S]+?)\s+FROM\s+(?:public\.)?([a-zA-Z0-9_]+)\s+(?:INNER\s+|LEFT\s+)?JOIN\s+(?:public\.)?([a-zA-Z0-9_]+)\s+ON\s+([a-zA-Z0-9_.]+)\s*=\s*([a-zA-Z0-9_.]+)(?:\s+LIMIT\s+(\d+))?$/i,
    );
    if (joinM) {
      const t1 = sanitizeIdent(joinM[2]);
      const t2 = sanitizeIdent(joinM[3]);
      const tbl1 = db.tables[t1];
      const tbl2 = db.tables[t2];
      if (!tbl1 || !tbl2) throw new Error("Uma das tabelas do JOIN não existe.");
      const c1 = joinM[4].split(".").pop();
      const c2 = joinM[5].split(".").pop();
      const lim = joinM[6] ? Math.min(200, Number(joinM[6])) : 100;
      const joined = [];
      for (const r1 of tbl1.rows) {
        const flat1 = { id: r1.id, ...r1.data };
        for (const r2 of tbl2.rows) {
          const flat2 = { id: r2.id, ...r2.data };
          if (String(flat1[c1] ?? "") === String(flat2[c2] ?? "")) {
            const merged = { ...flat1 };
            for (const [k, v] of Object.entries(flat2)) {
              merged[k in merged ? `${t2}_${k}` : k] = v;
            }
            joined.push(merged);
            if (joined.length >= lim) break;
          }
        }
        if (joined.length >= lim) break;
      }
      const columns = joined.length ? Object.keys(joined[0]) : ["id"];
      lastResult = { message: `${joined.length} linha(s) no JOIN.`, columns, rows: joined };
      continue;
    }

    // SELECT cols FROM nome [WHERE ...] [GROUP BY col] [ORDER BY ...] [LIMIT n]
    const selM = stmt.match(
      /^SELECT\s+([\s\S]+?)\s+FROM\s+(?:public\.)?([a-zA-Z0-9_]+)(?:\s+WHERE\s+([\s\S]+?))?(?:\s+GROUP\s+BY\s+([a-zA-Z0-9_]+))?(?:\s+ORDER\s+BY\s+([a-zA-Z0-9_]+)(?:\s+(ASC|DESC))?)?(?:\s+LIMIT\s+(\d+))?$/i,
    );
    if (selM) {
      const projCols = selM[1].trim();
      const tName = sanitizeIdent(selM[2]);
      const whereStr = selM[3]?.trim() || "";
      const groupCol = selM[4]?.trim() || "";
      const orderCol = selM[5]?.trim() || "";
      const orderDir = (selM[6] || "ASC").toUpperCase();
      const limitN = selM[7] ? Math.min(200, Number(selM[7])) : 100;

      const tbl = db.tables[tName];
      if (!tbl) throw new Error(`Tabela '${tName}' não existe.`);
      let rows = tbl.rows.map((r) => ({ id: r.id, ...r.data, created_at: r.created_at })).filter((r) => matchWhereClause(r, whereStr));
      if (orderCol) {
        rows.sort((a, b) => {
          const av = a[orderCol];
          const bv = b[orderCol];
          if (av === bv) return 0;
          const cmp = av > bv ? 1 : -1;
          return orderDir === "DESC" ? -cmp : cmp;
        });
      }
      if (groupCol) {
        const groups = new Map();
        for (const r of rows) {
          const gk = String(r[groupCol] ?? "null");
          if (!groups.has(gk)) groups.set(gk, []);
          groups.get(gk).push(r);
        }
        const sumM = projCols.match(/(SUM|AVG)\s*\(\s*([a-zA-Z0-9_]+)\s*\)/i);
        const outRows = [];
        for (const [gk, list] of groups.entries()) {
          const item = { [groupCol]: gk, count: list.length };
          if (sumM) {
            const s = list.reduce((a, x) => a + Number(x[sumM[2]] || 0), 0);
            item[sumM[1].toLowerCase()] = sumM[1].toUpperCase() === "AVG" ? s / list.length : s;
          }
          outRows.push(item);
        }
        const cols = outRows.length ? Object.keys(outRows[0]) : [groupCol, "count"];
        lastResult = { message: `${outRows.length} grupo(s).`, columns: cols, rows: outRows };
        continue;
      }
      const aggM = projCols.match(/^(COUNT|SUM|AVG)\s*\(\s*(\*|[a-zA-Z0-9_]+)\s*\)(?:\s+AS\s+([a-zA-Z0-9_]+))?$/i);
      if (aggM) {
        const fn = aggM[1].toUpperCase();
        const col = aggM[2];
        const alias = aggM[3] || `${fn.toLowerCase()}_val`;
        let val = 0;
        if (fn === "COUNT") val = rows.length;
        else if (fn === "SUM") val = rows.reduce((acc, r) => acc + Number(r[col] || 0), 0);
        else if (fn === "AVG") val = rows.length ? rows.reduce((acc, r) => acc + Number(r[col] || 0), 0) / rows.length : 0;
        lastResult = { message: "Agregação calculada.", columns: [alias], rows: [{ [alias]: val }] };
        continue;
      }
      rows = rows.slice(0, limitN);
      if (projCols !== "*") {
        const want = splitSqlArgs(projCols).map((c) => c.trim());
        rows = rows.map((r) => {
          const o = {};
          for (const c of want) o[c] = r[c];
          return o;
        });
      }
      const columns = rows.length ? Object.keys(rows[0]) : ["id", ...(tbl.columns || []).map((c) => c.name), "created_at"];
      lastResult = { message: `${rows.length} linha(s) retornada(s).`, columns, rows };
      continue;
    }

    // UPDATE nome SET c1 = v1, ... [WHERE ...]
    const updM = stmt.match(/^UPDATE\s+(?:public\.)?([a-zA-Z0-9_]+)\s+SET\s+([\s\S]+?)(?:\s+WHERE\s+([\s\S]+))?$/i);
    if (updM) {
      const tName = sanitizeIdent(updM[1]);
      const setArgs = splitSqlArgs(updM[2]);
      const whereStr = updM[3]?.trim() || "";
      const tbl = db.tables[tName];
      if (!tbl) throw new Error(`Tabela '${tName}' não existe.`);
      const patchObj = {};
      for (const a of setArgs) {
        const eq = a.indexOf("=");
        if (eq > 0) patchObj[sanitizeIdent(a.slice(0, eq))] = parseSqlVal(a.slice(eq + 1));
      }
      let count = 0;
      const nowIso = new Date().toISOString();
      for (const r of tbl.rows) {
        const flat = { id: r.id, ...r.data, created_at: r.created_at };
        if (matchWhereClause(flat, whereStr)) {
          r.data = { ...r.data, ...patchObj };
          r.updated_at = nowIso;
          count++;
        }
      }
      if (count > 0) dirty = true;
      lastResult = { message: `${count} linha(s) atualizada(s) em '${tName}'.`, rows: [], columns: [] };
      continue;
    }

    // DELETE FROM nome [WHERE ...]
    const delM = stmt.match(/^DELETE\s+FROM\s+(?:public\.)?([a-zA-Z0-9_]+)(?:\s+WHERE\s+([\s\S]+))?$/i);
    if (delM) {
      const tName = sanitizeIdent(delM[1]);
      const whereStr = delM[2]?.trim() || "";
      const tbl = db.tables[tName];
      if (!tbl) throw new Error(`Tabela '${tName}' não existe.`);
      const before = tbl.rows.length;
      tbl.rows = tbl.rows.filter((r) => !matchWhereClause({ id: r.id, ...r.data, created_at: r.created_at }, whereStr));
      const count = before - tbl.rows.length;
      if (count > 0) dirty = true;
      lastResult = { message: `${count} linha(s) removida(s) de '${tName}'.`, rows: [], columns: [] };
      continue;
    }

    throw new Error(`Comando SQL não suportado: ${stmt.slice(0, 60)}...`);
  }

  if (dirty) {
    await saveProjectDb(env, project, db);
  }
  return lastResult;
}

async function streamTelegramMedia(req, env, tgFileId, fileName, mimeType, downloadFlag, ctx = null, extraCacheKey = null) {
  const rangeHdr = req.headers.get("range");
  const etag = `"${tgFileId}"`;
  if (!rangeHdr && req.headers.get("if-none-match") === etag) {
    return new Response(null, {
      status: 304,
      headers: {
        ...CORS_HEADERS,
        "ETag": etag,
        "Cache-Control": "public, max-age=86400, immutable",
      },
    });
  }

  const cache = !rangeHdr && req.method === "GET" && typeof caches !== "undefined" ? caches.default : null;
  const mediaCacheKey = cache ? edgeCacheUrl(`tg-media/${encodeURIComponent(tgFileId)}${downloadFlag ? "?dl=1" : ""}`) : null;
  if (cache && mediaCacheKey) {
    try {
      const hit = await cache.match(mediaCacheKey);
      if (hit) return hit;
    } catch {}
  }

  const info = await getCachedTgFilePath(env, tgFileId);
  const upstreamHeaders = {};
  if (rangeHdr) upstreamHeaders["Range"] = rangeHdr;

  const tgFileRes = await fetch(`https://api.telegram.org/file/bot${info.token}/${info.path}`, {
    headers: upstreamHeaders,
  });
  if (!tgFileRes.ok && tgFileRes.status !== 206) {
    tgFilePathCache.delete(tgFileId);
    edgeCacheDel(`tg-fpath/${encodeURIComponent(tgFileId)}`, ctx);
    return json({ error: "Erro ao obter mídia no Telegram." }, 502);
  }

  const headers = new Headers(CORS_HEADERS);
  headers.set("Content-Type", mimeType || "application/octet-stream");
  headers.set("Accept-Ranges", "bytes");
  headers.set("ETag", etag);
  headers.set("Cache-Control", "public, max-age=86400, immutable");
  const contentRange = tgFileRes.headers.get("content-range");
  const contentLength = tgFileRes.headers.get("content-length");
  if (contentRange) headers.set("Content-Range", contentRange);
  if (contentLength) headers.set("Content-Length", contentLength);
  if (downloadFlag) {
    headers.set("Content-Disposition", `attachment; filename="${encodeURIComponent(fileName)}"`);
  }

  const lenNum = Number(contentLength || 0);
  if (cache && mediaCacheKey && tgFileRes.status === 200 && tgFileRes.body && lenNum > 0 && lenNum <= 20 * 1024 * 1024) {
    const [clientBody, cacheBody] = tgFileRes.body.tee();
    if (extraCacheKey) {
      const [c1, c2] = cacheBody.tee();
      const r1 = new Response(c1, { status: 200, headers: new Headers(headers) });
      const r2 = new Response(c2, { status: 200, headers: new Headers(headers) });
      if (ctx?.waitUntil) {
        ctx.waitUntil(Promise.all([
          cache.put(mediaCacheKey, r1).catch(() => {}),
          cache.put(extraCacheKey, r2).catch(() => {}),
        ]));
      }
    } else {
      const cacheRes = new Response(cacheBody, { status: 200, headers: new Headers(headers) });
      if (ctx?.waitUntil) ctx.waitUntil(cache.put(mediaCacheKey, cacheRes).catch(() => {}));
    }
    return new Response(clientBody, { status: 200, headers });
  }
  return new Response(tgFileRes.body, { status: tgFileRes.status, headers });
}

async function streamChunkedMedia(req, env, rawChunks, totalSize, fileName, mimeType, downloadFlag) {
  const sorted = [...rawChunks].sort((a, b) => Number(a.idx ?? a.index ?? 0) - Number(b.idx ?? b.index ?? 0));
  let cursor = 0;
  const chunks = sorted.map((c) => {
    const sz = Number(c.size_bytes ?? c.size ?? 0);
    const out = { ...c, size: sz, offset: cursor };
    cursor += sz;
    return out;
  });
  const total = Number(totalSize || cursor);

  if (downloadFlag || (!req.headers.get("range") && !String(mimeType || "").startsWith("video/") && !String(mimeType || "").startsWith("audio/"))) {
    const { readable, writable } = new TransformStream();
    (async () => {
      const writer = writable.getWriter();
      try {
        for (const ch of chunks) {
          const info = await getCachedTgFilePath(env, ch.tg_file_id);
          const r = await fetch(`https://api.telegram.org/file/bot${info.token}/${info.path}`);
          if (!r.ok || !r.body) throw new Error("Falha ao ler bloco.");
          const reader = r.body.getReader();
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            await writer.write(value);
          }
        }
        await writer.close();
      } catch (err) {
        await writer.abort(err).catch(() => {});
      }
    })();
    const headers = new Headers(CORS_HEADERS);
    headers.set("Content-Type", mimeType || "application/octet-stream");
    headers.set("Content-Length", String(total));
    headers.set("Accept-Ranges", "bytes");
    if (downloadFlag) {
      headers.set("Content-Disposition", `attachment; filename="${encodeURIComponent(fileName)}"`);
    }
    return new Response(readable, { status: 200, headers });
  }

  const rangeHdr = req.headers.get("range") || "bytes=0-";
  const rm = rangeHdr.match(/bytes=(\d+)-(\d*)/);
  const start = rm ? Number(rm[1]) : 0;
  const reqEnd = rm && rm[2] ? Number(rm[2]) : total - 1;
  if (start >= total) {
    return new Response(null, { status: 416, headers: { ...CORS_HEADERS, "Content-Range": `bytes */${total}` } });
  }

  const targetChunk = chunks.find((c) => start >= c.offset && start < c.offset + c.size) || chunks[chunks.length - 1];
  const chunkEndGlobal = targetChunk.offset + targetChunk.size - 1;
  const end = Math.min(reqEnd, chunkEndGlobal, total - 1);
  const localStart = start - targetChunk.offset;
  const localEnd = end - targetChunk.offset;

  const info = await getCachedTgFilePath(env, targetChunk.tg_file_id);
  const tgRes = await fetch(`https://api.telegram.org/file/bot${info.token}/${info.path}`, {
    headers: { Range: `bytes=${localStart}-${localEnd}` },
  });
  if (!tgRes.ok && tgRes.status !== 206) {
    tgFilePathCache.delete(targetChunk.tg_file_id);
    return json({ error: "Erro ao fazer streaming do bloco." }, 502);
  }

  const headers = new Headers(CORS_HEADERS);
  headers.set("Content-Type", mimeType || "application/octet-stream");
  headers.set("Accept-Ranges", "bytes");
  headers.set("Content-Range", `bytes ${start}-${end}/${total}`);
  headers.set("Content-Length", String(end - start + 1));
  headers.set("Cache-Control", "public, max-age=600");
  return new Response(tgRes.body, { status: 206, headers });
}

async function uploadToTelegramPool(env, file, forceDocument = false) {
  const groups = await sbFetch(env, `storage_groups?kind=eq.storage&status=eq.active&order=items_count.asc&limit=10`);
  if (!groups.length) throw new Error("Nenhum canal de armazenamento ativo.");
  const grp = groups[Math.floor(Math.random() * groups.length)];

  const mime = file.type || "application/octet-stream";
  let method = "sendDocument";
  let field = "document";
  if (!forceDocument) {
    if (mime.startsWith("image/") && mime !== "image/gif" && file.size <= 10 * 1024 * 1024) {
      method = "sendPhoto";
      field = "photo";
    } else if (mime.startsWith("video/") && file.size <= 48 * 1024 * 1024) {
      method = "sendVideo";
      field = "video";
    } else if (mime.startsWith("audio/") && file.size <= 48 * 1024 * 1024) {
      method = "sendAudio";
      field = "audio";
    }
  }

  const bots = await getAvailableBotTokens(env, grp.id);
  let lastErr = null;
  for (const bot of bots) {
    const tgForm = new FormData();
    tgForm.append("chat_id", String(grp.chat_id));
    tgForm.append(field, file, file.name);
    const tgRes = await fetch(`https://api.telegram.org/bot${bot.token}/${method}`, { method: "POST", body: tgForm });
    const tgData = await tgRes.json();
    if (tgData.ok) {
      if (bot.id) {
        sbFetch(env, `bot_operators?id=eq.${bot.id}`, {
          method: "PATCH",
          body: JSON.stringify({ requests_count: 1 }),
        }).catch(() => {});
      }
      const resMsg = tgData.result;
      const mediaObj = resMsg.document || resMsg.video || resMsg.audio || (resMsg.photo ? resMsg.photo[resMsg.photo.length - 1] : null);
      const thumbObj = Array.isArray(resMsg.photo) && resMsg.photo.length >= 2
        ? resMsg.photo[Math.min(1, resMsg.photo.length - 2)]
        : null;
      return {
        grp,
        messageId: resMsg.message_id,
        tgFileId: mediaObj?.file_id ?? null,
        thumbTgFileId: thumbObj?.file_id ?? null,
        fileUniqueId: mediaObj?.file_unique_id ?? null,
        mime,
      };
    }
    lastErr = new Error(tgData.description || "Falha ao enviar para o Telegram.");
    if (tgData.error_code === 429 && bot.id) {
      const waitSec = Number(tgData.parameters?.retry_after || 60);
      await sbFetch(env, `bot_operators?id=eq.${bot.id}`, {
        method: "PATCH",
        body: JSON.stringify({
          status: "cooldown",
          cooldown_until: new Date(Date.now() + waitSec * 1000).toISOString(),
        }),
      }).catch(() => {});
      continue;
    }
  }
  throw lastErr || new Error("Todos os operadores falharam no envio.");
}

// ---------------------------------------------------------------------
// API Pública de Projetos (/v1/proj/:ref/...) para Sites e Apps
// ---------------------------------------------------------------------
async function handlePublicProjectApi(req, env, path, ctx) {
  const m = path.match(/^\/v1\/proj\/(cfp_[a-zA-Z0-9]+)(\/.*)$/);
  if (!m) return null;
  const ref = m[1];
  const sub = m[2];
  const tStart = Date.now();

  // Fast Path: mídia pública direto do Edge Cache (0 Supabase, 0 Telegram)
  const fastPubM = req.method === "GET" ? sub.match(/^\/storage\/public\/(CF-[A-Z0-9]+)$/) : null;
  if (fastPubM && !req.headers.get("range") && typeof caches !== "undefined") {
    const reqUrl = new URL(req.url);
    const dl = reqUrl.searchParams.get("download") === "1";
    const thumb = reqUrl.searchParams.get("thumb") === "1";
    const pubKey = edgeCacheUrl(`pub-media/${ref}/${fastPubM[1]}${dl ? "?dl=1" : (thumb ? "?thumb=1" : "")}`);
    try {
      const hit = await caches.default.match(pubKey);
      if (hit) {
        const etag = hit.headers.get("ETag");
        if (etag && req.headers.get("if-none-match") === etag) {
          return new Response(null, {
            status: 304,
            headers: { ...CORS_HEADERS, "ETag": etag, "Cache-Control": "public, max-age=86400, immutable" },
          });
        }
        return hit;
      }
    } catch {}
  }

  let proj = null;
  const memProj = projMetaCache.get(ref);
  if (memProj && memProj.exp > Date.now()) {
    proj = memProj.proj;
  } else {
    const edgeProj = await edgeCacheGetJson(`proj-meta/${ref}`);
    if (edgeProj && edgeProj.id) {
      proj = edgeProj;
      projMetaCache.set(ref, { proj, exp: Date.now() + 30000 });
    } else {
      proj = (await sbFetch(env, `dev_projects?project_ref=eq.${ref}&limit=1`))[0] || null;
      if (proj) {
        projMetaCache.set(ref, { proj, exp: Date.now() + 30000 });
        edgeCachePutJson(`proj-meta/${ref}`, proj, 60, ctx);
      }
    }
  }
  if (!proj) return json({ error: "Projeto não encontrado." }, 404);

  const finishPub = (res, srcTag = "api") => {
    if (ctx?.waitUntil) {
      const ms = Math.max(1, Date.now() - tStart);
      ctx.waitUntil(
        Promise.all([
          sbFetch(env, `dev_projects?id=eq.${proj.id}`, {
            method: "PATCH",
            body: JSON.stringify({ requests_count: Number(proj.requests_count || 0) + 1 }),
          }).catch(() => {}),
          sbFetch(env, "dev_project_logs", {
            method: "POST",
            headers: { Prefer: "return=minimal" },
            body: JSON.stringify({
              project_id: proj.id,
              method: req.method,
              path: sub.slice(0, 180),
              status: res.status,
              latency_ms: ms,
              source: srcTag,
            }),
          }).catch(() => {}),
        ]),
      );
    }
    return res;
  };

  // Storage público (<img src>, <video src>) não exige apikey na URL
  const pubStorM = sub.match(/^\/storage\/public\/(CF-[A-Z0-9]+)$/);
  if (req.method === "GET" && pubStorM) {
    const fileCode = pubStorM[1];
    let f = await edgeCacheGetJson(`pub-meta/${ref}/${fileCode}`);
    if (!f) {
      f = (await sbFetch(env, `dev_storage_files?project_id=eq.${proj.id}&code=eq.${fileCode}&is_public=eq.true&limit=1`))[0] || null;
      if (f) edgeCachePutJson(`pub-meta/${ref}/${fileCode}`, f, 3600, ctx);
    }
    if (!f || f.is_public === false) return json({ error: "Arquivo não encontrado ou privado." }, 404);
    const url = new URL(req.url);
    const dl = url.searchParams.get("download") === "1";
    const thumb = url.searchParams.get("thumb") === "1";
    if (Array.isArray(f.chunks) && f.chunks.length > 0) {
      return streamChunkedMedia(req, env, f.chunks, f.size_bytes, f.name, f.mime_type, dl);
    }
    const targetTgId = thumb && f.thumb_tg_file_id ? f.thumb_tg_file_id : f.tg_file_id;
    if (!targetTgId) return json({ error: "Arquivo indisponível." }, 404);
    const pubKey = edgeCacheUrl(`pub-media/${ref}/${fileCode}${dl ? "?dl=1" : (thumb && f.thumb_tg_file_id ? "?thumb=1" : "")}`);
    return streamTelegramMedia(req, env, targetTgId, f.name, f.mime_type, dl, ctx, pubKey);
  }

  const signedStorM = sub.match(/^\/storage\/signed\/(CF-[A-Z0-9]+)$/);
  if (req.method === "GET" && signedStorM) {
    const url = new URL(req.url);
    const exp = Number(url.searchParams.get("exp") || 0);
    const sig = url.searchParams.get("sig") || "";
    if (!exp || Date.now() / 1000 > exp) return json({ error: "URL assinada expirada." }, 403);
    const secret = env.BOT_TOKEN || env.SUPABASE_SERVICE_ROLE_KEY || "cefar-sign";
    const expected = toHex(await hmacSha256Bytes(new TextEncoder().encode(secret), `${proj.project_ref}:${signedStorM[1]}:${exp}`));
    if (sig !== expected) return json({ error: "Assinatura inválida." }, 403);
    const f = (await sbFetch(env, `dev_storage_files?project_id=eq.${proj.id}&code=eq.${signedStorM[1]}&limit=1`))[0];
    if (!f) return json({ error: "Arquivo não encontrado." }, 404);
    const dl = url.searchParams.get("download") === "1";
    if (Array.isArray(f.chunks) && f.chunks.length > 0) {
      return streamChunkedMedia(req, env, f.chunks, f.size_bytes, f.name, f.mime_type, dl);
    }
    if (!f.tg_file_id) return json({ error: "Arquivo indisponível." }, 404);
    return streamTelegramMedia(req, env, f.tg_file_id, f.name, f.mime_type, dl, ctx);
  }

  // OAuth Redirect & Callback (/auth/oauth/:provider e /callback)
  const oauthStartM = sub.match(/^\/auth\/oauth\/(google|github|discord)$/);
  if (req.method === "GET" && oauthStartM) {
    if (!proj.auth_enabled) return json({ error: "Auth desativado neste projeto." }, 403);
    const provider = oauthStartM[1];
    const db = await loadProjectDb(env, proj, ctx);
    const cfg = db.auth_providers?.[provider];
    if (!cfg?.enabled || !cfg?.client_id || !cfg?.client_secret) {
      return json({ error: `Provedor ${provider} não configurado neste projeto.` }, 400);
    }
    const reqUrl = new URL(req.url);
    const redirectTo = reqUrl.searchParams.get("redirect_to") || reqUrl.origin;
    const callbackUrl = `${reqUrl.origin}/v1/proj/${proj.project_ref}/auth/oauth/${provider}/callback`;
    const stateTok = await signDevJwt(env, {
      proj: proj.project_ref,
      provider,
      redirect_to: redirectTo,
      exp: Math.floor(Date.now() / 1000) + 600,
    });
    let authUrl = "";
    if (provider === "google") {
      authUrl = `https://accounts.google.com/o/oauth2/v2/auth?client_id=${encodeURIComponent(cfg.client_id)}&redirect_uri=${encodeURIComponent(callbackUrl)}&response_type=code&scope=${encodeURIComponent("openid email profile")}&state=${encodeURIComponent(stateTok)}`;
    } else if (provider === "github") {
      authUrl = `https://github.com/login/oauth/authorize?client_id=${encodeURIComponent(cfg.client_id)}&redirect_uri=${encodeURIComponent(callbackUrl)}&scope=${encodeURIComponent("read:user user:email")}&state=${encodeURIComponent(stateTok)}`;
    } else if (provider === "discord") {
      authUrl = `https://discord.com/api/oauth2/authorize?client_id=${encodeURIComponent(cfg.client_id)}&redirect_uri=${encodeURIComponent(callbackUrl)}&response_type=code&scope=${encodeURIComponent("identify email")}&state=${encodeURIComponent(stateTok)}`;
    }
    return Response.redirect(authUrl, 302);
  }

  const oauthCbM = sub.match(/^\/auth\/oauth\/(google|github|discord)\/callback$/);
  if (req.method === "GET" && oauthCbM) {
    const provider = oauthCbM[1];
    const reqUrl = new URL(req.url);
    const code = reqUrl.searchParams.get("code") || "";
    const stateTok = reqUrl.searchParams.get("state") || "";
    const stateData = await verifyDevJwt(env, stateTok);
    if (!stateData || stateData.proj !== proj.project_ref || stateData.provider !== provider || !code) {
      return json({ error: "Sessão OAuth inválida ou expirada." }, 400);
    }
    const db = await loadProjectDb(env, proj, ctx);
    const cfg = db.auth_providers?.[provider];
    if (!cfg?.enabled || !cfg?.client_id || !cfg?.client_secret) {
      return json({ error: "Provedor OAuth não configurado." }, 400);
    }
    const callbackUrl = `${reqUrl.origin}/v1/proj/${proj.project_ref}/auth/oauth/${provider}/callback`;
    let email = "";
    let meta = { provider };

    if (provider === "google") {
      const tokRes = await fetch("https://oauth2.googleapis.com/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          code,
          client_id: cfg.client_id,
          client_secret: cfg.client_secret,
          redirect_uri: callbackUrl,
          grant_type: "authorization_code",
        }),
      });
      const tokData = await tokRes.json();
      if (!tokData.access_token) return json({ error: "Falha ao autenticar com Google." }, 400);
      const uRes = await fetch("https://www.googleapis.com/oauth2/v2/userinfo", {
        headers: { Authorization: `Bearer ${tokData.access_token}` },
      });
      const uData = await uRes.json();
      email = String(uData.email || "").trim().toLowerCase();
      meta = { provider: "google", name: uData.name || "", avatar_url: uData.picture || "" };
    } else if (provider === "github") {
      const tokRes = await fetch("https://github.com/login/oauth/access_token", {
        method: "POST",
        headers: { Accept: "application/json", "Content-Type": "application/json" },
        body: JSON.stringify({
          client_id: cfg.client_id,
          client_secret: cfg.client_secret,
          code,
          redirect_uri: callbackUrl,
        }),
      });
      const tokData = await tokRes.json();
      if (!tokData.access_token) return json({ error: "Falha ao autenticar com GitHub." }, 400);
      const ghHeaders = { Authorization: `Bearer ${tokData.access_token}`, "User-Agent": "CefarCloud-Auth" };
      const uData = await (await fetch("https://api.github.com/user", { headers: ghHeaders })).json();
      email = String(uData.email || "").trim().toLowerCase();
      if (!email) {
        const emails = await (await fetch("https://api.github.com/user/emails", { headers: ghHeaders })).json();
        const primary = Array.isArray(emails) ? emails.find((e) => e.primary) || emails[0] : null;
        email = String(primary?.email || "").trim().toLowerCase();
      }
      meta = { provider: "github", name: uData.name || uData.login || "", avatar_url: uData.avatar_url || "" };
    } else if (provider === "discord") {
      const tokRes = await fetch("https://discord.com/api/oauth2/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_id: cfg.client_id,
          client_secret: cfg.client_secret,
          grant_type: "authorization_code",
          code,
          redirect_uri: callbackUrl,
        }),
      });
      const tokData = await tokRes.json();
      if (!tokData.access_token) return json({ error: "Falha ao autenticar com Discord." }, 400);
      const uData = await (await fetch("https://discord.com/api/users/@me", {
        headers: { Authorization: `Bearer ${tokData.access_token}` },
      })).json();
      email = String(uData.email || "").trim().toLowerCase();
      meta = { provider: "discord", name: uData.global_name || uData.username || "" };
    }

    if (!email) return json({ error: "O provedor não retornou um e-mail válido." }, 400);
    let u = db.auth_users.find((x) => x.email === email);
    if (!u) {
      if (!proj.auth_allow_signup) return json({ error: "Cadastro público desativado." }, 403);
      u = {
        id: crypto.randomUUID(),
        email,
        password_hash: "oauth:" + provider,
        metadata: meta,
        status: "active",
        created_at: new Date().toISOString(),
      };
      db.auth_users.unshift(u);
      await saveProjectDb(env, proj, db);
    } else if (u.status !== "active") {
      return json({ error: "Usuário bloqueado." }, 403);
    }
    const accessToken = await signDevJwt(env, {
      sub: u.id,
      email: u.email,
      proj: proj.project_ref,
      exp: Math.floor(Date.now() / 1000) + 7 * 86400,
    });
    const sep = stateData.redirect_to.includes("#") ? "&" : "#";
    return Response.redirect(`${stateData.redirect_to}${sep}access_token=${encodeURIComponent(accessToken)}&provider=${provider}`, 302);
  }

  // Demais rotas exigem Publishable Key ou Secret Key
  const apiKey = req.headers.get("apikey") || (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "").trim();
  const isSecret = apiKey && apiKey === proj.secret_key;
  const isPub = apiKey && apiKey === proj.publishable_key;
  if (!isSecret && !isPub) {
    return json({ error: "API Key inválida (envie o header apikey: cf_pub_... ou cf_sec_...)." }, 401);
  }

  // AUTH (armazenado no grupo do Telegram)
  if (req.method === "POST" && sub === "/auth/signup") {
    if (!proj.auth_enabled || (!proj.auth_allow_signup && !isSecret)) {
      return json({ error: "Cadastro desativado neste projeto." }, 403);
    }
    const body = await req.json();
    const email = String(body.email || "").trim().toLowerCase();
    const password = String(body.password || "");
    if (!email.includes("@") || password.length < 6) {
      return json({ error: "Informe um e-mail válido e senha com 6+ caracteres." }, 400);
    }
    const db = await loadProjectDb(env, proj, ctx);
    if (db.auth_users.some((x) => x.email === email)) {
      return json({ error: "Este e-mail já está cadastrado." }, 409);
    }
    const pHash = await hashUserPassword(password);
    const u = {
      id: crypto.randomUUID(),
      email,
      password_hash: pHash,
      metadata: body.metadata || {},
      status: "active",
      created_at: new Date().toISOString(),
    };
    db.auth_users.unshift(u);
    await saveProjectDb(env, proj, db);
    const token = await signDevJwt(env, { sub: u.id, email: u.email, proj: proj.project_ref, exp: Math.floor(Date.now() / 1000) + 3600 });
    const refresh_token = await signDevJwt(env, { sub: u.id, email: u.email, proj: proj.project_ref, kind: "refresh", exp: Math.floor(Date.now() / 1000) + 30 * 86400 });
    return json({ user: { id: u.id, email: u.email, metadata: u.metadata, created_at: u.created_at }, access_token: token, token, refresh_token });
  }

  if (req.method === "POST" && sub === "/auth/login") {
    if (!proj.auth_enabled) return json({ error: "Auth desativado." }, 403);
    const body = await req.json();
    const email = String(body.email || "").trim().toLowerCase();
    const password = String(body.password || "");
    const db = await loadProjectDb(env, proj, ctx);
    const u = db.auth_users.find((x) => x.email === email);
    if (!u || !(await verifyUserPassword(password, u.password_hash))) {
      return json({ error: "E-mail ou senha incorretos." }, 401);
    }
    if (u.status !== "active") return json({ error: "Usuário bloqueado." }, 403);
    const token = await signDevJwt(env, { sub: u.id, email: u.email, proj: proj.project_ref, exp: Math.floor(Date.now() / 1000) + 3600 });
    const refresh_token = await signDevJwt(env, { sub: u.id, email: u.email, proj: proj.project_ref, kind: "refresh", exp: Math.floor(Date.now() / 1000) + 30 * 86400 });
    return json({ user: { id: u.id, email: u.email, metadata: u.metadata }, access_token: token, token, refresh_token });
  }

  if (req.method === "POST" && sub === "/auth/refresh") {
    const body = await req.json().catch(() => ({}));
    const payload = await verifyDevJwt(env, String(body.refresh_token || ""));
    if (!payload || payload.proj !== proj.project_ref || payload.kind !== "refresh") {
      return json({ error: "Refresh token inválido ou expirado." }, 401);
    }
    const db = await loadProjectDb(env, proj, ctx);
    const u = db.auth_users.find((x) => x.id === payload.sub);
    if (!u || u.status !== "active") return json({ error: "Usuário indisponível." }, 403);
    const token = await signDevJwt(env, { sub: u.id, email: u.email, proj: proj.project_ref, exp: Math.floor(Date.now() / 1000) + 3600 });
    const refresh_token = await signDevJwt(env, { sub: u.id, email: u.email, proj: proj.project_ref, kind: "refresh", exp: Math.floor(Date.now() / 1000) + 30 * 86400 });
    return json({ user: { id: u.id, email: u.email, metadata: u.metadata }, access_token: token, token, refresh_token });
  }

  if (req.method === "GET" && sub === "/auth/providers") {
    const db = await loadProjectDb(env, proj, ctx);
    const p = db.auth_providers || {};
    return json({
      email: Boolean(proj.auth_enabled),
      allow_signup: Boolean(proj.auth_allow_signup),
      providers: {
        google: Boolean(p.google?.enabled && p.google?.client_id),
        github: Boolean(p.github?.enabled && p.github?.client_id),
        discord: Boolean(p.discord?.enabled && p.discord?.client_id),
        telegram: Boolean(p.telegram?.enabled && p.telegram?.client_id),
      },
    });
  }

  // VARIÁVEIS DE AMBIENTE PROTEGIDAS (somente Secret Key no backend!)
  if (req.method === "GET" && sub === "/env") {
    if (!isSecret) {
      return json({ error: "Acesso negado: variáveis protegidas exigem Secret Key (cf_sec_...) no backend." }, 403);
    }
    const db = await loadProjectDb(env, proj, ctx);
    const reqUrl = new URL(req.url);
    const singleKey = reqUrl.searchParams.get("key");
    const envMap = {};
    for (const item of (db.env_vars || [])) {
      envMap[item.key] = item.value;
    }
    if (singleKey) {
      return json({ key: singleKey, value: envMap[singleKey] ?? null });
    }
    return json({ env: envMap });
  }

  // Rate Limit por minuto (Compute)
  const dbPre = await loadProjectDb(env, proj, ctx);
  const rpmLimit = Number(dbPre.compute?.rate_limit_rpm || 120);
  if (rpmLimit > 0) {
    const winKey = `${proj.project_ref}:${Math.floor(Date.now() / 60000)}`;
    const curCount = (projRateMap.get(winKey) || 0) + 1;
    projRateMap.set(winKey, curCount);
    if (projRateMap.size > 400) projRateMap.clear();
    if (curCount > rpmLimit) {
      return finishPub(json({ error: `Rate limit excedido (${rpmLimit} req/min).` }, 429), "compute");
    }
  }

  // EDGE FUNCTIONS (/v1/proj/:ref/functions/:slug)
  const fnM = sub.match(/^\/functions\/([a-zA-Z0-9_-]+)$/);
  if (fnM && (req.method === "POST" || req.method === "GET")) {
    const slug = fnM[1].toLowerCase();
    const fnObj = (dbPre.edge_functions || []).find((f) => f.slug === slug);
    if (!fnObj || !fnObj.enabled) {
      return finishPub(json({ error: `Edge Function '${slug}' não encontrada ou desativada.` }, 404), "functions");
    }
    if (fnObj.require_auth && !isSecret) {
      const userTok = req.headers.get("x-user-token") || "";
      const payload = await verifyDevJwt(env, userTok);
      if (!payload || payload.proj !== proj.project_ref) {
        return finishPub(json({ error: "Autenticação de usuário necessária (x-user-token)." }, 401), "functions");
      }
    }
    let reqBody = {};
    if (req.method === "POST") {
      try { reqBody = await req.json(); } catch {}
    } else {
      reqBody = Object.fromEntries(new URL(req.url).searchParams.entries());
    }
    const fnOut = await executeProjectEdgeFunction(env, proj, dbPre, fnObj, reqBody, false);
    return finishPub(json(fnOut, fnOut.ok ? 200 : 502), "functions");
  }

  // REALTIME (/v1/proj/:ref/realtime e /realtime/broadcast)
  if (req.method === "GET" && sub === "/realtime") {
    const reqUrl = new URL(req.url);
    const tblFilter = reqUrl.searchParams.get("table") || "";
    const since = Number(reqUrl.searchParams.get("since") || 0);
    let evs = (dbPre.realtime_events || []).filter((e) => Number(e.ts) > since);
    const colFilter = reqUrl.searchParams.get("filter") || "";
    if (tblFilter) evs = evs.filter((e) => e.table === tblFilter);
    if (colFilter && colFilter.includes(":")) {
      const [fc, fv] = colFilter.split(":");
      evs = evs.filter((e) => String(e.payload?.[fc] ?? "") === fv);
    }
    return finishPub(json({ events: evs, server_ts: Date.now() }), "realtime");
  }

  if (req.method === "POST" && sub === "/realtime/broadcast") {
    const body = await req.json().catch(() => ({}));
    const channel = String(body.channel || "general").slice(0, 60);
    const eventName = String(body.event || "message").slice(0, 60);
    recordRealtimeEvent(dbPre, null, eventName, body.payload ?? {}, channel);
    primeProjectDbCaches(proj, dbPre, ctx);
    if (ctx?.waitUntil) {
      const snap = structuredClone(dbPre);
      ctx.waitUntil(saveProjectDb(env, proj, snap).catch(() => {}));
    } else {
      await saveProjectDb(env, proj, dbPre);
    }
    return finishPub(json({ ok: true, ts: Date.now() }), "realtime");
  }

  if (req.method === "GET" && sub === "/auth/user") {
    const userTok = req.headers.get("x-user-token") || "";
    const payload = await verifyDevJwt(env, userTok);
    if (!payload || payload.proj !== proj.project_ref) return json({ error: "Token de usuário inválido." }, 401);
    const db = await loadProjectDb(env, proj, ctx);
    const u = db.auth_users.find((x) => x.id === payload.sub);
    if (!u) return json({ error: "Usuário não encontrado." }, 404);
    return json({ user: { id: u.id, email: u.email, metadata: u.metadata, status: u.status, created_at: u.created_at } });
  }

  // REST TABLES (/rest/:table — armazenado no grupo do Telegram)
  const restM = sub.match(/^\/rest\/([a-zA-Z0-9_]+)$/);
  if (restM) {
    const tName = sanitizeIdent(restM[1]);
    const db = await loadProjectDb(env, proj, ctx);
    const tbl = db.tables[tName];
    if (!tbl) return finishPub(json({ error: `Tabela '${tName}' não encontrada.` }, 404), "rest");

    const policy = tbl.access_policy || "public";
    let authUserId = null;
    if (policy === "secret" && !isSecret) {
      return finishPub(json({ error: "Tabela protegida: exige Secret Key (cf_sec_...)." }, 403), "rest");
    }
    if ((policy === "auth" || policy === "owner") && !isSecret) {
      const userTok = req.headers.get("x-user-token") || "";
      const payload = await verifyDevJwt(env, userTok);
      if (!payload || payload.proj !== proj.project_ref) {
        return finishPub(json({ error: "Tabela exige usuário autenticado (header x-user-token)." }, 401), "rest");
      }
      authUserId = payload.sub;
    }
    const url = new URL(req.url);

    if (req.method === "GET") {
      const limit = Math.min(200, Number(url.searchParams.get("limit") || 100));
      let rows = tbl.rows.map((r) => ({ id: r.id, ...r.data, created_at: r.created_at }));
      if (policy === "owner" && !isSecret) {
        rows = rows.filter((r) => String(r.user_id || "") === String(authUserId));
      }
      for (const [k, v] of url.searchParams.entries()) {
        if (k === "limit" || k === "select" || k === "order" || k === "include") continue;
        rows = rows.filter((r) => matchRestFilter(r[k], v));
      }
      const orderParam = url.searchParams.get("order") || "";
      if (orderParam) {
        const [oCol, oDir] = orderParam.split(".");
        const desc = (oDir || "").toLowerCase() === "desc";
        rows.sort((a, b) => {
          if (a[oCol] === b[oCol]) return 0;
          const cmp = a[oCol] > b[oCol] ? 1 : -1;
          return desc ? -cmp : cmp;
        });
      }
      const includeTbl = sanitizeIdent(url.searchParams.get("include") || "");
      let sliced = rows.slice(0, limit);
      if (includeTbl && db.tables[includeTbl]) {
        const fk = (tbl.foreign_keys || []).find((f) => f.ref_table === includeTbl);
        const refRows = db.tables[includeTbl].rows.map((r) => ({ id: r.id, ...r.data }));
        const localCol = fk?.col || `${includeTbl}_id`;
        const refCol = fk?.ref_col || "id";
        sliced = sliced.map((r) => ({
          ...r,
          [includeTbl]: refRows.find((rr) => String(rr[refCol]) === String(r[localCol])) || null,
        }));
      }
      const selectParam = (url.searchParams.get("select") || "").trim();
      if (selectParam && selectParam !== "*") {
        const cols = selectParam.split(",").map((c) => c.trim()).filter(Boolean);
        sliced = sliced.map((r) => {
          const obj = {};
          for (const c of cols) obj[c] = r[c];
          return obj;
        });
      }
      return finishPub(json({ data: sliced }), "rest");
    }

    if (req.method === "POST") {
      const body = await req.json();
      let rowData = body && typeof body === "object" ? { ...body } : {};
      if (policy === "owner" && !isSecret && !rowData.user_id) {
        rowData.user_id = authUserId;
      }
      try {
        rowData = validateAndCoerceRow(tbl, rowData, true);
      } catch (e) {
        return finishPub(json({ error: e.message }, 400), "rest");
      }
      const nowIso = new Date().toISOString();
      const row = { id: tbl.nextId++, data: rowData, created_at: nowIso, updated_at: nowIso };
      tbl.rows.unshift(row);
      const flatRow = { id: row.id, ...row.data, created_at: row.created_at };
      if (tbl.realtime) recordRealtimeEvent(db, tName, "INSERT", flatRow, `table:${tName}`);
      primeProjectDbCaches(proj, db, ctx);
      if (ctx?.waitUntil) {
        const snap = structuredClone(db);
        ctx.waitUntil(saveProjectDb(env, proj, snap).catch(() => {}));
      } else {
        await saveProjectDb(env, proj, db);
      }
      dispatchProjectWebhooks(env, ctx, db, "INSERT", { table: tName, row: flatRow });
      fireProjectTriggers(env, proj, db, ctx, tName, "INSERT", { row: flatRow });
      return finishPub(json({ data: flatRow }, 201), "rest");
    }

    if (req.method === "PATCH") {
      const id = Number(url.searchParams.get("id") || 0);
      if (!id) return finishPub(json({ error: "Informe ?id= na URL para atualizar." }, 400), "rest");
      const row = tbl.rows.find((r) => r.id === id);
      if (!row) return finishPub(json({ error: "Registro não encontrado." }, 404), "rest");
      if (policy === "owner" && !isSecret && String(row.data?.user_id || "") !== String(authUserId)) {
        return finishPub(json({ error: "RLS: você só pode editar seus próprios registros." }, 403), "rest");
      }
      const body = await req.json();
      try {
        row.data = validateAndCoerceRow(tbl, { ...row.data, ...(body && typeof body === "object" ? body : {}) }, false, row.id);
      } catch (e) {
        return finishPub(json({ error: e.message }, 400), "rest");
      }
      row.updated_at = new Date().toISOString();
      const flatRow = { id: row.id, ...row.data };
      if (tbl.realtime) recordRealtimeEvent(db, tName, "UPDATE", flatRow, `table:${tName}`);
      primeProjectDbCaches(proj, db, ctx);
      if (ctx?.waitUntil) {
        const snap = structuredClone(db);
        ctx.waitUntil(saveProjectDb(env, proj, snap).catch(() => {}));
      } else {
        await saveProjectDb(env, proj, db);
      }
      dispatchProjectWebhooks(env, ctx, db, "UPDATE", { table: tName, row: flatRow });
      fireProjectTriggers(env, proj, db, ctx, tName, "UPDATE", { row: flatRow });
      return finishPub(json({ data: flatRow }), "rest");
    }

    if (req.method === "DELETE") {
      const id = Number(url.searchParams.get("id") || 0);
      if (!id) return finishPub(json({ error: "Informe ?id= na URL para apagar." }, 400), "rest");
      const targetRow = tbl.rows.find((r) => r.id === id);
      if (targetRow && policy === "owner" && !isSecret && String(targetRow.data?.user_id || "") !== String(authUserId)) {
        return finishPub(json({ error: "RLS: você só pode apagar seus próprios registros." }, 403), "rest");
      }
      const before = tbl.rows.length;
      tbl.rows = tbl.rows.filter((r) => r.id !== id);
      if (tbl.rows.length !== before) {
        if (tbl.realtime) recordRealtimeEvent(db, tName, "DELETE", { id }, `table:${tName}`);
        primeProjectDbCaches(proj, db, ctx);
        if (ctx?.waitUntil) {
          const snap = structuredClone(db);
          ctx.waitUntil(saveProjectDb(env, proj, snap).catch(() => {}));
        } else {
          await saveProjectDb(env, proj, db);
        }
        dispatchProjectWebhooks(env, ctx, db, "DELETE", { table: tName, id });
        fireProjectTriggers(env, proj, db, ctx, tName, "DELETE", { id });
      }
      return finishPub(json({ ok: true }), "rest");
    }
  }

  // STORAGE UPLOAD VIA API
  if (req.method === "POST" && sub === "/storage/upload") {
    const form = await req.formData();
    const file = form.get("file");
    const bucket = sanitizeFolder(String(form.get("bucket") || "public")) || "public";
    const dbStor = await loadProjectDb(env, proj, ctx);
    const bPol = dbStor.bucket_policies?.[bucket] || "public";
    if (bPol === "secret" && !isSecret) return json({ error: `Bucket '${bucket}' exige Secret Key.` }, 403);
    if (bPol === "auth" && !isSecret) {
      const pAuth = await verifyDevJwt(env, req.headers.get("x-user-token") || "");
      if (!pAuth || pAuth.proj !== proj.project_ref) return json({ error: `Bucket '${bucket}' exige usuário autenticado.` }, 401);
    }
    const isPublic = bPol === "public" && String(form.get("is_public") ?? "true") !== "false";
    if (!(file instanceof File)) return json({ error: "Campo file ausente." }, 400);
    if (file.size > 48 * 1024 * 1024) return json({ error: "Limite por requisição: 48 MB." }, 413);
    if (Number(proj.used_bytes) + file.size > Number(proj.dedicated_bytes)) {
      return json({ error: "Armazenamento dedicado do projeto esgotado." }, 400);
    }
    let rawBytes = null;
    if (isPublic && file.size > 0 && file.size <= 20 * 1024 * 1024 && typeof caches !== "undefined" && ctx?.waitUntil) {
      rawBytes = await file.arrayBuffer().catch(() => null);
    }
    const uploadFile = rawBytes ? new File([rawBytes], file.name, { type: file.type }) : file;
    const up = await uploadToTelegramPool(env, uploadFile);
    const code = generateFileCode();
    const inserted = await sbFetch(env, "dev_storage_files", {
      method: "POST",
      headers: { Prefer: "return=representation" },
      body: JSON.stringify({
        project_id: proj.id,
        bucket,
        is_public: isPublic,
        code,
        name: file.name.slice(0, 180),
        mime_type: up.mime || null,
        size_bytes: file.size,
        group_id: up.grp.id,
        message_id: up.messageId,
        tg_file_id: up.tgFileId,
      }),
    });
    await sbFetch(env, `dev_projects?id=eq.${proj.id}`, {
      method: "PATCH",
      body: JSON.stringify({ used_bytes: Number(proj.used_bytes) + file.size }),
    });
    if (isPublic && inserted[0]) {
      const metaRow = { ...inserted[0], thumb_tg_file_id: up.thumbTgFileId || null };
      edgeCachePutJson(`pub-meta/${proj.project_ref}/${code}`, metaRow, 3600, ctx);
      if (rawBytes && up.tgFileId) {
        const warmHeaders = {
          ...CORS_HEADERS,
          "Content-Type": up.mime || "application/octet-stream",
          "Accept-Ranges": "bytes",
          "ETag": `"${up.tgFileId}"`,
          "Cache-Control": "public, max-age=86400, immutable",
          "Content-Length": String(rawBytes.byteLength),
        };
        const pubKey = edgeCacheUrl(`pub-media/${proj.project_ref}/${code}`);
        const tgKey = edgeCacheUrl(`tg-media/${encodeURIComponent(up.tgFileId)}`);
        ctx.waitUntil(Promise.all([
          caches.default.put(pubKey, new Response(rawBytes.slice(0), { status: 200, headers: warmHeaders })).catch(() => {}),
          caches.default.put(tgKey, new Response(rawBytes, { status: 200, headers: warmHeaders })).catch(() => {}),
        ]));
      }
    }
    const baseUrl = new URL(req.url).origin;
    return json({
      file: inserted[0],
      public_url: isPublic ? `${baseUrl}/v1/proj/${proj.project_ref}/storage/public/${code}` : null,
      thumb_url: isPublic && up.thumbTgFileId ? `${baseUrl}/v1/proj/${proj.project_ref}/storage/public/${code}?thumb=1` : null,
    }, 201);
  }

  if (req.method === "POST" && sub === "/storage/sign") {
    const body = await req.json().catch(() => ({}));
    const code = String(body.code || "").trim();
    const ttl = Math.max(60, Math.min(7 * 86400, Number(body.expires_in || 3600)));
    if (!code) return json({ error: "Informe o código do arquivo." }, 400);
    const exp = Math.floor(Date.now() / 1000) + ttl;
    const secret = env.BOT_TOKEN || env.SUPABASE_SERVICE_ROLE_KEY || "cefar-sign";
    const sig = toHex(await hmacSha256Bytes(new TextEncoder().encode(secret), `${proj.project_ref}:${code}:${exp}`));
    const baseUrl = new URL(req.url).origin;
    return json({ signed_url: `${baseUrl}/v1/proj/${proj.project_ref}/storage/signed/${code}?exp=${exp}&sig=${sig}`, expires_at: exp });
  }

  if (req.method === "POST" && sub === "/storage/multipart/init") {
    const body = await req.json();
    const sizeBytes = Number(body.size_bytes || 0);
    if (sizeBytes <= 0) return json({ error: "Tamanho inválido." }, 400);
    if (Number(proj.used_bytes) + sizeBytes > Number(proj.dedicated_bytes)) {
      return json({ error: "Armazenamento dedicado do projeto esgotado." }, 400);
    }
    return json({ upload_id: crypto.randomUUID(), chunk_size: MULTIPART_CHUNK_BYTES });
  }

  if (req.method === "POST" && sub === "/storage/multipart/part") {
    const form = await req.formData();
    const file = form.get("file");
    const idx = Number(form.get("index") || 0);
    if (!(file instanceof File)) return json({ error: "Bloco ausente." }, 400);
    const up = await uploadToTelegramPool(env, file, true);
    return json({ idx, size: file.size, group_id: up.grp.id, message_id: up.messageId, tg_file_id: up.tgFileId });
  }

  if (req.method === "POST" && sub === "/storage/multipart/complete") {
    const body = await req.json();
    const chunks = Array.isArray(body.chunks) ? body.chunks : [];
    const sizeBytes = Number(body.size_bytes || 0);
    if (!chunks.length || sizeBytes <= 0) return json({ error: "Blocos inválidos." }, 400);
    if (Number(proj.used_bytes) + sizeBytes > Number(proj.dedicated_bytes)) {
      return json({ error: "Armazenamento dedicado do projeto esgotado." }, 400);
    }
    const bucket = sanitizeFolder(String(body.bucket || "public")) || "public";
    const isPublic = body.is_public !== false;
    const code = generateFileCode();
    const inserted = await sbFetch(env, "dev_storage_files", {
      method: "POST",
      headers: { Prefer: "return=representation" },
      body: JSON.stringify({
        project_id: proj.id,
        bucket,
        is_public: isPublic,
        code,
        name: String(body.name || "arquivo").slice(0, 180),
        mime_type: body.mime_type || "application/octet-stream",
        size_bytes: sizeBytes,
        group_id: chunks[0].group_id,
        message_id: chunks[0].message_id,
        tg_file_id: chunks[0].tg_file_id,
        chunks,
      }),
    });
    await sbFetch(env, `dev_projects?id=eq.${proj.id}`, {
      method: "PATCH",
      body: JSON.stringify({ used_bytes: Number(proj.used_bytes) + sizeBytes }),
    });
    const baseUrl = new URL(req.url).origin;
    return json({
      file: inserted[0],
      public_url: isPublic ? `${baseUrl}/v1/proj/${proj.project_ref}/storage/public/${code}` : null,
    }, 201);
  }

  return json({ error: "Rota de projeto não encontrada." }, 404);
}

const idLoginCodes = new Map();

async function handleWebIdLogin(req, env, path) {
  if (req.method === "POST" && path === "/auth/id-login/request") {
    const body = await req.json().catch(() => ({}));
    const rawId = String(body.user_id || "").trim();
    if (!/^\d{4,20}$/.test(rawId)) {
      return json({ error: "Informe um ID de usuário numérico válido." }, 400);
    }
    const uid = Number(rawId);
    const prev = idLoginCodes.get(uid);
    if (prev && Date.now() - prev.sentAt < 25_000) {
      return json({ error: "Aguarde alguns segundos antes de solicitar outro código." }, 429);
    }
    const adminIds = new Set(
      (env.ADMIN_IDS || "").split(",").map((s) => s.trim()).filter(Boolean).map((s) => Number(s)),
    );
    const user = (await sbFetch(env, `users?id=eq.${uid}&limit=1`))[0] || null;
    if (!user) {
      return json({ error: "ID de usuário não encontrado. Verifique seu ID ou crie uma conta primeiro." }, 404);
    }
    if (user.status === "banned") return json({ error: "Conta suspensa." }, 403);
    if (user.status === "pending" && !adminIds.has(uid)) {
      return json({ error: "Conta ainda pendente de verificação." }, 403);
    }
    const arr = new Uint32Array(1);
    crypto.getRandomValues(arr);
    const code = String(100000 + (arr[0] % 900000));
    idLoginCodes.set(uid, { code, expiresAt: Date.now() + 5 * 60_000, sentAt: Date.now(), attempts: 0 });
    try {
      await tgCall(env, "sendMessage", {
        chat_id: uid,
        text: `Seu código de acesso CeFar Cloud Web: *${code}*\n\nVálido por 5 minutos. Não compartilhe este código.`,
        parse_mode: "Markdown",
      });
    } catch (e) {
      return json({ error: "Não foi possível enviar o código de confirmação para sua conta." }, 400);
    }
    return json({ ok: true, message: "Código de 6 dígitos enviado para sua conta." });
  }

  if (req.method === "POST" && path === "/auth/id-login/verify") {
    const body = await req.json().catch(() => ({}));
    const rawId = String(body.user_id || "").trim();
    const code = String(body.code || "").trim();
    if (!/^\d{4,20}$/.test(rawId) || !/^\d{6}$/.test(code)) {
      return json({ error: "Informe o ID de usuário e o código de 6 dígitos." }, 400);
    }
    const uid = Number(rawId);
    const entry = idLoginCodes.get(uid);
    if (!entry || Date.now() > entry.expiresAt) {
      idLoginCodes.delete(uid);
      return json({ error: "Código expirado ou não solicitado. Peça um novo código." }, 401);
    }
    entry.attempts += 1;
    if (entry.attempts > 5) {
      idLoginCodes.delete(uid);
      return json({ error: "Muitas tentativas inválidas. Solicite um novo código." }, 429);
    }
    if (entry.code !== code) {
      return json({ error: "Código incorreto." }, 401);
    }
    idLoginCodes.delete(uid);
    const user = (await sbFetch(env, `users?id=eq.${uid}&limit=1`))[0] || null;
    if (!user) return json({ error: "Conta não encontrada." }, 404);
    let tok = user.web_token;
    if (!tok) {
      tok = randToken("cf_usr_", 32);
      await sbFetch(env, `users?id=eq.${uid}`, {
        method: "PATCH",
        body: JSON.stringify({ web_token: tok }),
      });
    }
    return json({
      web_token: tok,
      user: { id: user.id, first_name: user.first_name, username: user.username },
    });
  }
  return null;
}


function xmlEsc(s) {
  return String(s ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

async function handleWebDav(req, env, path, ctx = null) {
  const davHeaders = {
    ...CORS_HEADERS,
    "DAV": "1, 2",
    "MS-Author-Via": "DAV",
    "Allow": "OPTIONS, PROPFIND, GET, HEAD, PUT, DELETE, MKCOL, MOVE, COPY, LOCK, UNLOCK",
  };

  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: davHeaders });
  }

  const auth = req.headers.get("authorization") || "";
  if (!auth.toLowerCase().startsWith("basic ")) {
    return new Response("Autenticacao WebDAV necessaria.", {
      status: 401,
      headers: { ...davHeaders, "WWW-Authenticate": 'Basic realm="CeFar Cloud WebDAV"' },
    });
  }

  let decoded = "";
  try {
    decoded = atob(auth.slice(6).trim());
  } catch {
    return new Response("Credenciais invalidas.", {
      status: 401,
      headers: { ...davHeaders, "WWW-Authenticate": 'Basic realm="CeFar Cloud WebDAV"' },
    });
  }
  const sepIdx = decoded.indexOf(":");
  const uUser = sepIdx >= 0 ? decoded.slice(0, sepIdx).trim() : decoded.trim();
  const uPass = sepIdx >= 0 ? decoded.slice(sepIdx + 1).trim() : "";
  const token = uPass.startsWith("cf_usr_") ? uPass : (uUser.startsWith("cf_usr_") ? uUser : "");
  if (!token) {
    return new Response("Informe seu Token Web (cf_usr_...) na senha.", {
      status: 401,
      headers: { ...davHeaders, "WWW-Authenticate": 'Basic realm="CeFar Cloud WebDAV"' },
    });
  }

  const user = (await sbFetch(env, `users?web_token=eq.${encodeURIComponent(token)}&limit=1`))[0] || null;
  if (!user || user.status === "banned") {
    return new Response("Token invalido ou conta suspensa.", {
      status: 401,
      headers: { ...davHeaders, "WWW-Authenticate": 'Basic realm="CeFar Cloud WebDAV"' },
    });
  }
  const uid = Number(user.id);
  const ONE_TB = 1099511627776;
  if (Number(user.quota_bytes || 0) < ONE_TB) {
    await sbFetch(env, `users?id=eq.${uid}`, {
      method: "PATCH",
      body: JSON.stringify({ base_quota_bytes: ONE_TB, quota_bytes: ONE_TB }),
    }).catch(() => {});
    user.quota_bytes = ONE_TB;
  }

  const subRaw = path.replace(/^\/webdav\/?/, "");
  const parts = subRaw.split("/").filter(Boolean).map((p) => decodeURIComponent(p));

  const [folders, files] = await Promise.all([
    sbFetch(env, `folders?user_id=eq.${uid}&order=name.asc&limit=200`),
    sbFetch(env, `files?user_id=eq.${uid}&status=eq.ready&select=*,file_chunks(idx,tg_file_id,size_bytes)&order=created_at.desc&limit=500`),
  ]);

  let targetFolder = null;
  let targetFile = null;
  let isRoot = parts.length === 0;

  if (parts.length === 1) {
    targetFolder = folders.find((fo) => fo.name === parts[0]) || null;
    if (!targetFolder) {
      targetFile = files.find((fi) => !fi.folder_id && fi.name === parts[0]) || null;
    }
  } else if (parts.length >= 2) {
    targetFolder = folders.find((fo) => fo.name === parts[0]) || null;
    if (targetFolder) {
      const fName = parts.slice(1).join("_");
      targetFile = files.find((fi) => fi.folder_id === targetFolder.id && fi.name === fName) || null;
      if (parts.length === 2 && !targetFile) {
        // Check if it is a file inside folder
        targetFile = files.find((fi) => fi.folder_id === targetFolder.id && fi.name === parts[1]) || null;
      }
      if (targetFile) {
        targetFolder = null;
      } else {
        targetFolder = { ...targetFolder, _missingChild: parts[1] };
      }
    }
  }

  const baseHref = "/webdav";

  if (req.method === "PROPFIND") {
    const depth = (req.headers.get("depth") || "1").trim();
    if (!isRoot && !targetFolder && !targetFile) {
      return new Response("Nao encontrado.", { status: 404, headers: davHeaders });
    }
    if (targetFolder?._missingChild) {
      return new Response("Nao encontrado.", { status: 404, headers: davHeaders });
    }

    const resps = [];
    const pushFolderResp = (href, name, createdAt) => {
      const dt = new Date(createdAt || Date.now()).toUTCString();
      resps.push(`
  <d:response>
    <d:href>${xmlEsc(href)}</d:href>
    <d:propstat>
      <d:prop>
        <d:displayname>${xmlEsc(name)}</d:displayname>
        <d:resourcetype><d:collection/></d:resourcetype>
        <d:getlastmodified>${xmlEsc(dt)}</d:getlastmodified>
      </d:prop>
      <d:status>HTTP/1.1 200 OK</d:status>
    </d:propstat>
  </d:response>`);
    };

    const pushFileResp = (href, f) => {
      const dt = new Date(f.created_at || Date.now()).toUTCString();
      resps.push(`
  <d:response>
    <d:href>${xmlEsc(href)}</d:href>
    <d:propstat>
      <d:prop>
        <d:displayname>${xmlEsc(f.name)}</d:displayname>
        <d:resourcetype/>
        <d:getcontentlength>${Number(f.size_bytes || 0)}</d:getcontentlength>
        <d:getcontenttype>${xmlEsc(f.mime_type || "application/octet-stream")}</d:getcontenttype>
        <d:getlastmodified>${xmlEsc(dt)}</d:getlastmodified>
        <d:getetag>"${xmlEsc(f.code)}"</d:getetag>
      </d:prop>
      <d:status>HTTP/1.1 200 OK</d:status>
    </d:propstat>
  </d:response>`);
    };

    if (isRoot) {
      pushFolderResp(`${baseHref}/`, "CeFar Cloud", user.created_at);
      if (depth !== "0") {
        for (const fo of folders) {
          pushFolderResp(`${baseHref}/${encodeURIComponent(fo.name)}/`, fo.name, fo.created_at);
        }
        for (const fi of files.filter((x) => !x.folder_id)) {
          pushFileResp(`${baseHref}/${encodeURIComponent(fi.name)}`, fi);
        }
      }
    } else if (targetFolder) {
      const encFo = encodeURIComponent(targetFolder.name);
      pushFolderResp(`${baseHref}/${encFo}/`, targetFolder.name, targetFolder.created_at);
      if (depth !== "0") {
        for (const fi of files.filter((x) => x.folder_id === targetFolder.id)) {
          pushFileResp(`${baseHref}/${encFo}/${encodeURIComponent(fi.name)}`, fi);
        }
      }
    } else if (targetFile) {
      const encHref = targetFile.folder_id
        ? `${baseHref}/${encodeURIComponent(folders.find((x) => x.id === targetFile.folder_id)?.name || "pasta")}/${encodeURIComponent(targetFile.name)}`
        : `${baseHref}/${encodeURIComponent(targetFile.name)}`;
      pushFileResp(encHref, targetFile);
    }

    const xml = `<?xml version="1.0" encoding="utf-8"?>\n<d:multistatus xmlns:d="DAV:">${resps.join("")}\n</d:multistatus>`;
    return new Response(xml, {
      status: 207,
      headers: { ...davHeaders, "Content-Type": "application/xml; charset=utf-8" },
    });
  }

  if (req.method === "GET" || req.method === "HEAD") {
    if (isRoot || (targetFolder && !targetFolder._missingChild)) {
      return new Response("CeFar Cloud WebDAV Directory", { status: 200, headers: davHeaders });
    }
    if (!targetFile) return new Response("Nao encontrado.", { status: 404, headers: davHeaders });
    const fileEtag = `"${targetFile.code}"`;
    if (req.method === "HEAD") {
      return new Response(null, {
        status: 200,
        headers: {
          ...davHeaders,
          "Content-Length": String(targetFile.size_bytes || 0),
          "Content-Type": targetFile.mime_type || "application/octet-stream",
          "Accept-Ranges": "bytes",
          "ETag": fileEtag,
          "Cache-Control": "private, max-age=60",
        },
      });
    }
    if (!req.headers.get("range") && req.headers.get("if-none-match") === fileEtag) {
      return new Response(null, {
        status: 304,
        headers: { ...davHeaders, "ETag": fileEtag, "Cache-Control": "public, max-age=86400, immutable" },
      });
    }
    const ext = String(targetFile.name || "").split(".").pop().toLowerCase();
    const mimeMap = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp", gif: "image/gif", mp4: "video/mp4", mkv: "video/x-matroska", webm: "video/webm", pdf: "application/pdf", mp3: "audio/mpeg" };
    const effectiveMime = targetFile.mime_type || mimeMap[ext] || "application/octet-stream";
    if (Array.isArray(targetFile.chunks) && targetFile.chunks.length > 0) {
      return streamChunkedMedia(req, env, targetFile.chunks, targetFile.size_bytes, targetFile.name, effectiveMime, false);
    }
    const dbChunks = Array.isArray(targetFile.file_chunks)
      ? [...targetFile.file_chunks].sort((a, b) => Number(a.idx ?? 0) - Number(b.idx ?? 0))
      : await sbFetch(env, `file_chunks?file_id=eq.${targetFile.id}&order=idx.asc&limit=500`);
    if (dbChunks.length > 1) {
      return streamChunkedMedia(req, env, dbChunks, targetFile.size_bytes, targetFile.name, effectiveMime, false);
    }
    const tgId = dbChunks[0]?.tg_file_id || targetFile.tg_file_id;
    if (!tgId) return new Response("Midia indisponivel.", { status: 404, headers: davHeaders });
    return streamTelegramMedia(req, env, tgId, targetFile.name, effectiveMime, false, ctx);
  }

  if (req.method === "MKCOL") {
    if (!parts.length) return new Response("Ja existe.", { status: 405, headers: davHeaders });
    const folderName = sanitizeFolder(parts[0]);
    if (!folderName) return new Response("Nome invalido.", { status: 400, headers: davHeaders });
    if (folders.some((fo) => fo.name === folderName)) {
      return new Response("Pasta ja existe.", { status: 405, headers: davHeaders });
    }
    await sbFetch(env, "folders", {
      method: "POST",
      headers: { Prefer: "return=minimal" },
      body: JSON.stringify({ user_id: uid, name: folderName }),
    });
    return new Response("Created", { status: 201, headers: davHeaders });
  }

  if (req.method === "PUT") {
    if (!parts.length) return new Response("Caminho invalido.", { status: 400, headers: davHeaders });
    let destFolderId = null;
    let fileName = parts[parts.length - 1];
    if (parts.length >= 2) {
      const fNameFolder = sanitizeFolder(parts[0]);
      let fo = folders.find((x) => x.name === fNameFolder);
      if (!fo && fNameFolder) {
        const created = await sbFetch(env, "folders", {
          method: "POST",
          headers: { Prefer: "return=representation" },
          body: JSON.stringify({ user_id: uid, name: fNameFolder }),
        });
        fo = created[0];
      }
      destFolderId = fo?.id || null;
      if (parts.length > 2) fileName = parts.slice(1).join("_");
    }

    const buf = await req.arrayBuffer();
    const sizeBytes = buf.byteLength;
    const isNodeRuntime = typeof process !== "undefined" && Boolean(process.versions?.node);
    const maxDavBytes = isNodeRuntime ? 500 * 1024 * 1024 : 95 * 1024 * 1024;
    if (sizeBytes > maxDavBytes) {
      return new Response("Arquivo excede o limite WebDAV; use o site/Mini App para enviar qualquer tamanho.", { status: 413, headers: davHeaders });
    }
    if (Number(user.used_bytes || 0) + sizeBytes > Number(user.quota_bytes || ONE_TB)) {
      return new Response("Cota esgotada.", { status: 507, headers: davHeaders });
    }

    // Remove arquivo anterior com mesmo nome nessa pasta (overwrite WebDAV)
    const existing = files.find((fi) => (fi.folder_id || null) === destFolderId && fi.name === fileName);
    let usedDelta = sizeBytes;
    if (existing) {
      await sbFetch(env, `files?id=eq.${existing.id}`, { method: "DELETE" }).catch(() => {});
      usedDelta -= Number(existing.size_bytes || 0);
    }

    const mime = req.headers.get("content-type") || "application/octet-stream";
    const chunkSize = MULTIPART_CHUNK_BYTES;
    const chunks = [];
    if (sizeBytes <= chunkSize) {
      const up = await uploadToTelegramPool(env, new File([buf], fileName, { type: mime }));
      chunks.push({
        part: 1,
        size: sizeBytes,
        group_id: up.grp.id,
        message_id: up.messageId,
        tg_file_id: up.tgFileId,
      });
    } else {
      let part = 1;
      for (let off = 0; off < sizeBytes; off += chunkSize) {
        const slice = buf.slice(off, Math.min(sizeBytes, off + chunkSize));
        const up = await uploadToTelegramPool(env, new File([slice], `${fileName}.part${part}`, { type: "application/octet-stream" }));
        chunks.push({
          part: part++,
          size: slice.byteLength,
          group_id: up.grp.id,
          message_id: up.messageId,
          tg_file_id: up.tgFileId,
        });
      }
    }

    const code = generateFileCode();
    const insertedFiles = await sbFetch(env, "files", {
      method: "POST",
      headers: { Prefer: "return=representation" },
      body: JSON.stringify({
        user_id: uid,
        folder_id: destFolderId,
        code,
        name: fileName.slice(0, 180),
        mime_type: mime,
        size_bytes: sizeBytes,
        chunks: chunks.length > 1 ? chunks : null,
        status: "ready",
      }),
    });
    const newFileId = insertedFiles[0]?.id;
    if (newFileId) {
      for (let idx = 0; idx < chunks.length; idx++) {
        const ch = chunks[idx];
        await sbFetch(env, "file_chunks", {
          method: "POST",
          headers: { Prefer: "return=minimal" },
          body: JSON.stringify({
            file_id: newFileId,
            idx,
            group_id: ch.group_id,
            message_id: ch.message_id,
            tg_file_id: ch.tg_file_id,
            size_bytes: ch.size,
          }),
        });
      }
    }

    await sbFetch(env, `users?id=eq.${uid}`, {
      method: "PATCH",
      body: JSON.stringify({ used_bytes: Math.max(0, Number(user.used_bytes || 0) + usedDelta) }),
    });

    return new Response("Created", { status: 201, headers: davHeaders });
  }

  if (req.method === "DELETE") {
    if (targetFile) {
      await sbFetch(env, `files?id=eq.${targetFile.id}`, { method: "DELETE" });
      await sbFetch(env, `users?id=eq.${uid}`, {
        method: "PATCH",
        body: JSON.stringify({ used_bytes: Math.max(0, Number(user.used_bytes || 0) - Number(targetFile.size_bytes || 0)) }),
      });
      return new Response(null, { status: 204, headers: davHeaders });
    }
    if (targetFolder && !targetFolder._missingChild) {
      const hasFiles = files.some((x) => x.folder_id === targetFolder.id);
      if (hasFiles) return new Response("Pasta nao vazia.", { status: 409, headers: davHeaders });
      await sbFetch(env, `folders?id=eq.${targetFolder.id}`, { method: "DELETE" });
      return new Response(null, { status: 204, headers: davHeaders });
    }
    return new Response("Nao encontrado.", { status: 404, headers: davHeaders });
  }

  if (req.method === "MOVE") {
    const destHdr = req.headers.get("destination") || "";
    if (!destHdr) return new Response("Destination ausente.", { status: 400, headers: davHeaders });
    let destPath = destHdr;
    try { destPath = new URL(destHdr).pathname; } catch {}
    const dParts = destPath.replace(/^\/webdav\/?/, "").split("/").filter(Boolean).map((p) => decodeURIComponent(p));
    if (!dParts.length) return new Response("Destino invalido.", { status: 400, headers: davHeaders });

    if (targetFile) {
      let newFolderId = null;
      let newName = dParts[dParts.length - 1];
      if (dParts.length >= 2) {
        const fo = folders.find((x) => x.name === sanitizeFolder(dParts[0]));
        newFolderId = fo?.id || null;
      }
      await sbFetch(env, `files?id=eq.${targetFile.id}`, {
        method: "PATCH",
        body: JSON.stringify({ folder_id: newFolderId, name: newName.slice(0, 180) }),
      });
      return new Response("Created", { status: 201, headers: davHeaders });
    }
    if (targetFolder && !targetFolder._missingChild) {
      const newFoName = sanitizeFolder(dParts[0]);
      if (newFoName) {
        await sbFetch(env, `folders?id=eq.${targetFolder.id}`, {
          method: "PATCH",
          body: JSON.stringify({ name: newFoName }),
        });
      }
      return new Response("Created", { status: 201, headers: davHeaders });
    }
    return new Response("Nao encontrado.", { status: 404, headers: davHeaders });
  }

  if (req.method === "COPY") {
    const destHdr = req.headers.get("destination") || "";
    if (!destHdr) return new Response("Destination ausente.", { status: 400, headers: davHeaders });
    let destPath = destHdr;
    try { destPath = new URL(destHdr).pathname; } catch {}
    const dParts = destPath.replace(/^\/webdav\/?/, "").split("/").filter(Boolean).map((p) => decodeURIComponent(p));
    if (!dParts.length) return new Response("Destino invalido.", { status: 400, headers: davHeaders });
    if (targetFile) {
      let newFolderId = null;
      const newName = dParts[dParts.length - 1];
      if (dParts.length >= 2) {
        const fo = folders.find((x) => x.name === sanitizeFolder(dParts[0]));
        newFolderId = fo?.id || null;
      }
      const copyCode = generateFileCode();
      const insertedCopy = await sbFetch(env, "files", {
        method: "POST",
        headers: { Prefer: "return=representation" },
        body: JSON.stringify({
          user_id: uid,
          folder_id: newFolderId,
          code: copyCode,
          name: newName.slice(0, 180),
          mime_type: targetFile.mime_type || "application/octet-stream",
          size_bytes: Number(targetFile.size_bytes || 0),
          chunks: targetFile.chunks || null,
          tg_file_id: targetFile.tg_file_id || null,
          status: "ready",
        }),
      });
      const copyFileId = insertedCopy[0]?.id;
      const srcChunks = Array.isArray(targetFile.file_chunks) ? targetFile.file_chunks : [];
      if (copyFileId && srcChunks.length) {
        for (const ch of srcChunks) {
          await sbFetch(env, "file_chunks", {
            method: "POST",
            headers: { Prefer: "return=minimal" },
            body: JSON.stringify({
              file_id: copyFileId,
              idx: ch.idx,
              group_id: ch.group_id,
              message_id: ch.message_id,
              tg_file_id: ch.tg_file_id,
              size_bytes: ch.size_bytes,
            }),
          });
        }
      }
      return new Response("Created", { status: 201, headers: davHeaders });
    }
    return new Response("Nao encontrado.", { status: 404, headers: davHeaders });
  }

  if (req.method === "LOCK") {
    const lockToken = `opaquelocktoken:${crypto.randomUUID()}`;
    const lockXml = `<?xml version="1.0" encoding="utf-8"?>
<d:prop xmlns:d="DAV:">
  <d:lockdiscovery>
    <d:activelock>
      <d:locktype><d:write/></d:locktype>
      <d:lockscope><d:exclusive/></d:lockscope>
      <d:depth>0</d:depth>
      <d:owner><d:href>${xmlEsc(uUser || "aethelkov")}</d:href></d:owner>
      <d:timeout>Second-3600</d:timeout>
      <d:locktoken><d:href>${lockToken}</d:href></d:locktoken>
    </d:activelock>
  </d:lockdiscovery>
</d:prop>`;
    return new Response(lockXml, {
      status: 200,
      headers: {
        ...davHeaders,
        "Content-Type": "application/xml; charset=utf-8",
        "Lock-Token": `<${lockToken}>`,
      },
    });
  }

  if (req.method === "UNLOCK") {
    return new Response(null, { status: 204, headers: davHeaders });
  }

  return new Response("Metodo nao suportado.", { status: 405, headers: davHeaders });
}

export default {
  async fetch(req, env, ctx) {
    if (req.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    try {
      const url = new URL(req.url);
      const path = url.pathname.replace(/^\/(functions\/v1\/)?cefar-api/, "") || "/";

      if (req.method === "GET" && path === "/health") {
        return json({
          ok: true,
          service: "cefar-api",
          runtime: typeof globalThis.__CEFAR_NODE_RUNTIME !== "undefined" ? "render-node" : "cloudflare-worker",
          ts: Date.now(),
        });
      }

      // 1. Rotas Públicas da API do Desenvolvedor (/v1/proj/:ref/...)
      if (path.startsWith("/v1/proj/")) {
        const pubRes = await handlePublicProjectApi(req, env, path, ctx);
        if (pubRes) return pubRes;
      }

      // 1b. Login Web via ID de Usuário
      if (path.startsWith("/auth/id-login/")) {
        const idRes = await handleWebIdLogin(req, env, path);
        if (idRes) return idRes;
      }

      // 1c. Servidor WebDAV (/webdav/*) para CX File Explorer, FolderSync, etc.
      if (path === "/webdav" || path.startsWith("/webdav/")) {
        return await handleWebDav(req, env, path, ctx);
      }

      // 2. Rotas do Mini App (autenticadas via Telegram initData)
      const botUsername = env.BOT_USERNAME || "cefar_cloud_bot";
      const adminIds = new Set(
        (env.ADMIN_IDS || "")
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
          .map((s) => Number(s)),
      );

      const initData = req.headers.get("x-telegram-init-data") || url.searchParams.get("initData") || "";
      const webToken = (req.headers.get("x-web-token") || url.searchParams.get("webToken") || "").trim();

      let user = null;
      if (initData) {
        const tgUser = await verifyTelegramInitData(env, initData);
        if (!tgUser) return json({ error: "Sessão Telegram inválida ou expirada." }, 401);
        user = (await sbFetch(env, `users?id=eq.${tgUser.id}&limit=1`))[0] || null;
      } else if (webToken && webToken.startsWith("cf_usr_")) {
        user = (await sbFetch(env, `users?web_token=eq.${encodeURIComponent(webToken)}&limit=1`))[0] || null;
        if (!user) return json({ error: "Token de usuário inválido ou revogado." }, 401);
      } else {
        return json({ error: "Sessão inválida. Entre pelo Telegram ou informe seu Token de Usuário." }, 401);
      }

      const uid = Number(user?.id || 0);
      const isAdmin = adminIds.has(uid);
      if (!user) return json({ error: "Conta não encontrada. Envie /start no bot." }, 403);
      if (user.status === "banned") return json({ error: "Conta suspensa." }, 403);
      if (user.status === "pending" && !isAdmin) {
        return json({ error: "Conta não verificada. Use /verify no bot primeiro." }, 403);
      }

      async function ensureWebToken() {
        const ONE_TB = 1099511627776;
        const patch = {};
        if (!user.web_token) {
          patch.web_token = randToken("cf_usr_", 32);
          user.web_token = patch.web_token;
        }
        if (Number(user.base_quota_bytes || 0) < ONE_TB) {
          patch.base_quota_bytes = ONE_TB;
          user.base_quota_bytes = ONE_TB;
        }
        if (Number(user.quota_bytes || 0) < ONE_TB) {
          patch.quota_bytes = ONE_TB;
          user.quota_bytes = ONE_TB;
        }
        if (Object.keys(patch).length > 0) {
          await sbFetch(env, `users?id=eq.${uid}`, {
            method: "PATCH",
            body: JSON.stringify(patch),
          });
        }
      }

      if (req.method === "POST" && path === "/web-token/rotate") {
        const tok = randToken("cf_usr_", 32);
        await sbFetch(env, `users?id=eq.${uid}`, {
          method: "PATCH",
          body: JSON.stringify({ web_token: tok }),
        });
        user.web_token = tok;
        return json({ web_token: tok });
      }

      if (req.method === "GET" && path === "/bootstrap") {
        await ensureWebToken();
        const [grants, trustEvents, folders, files] = await Promise.all([
          sbFetch(env, `quota_grants?user_id=eq.${uid}&revoked=eq.false&order=created_at.desc&limit=20`),
          sbFetch(env, `trust_events?user_id=eq.${uid}&order=created_at.desc&limit=10`),
          sbFetch(env, `folders?user_id=eq.${uid}&order=name.asc&limit=100`),
          sbFetch(env, `files?user_id=eq.${uid}&status=eq.ready&folder_id=is.null&order=created_at.desc&limit=200`),
        ]);
        return json({ user, is_admin: isAdmin, grants, trust_events: trustEvents, folders, files, bot_username: botUsername });
      }

      if (req.method === "GET" && path === "/me") {
        await ensureWebToken();
        const [grants, trustEvents] = await Promise.all([
          sbFetch(env, `quota_grants?user_id=eq.${uid}&revoked=eq.false&order=created_at.desc&limit=20`),
          sbFetch(env, `trust_events?user_id=eq.${uid}&order=created_at.desc&limit=10`),
        ]);
        return json({ user, is_admin: isAdmin, grants, trust_events: trustEvents, bot_username: botUsername });
      }

      if (req.method === "GET" && path === "/files") {
        const folderId = url.searchParams.get("folder_id");
        const q = (url.searchParams.get("q") || "").trim();
        const folders = await sbFetch(env, `folders?user_id=eq.${uid}&order=name.asc&limit=100`);

        let filesQuery = `files?user_id=eq.${uid}&status=eq.ready&order=created_at.desc&limit=200`;
        if (q) {
          const clean = encodeURIComponent(`*${q.replace(/[*%]/g, "")}*`);
          filesQuery += `&name=ilike.${clean}`;
        } else if (folderId && folderId !== "0") {
          filesQuery += `&folder_id=eq.${Number(folderId)}`;
        } else {
          filesQuery += `&folder_id=is.null`;
        }
        const files = await sbFetch(env, filesQuery);
        return json({ folders, files });
      }

      if (req.method === "POST" && path === "/folders") {
        const body = await req.json();
        const name = sanitizeFolder(String(body.name || ""));
        if (!name) return json({ error: "Nome inválido (use letras, números, - ou _)." }, 400);
        const rows = await sbFetch(env, "folders", {
          method: "POST",
          headers: { Prefer: "return=representation" },
          body: JSON.stringify({ user_id: uid, name }),
        });
        return json({ folder: rows[0] });
      }

      const delFolderMatch = path.match(/^\/folders\/(\d+)$/);
      if (req.method === "DELETE" && delFolderMatch) {
        const fid = Number(delFolderMatch[1]);
        const inFolder = await sbFetch(env, `files?user_id=eq.${uid}&folder_id=eq.${fid}&status=eq.ready&limit=1`);
        if (inFolder.length > 0) return json({ error: "A pasta não está vazia." }, 400);
        await sbFetch(env, `folders?id=eq.${fid}&user_id=eq.${uid}`, { method: "DELETE" });
        return json({ ok: true });
      }

      if (req.method === "POST" && path === "/files/multipart/init") {
        const body = await req.json();
        const sizeBytes = Number(body.size_bytes || 0);
        if (sizeBytes <= 0) return json({ error: "Tamanho inválido." }, 400);
        const reserved = await sbRpc(env, "reserve_quota", { p_user: uid, p_bytes: sizeBytes });
        if (!reserved) return json({ error: "Cota insuficiente para este arquivo." }, 400);
        return json({ upload_id: crypto.randomUUID(), chunk_size: MULTIPART_CHUNK_BYTES });
      }

      if (req.method === "POST" && path === "/files/multipart/part") {
        const form = await req.formData();
        const file = form.get("file");
        const idx = Number(form.get("index") || 0);
        if (!(file instanceof File)) return json({ error: "Bloco ausente." }, 400);
        const up = await uploadToTelegramPool(env, file, true);
        return json({ idx, size: file.size, group_id: up.grp.id, message_id: up.messageId, tg_file_id: up.tgFileId });
      }

      if (req.method === "POST" && path === "/files/multipart/complete") {
        const body = await req.json();
        const chunks = Array.isArray(body.chunks) ? body.chunks : [];
        const sizeBytes = Number(body.size_bytes || 0);
        const folderId = body.folder_id ? Number(body.folder_id) : null;
        if (!chunks.length || sizeBytes <= 0) return json({ error: "Blocos inválidos." }, 400);
        const code = generateFileCode();
        const insertedFiles = await sbFetch(env, "files", {
          method: "POST",
          headers: { Prefer: "return=representation" },
          body: JSON.stringify({
            user_id: uid,
            folder_id: folderId,
            name: String(body.name || "arquivo").slice(0, 180),
            size_bytes: sizeBytes,
            mime_type: body.mime_type || "application/octet-stream",
            chunks_count: chunks.length,
            chunks,
            status: "ready",
            code,
          }),
        });
        const fileRow = insertedFiles[0];
        for (const ch of chunks) {
          await sbFetch(env, "file_chunks", {
            method: "POST",
            headers: { Prefer: "return=minimal" },
            body: JSON.stringify({
              file_id: fileRow.id,
              idx: Number(ch.idx ?? 0),
              size_bytes: Number(ch.size ?? 0),
              group_id: ch.group_id,
              message_id: ch.message_id,
              tg_file_id: ch.tg_file_id,
            }),
          }).catch(() => {});
        }
        await sbRpc(env, "touch_activity", { p_user: uid }).catch(() => {});
        return json({ file: fileRow });
      }

      if (req.method === "POST" && path === "/files/upload") {
        const form = await req.formData();
        const file = form.get("file");
        const folderIdRaw = form.get("folder_id");
        const folderId = folderIdRaw && String(folderIdRaw) !== "0" ? Number(folderIdRaw) : null;
        if (!(file instanceof File)) return json({ error: "Arquivo ausente." }, 400);
        if (file.size > 48 * 1024 * 1024) {
          return json({ error: "Pelo app web o limite direto é 48 MB; para até 2 GB envie direto no chat do bot." }, 413);
        }

        const reserved = await sbRpc(env, "reserve_quota", { p_user: uid, p_bytes: file.size });
        if (!reserved) return json({ error: "Cota insuficiente." }, 400);

        try {
          const up = await uploadToTelegramPool(env, file);
          const fingerprint = up.fileUniqueId ? `tg:${up.fileUniqueId}` : null;
          const code = generateFileCode();
          const insertedFiles = await sbFetch(env, "files", {
            method: "POST",
            headers: { Prefer: "return=representation" },
            body: JSON.stringify({
              user_id: uid,
              folder_id: folderId,
              name: file.name.slice(0, 180),
              size_bytes: file.size,
              mime_type: up.mime || null,
              chunks_count: 1,
              status: "ready",
              code,
              fingerprint,
            }),
          });
          const fileRow = insertedFiles[0];
          const insertedChunks = await sbFetch(env, "file_chunks", {
            method: "POST",
            headers: { Prefer: "return=representation" },
            body: JSON.stringify({
              file_id: fileRow.id,
              idx: 0,
              size_bytes: file.size,
              group_id: up.grp.id,
              message_id: up.messageId,
              tg_file_id: up.tgFileId,
            }),
          });

          const bkpPromise = (async () => {
            const bkpGroups = await sbFetch(env, `storage_groups?kind=eq.backup&status=eq.active&limit=5`);
            if (!bkpGroups.length) return;
            const bkp = bkpGroups[0];
            const bRes = await tgCall(env, "copyMessage", { chat_id: bkp.chat_id, from_chat_id: up.grp.chat_id, message_id: up.messageId });
            await sbFetch(env, "chunk_replicas", {
              method: "POST",
              headers: { Prefer: "return=minimal" },
              body: JSON.stringify({
                chunk_id: insertedChunks[0].id,
                group_id: bkp.id,
                message_id: bRes.message_id,
                tg_file_id: up.tgFileId,
                size_bytes: file.size,
              }),
            });
          })().catch(() => {});
          ctx.waitUntil(bkpPromise);

          await sbRpc(env, "touch_activity", { p_user: uid }).catch(() => {});
          return json({ file: fileRow });
        } catch (err) {
          await sbRpc(env, "release_quota", { p_user: uid, p_bytes: file.size }).catch(() => {});
          throw err;
        }
      }

      const fileMatch = path.match(/^\/files\/(CF-[A-Z0-9]+)(?:\/([a-z-]+))?$/);
      if (fileMatch) {
        const code = fileMatch[1];
        const sub = fileMatch[2] || "";
        const found = await sbFetch(env, `files?code=eq.${code}&user_id=eq.${uid}&status=eq.ready&select=*,file_chunks(idx,tg_file_id,size_bytes)&limit=1`);
        if (!found.length) return json({ error: "Arquivo não encontrado." }, 404);
        const fileRow = found[0];

        if (req.method === "PATCH" && !sub) {
          const body = await req.json();
          const patch = {};
          if (typeof body.name === "string" && body.name.trim()) patch.name = body.name.trim().slice(0, 180);
          if ("folder_id" in body) patch.folder_id = body.folder_id ? Number(body.folder_id) : null;
          const updated = await sbFetch(env, `files?id=eq.${fileRow.id}`, {
            method: "PATCH",
            headers: { Prefer: "return=representation" },
            body: JSON.stringify(patch),
          });
          return json({ file: updated[0] });
        }

        if (req.method === "DELETE" && !sub) {
          await deleteFileEverywhere(env, fileRow);
          return json({ ok: true });
        }

        if (req.method === "POST" && sub === "share") {
          if (user.status !== "active" && !isAdmin) {
            return json({ error: "Compartilhamento liberado após sair da quarentena." }, 403);
          }
          const body = await req.json();
          let expiresAt = null;
          if (body.ttl === "24h") expiresAt = new Date(Date.now() + 24 * 3600 * 1000).toISOString();
          else if (body.ttl === "7d") expiresAt = new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString();
          const maxUses = Number(body.max_uses) > 0 ? Number(body.max_uses) : null;

          const links = await sbFetch(env, "share_links", {
            method: "POST",
            headers: { Prefer: "return=representation" },
            body: JSON.stringify({ file_id: fileRow.id, owner_id: uid, expires_at: expiresAt, max_uses: maxUses }),
          });
          const tok = links[0].token;
          return json({ token: tok, url: `https://t.me/${botUsername}?start=sh_${tok}` });
        }

        if (req.method === "POST" && sub === "send-to-chat") {
          const chunks = await sbFetch(env, `file_chunks?file_id=eq.${fileRow.id}&idx=eq.0&limit=1`);
          if (!chunks.length) return json({ error: "Chunk não encontrado." }, 404);
          const grp = await sbFetch(env, `storage_groups?id=eq.${chunks[0].group_id}&limit=1`);
          await tgCall(env, "copyMessage", { chat_id: uid, from_chat_id: grp[0].chat_id, message_id: chunks[0].message_id });
          await sbRpc(env, "touch_activity", { p_user: uid }).catch(() => {});
          return json({ ok: true });
        }

        if (req.method === "GET" && sub === "content") {
          const dl = url.searchParams.get("download") === "1";
          if (Array.isArray(fileRow.chunks) && fileRow.chunks.length > 0) {
            return streamChunkedMedia(req, env, fileRow.chunks, fileRow.size_bytes, fileRow.name, fileRow.mime_type, dl);
          }
          const chunks = Array.isArray(fileRow.file_chunks)
            ? [...fileRow.file_chunks].sort((a, b) => Number(a.idx ?? 0) - Number(b.idx ?? 0))
            : await sbFetch(env, `file_chunks?file_id=eq.${fileRow.id}&order=idx.asc&limit=500`);
          if (!chunks.length) return json({ error: "Mídia indisponível." }, 404);
          if (chunks.length > 1) {
            return streamChunkedMedia(req, env, chunks, fileRow.size_bytes, fileRow.name, fileRow.mime_type, dl);
          }
          if (Number(fileRow.size_bytes) > 20 * 1024 * 1024) {
            return json({ error: "Arquivo > 20 MB enviado em bloco único. Use 'Enviar no Chat'." }, 413);
          }
          return streamTelegramMedia(req, env, chunks[0].tg_file_id, fileRow.name, fileRow.mime_type, dl, ctx);
        }
      }

      if (req.method === "POST" && path === "/invite") {
        if (user.status !== "active" && !isAdmin) return json({ error: "Disponível após quarentena." }, 403);
        const unused = await sbFetch(env, `invites?owner_id=eq.${uid}&used_by=is.null&limit=50`);
        if (Number(user.vouches_left) <= 0 || unused.length >= Number(user.vouches_left)) {
          return json({ error: "Limite de convites atingido." }, 400);
        }
        const rows = await sbFetch(env, "invites", {
          method: "POST",
          headers: { Prefer: "return=representation" },
          body: JSON.stringify({ owner_id: uid }),
        });
        return json({ url: `https://t.me/${botUsername}?start=inv_${rows[0].code}` });
      }

      if (req.method === "POST" && path === "/redeem") {
        const body = await req.json();
        const code = String(body.code || "").trim().toUpperCase();
        const promos = await sbFetch(env, `promotions?code=eq.${encodeURIComponent(code)}&mode=eq.code&limit=1`);
        if (!promos.length) return json({ error: "Código inválido." }, 404);
        const ok = await sbRpc(env, "redeem_promo", { p_promo: promos[0].id, p_user: uid });
        if (!ok) return json({ error: "Não foi possível resgatar (já usado, esgotado ou expirado)." }, 400);
        return json({ ok: true, promo: promos[0] });
      }

      // =================================================================
      // MODO DESENVOLVEDOR (Organizações, Projetos, Tabelas, SQL, Auth, Storage)
      // =================================================================
      if (path.startsWith("/dev")) {
        const devQuota = Number(user.dev_quota_bytes || DEFAULT_DEV_QUOTA_BYTES);

        if (req.method === "GET" && path === "/dev/status") {
          const [orgs, projects] = await Promise.all([
            sbFetch(env, `dev_organizations?owner_id=eq.${uid}&order=created_at.desc`),
            sbFetch(env, `dev_projects?owner_id=eq.${uid}&order=created_at.desc`),
          ]);
          const dedicatedTotal = projects.reduce((acc, p) => acc + Number(p.dedicated_bytes || 0), 0);
          return json({
            dev_enabled: Boolean(user.dev_enabled),
            dev_quota_bytes: devQuota,
            dedicated_total_bytes: dedicatedTotal,
            available_bytes: Math.max(0, devQuota - dedicatedTotal),
            organizations: orgs,
            projects,
          });
        }

        if (req.method === "POST" && path === "/dev/activate") {
          await sbFetch(env, `users?id=eq.${uid}`, {
            method: "PATCH",
            body: JSON.stringify({ dev_enabled: true }),
          });
          return json({ ok: true });
        }

        if (req.method === "POST" && path === "/dev/orgs") {
          const body = await req.json();
          const name = String(body.name || "").trim().slice(0, 60);
          if (!name) return json({ error: "Nome da organização obrigatório." }, 400);
          const slug = sanitizeFolder(name) || `org-${Date.now().toString(36)}`;
          const rows = await sbFetch(env, "dev_organizations", {
            method: "POST",
            headers: { Prefer: "return=representation" },
            body: JSON.stringify({ owner_id: uid, name, slug }),
          });
          return json({ organization: rows[0] });
        }

        const delOrgM = path.match(/^\/dev\/orgs\/(\d+)$/);
        if (req.method === "DELETE" && delOrgM) {
          const orgId = Number(delOrgM[1]);
          const org = (await sbFetch(env, `dev_organizations?id=eq.${orgId}&owner_id=eq.${uid}&limit=1`))[0];
          if (!org) return json({ error: "Organização não encontrada." }, 404);
          const orgProjects = await sbFetch(env, `dev_projects?org_id=eq.${orgId}&owner_id=eq.${uid}`);
          for (const p of orgProjects) {
            if (p.db_group_id && p.db_message_id) {
              const g = (await sbFetch(env, `storage_groups?id=eq.${p.db_group_id}&limit=1`))[0];
              if (g) await tgCall(env, "deleteMessage", { chat_id: g.chat_id, message_id: p.db_message_id }).catch(() => {});
            }
            const sFiles = await sbFetch(env, `dev_storage_files?project_id=eq.${p.id}&limit=200`);
            for (const sf of sFiles) {
              if (sf.group_id && sf.message_id) {
                const g = (await sbFetch(env, `storage_groups?id=eq.${sf.group_id}&limit=1`))[0];
                if (g) await tgCall(env, "deleteMessage", { chat_id: g.chat_id, message_id: sf.message_id }).catch(() => {});
              }
            }
            invalidateProjectCaches(p.project_ref, ctx);
          }
          await sbFetch(env, `dev_organizations?id=eq.${orgId}&owner_id=eq.${uid}`, { method: "DELETE" });
          return json({ ok: true });
        }

        if (req.method === "POST" && path === "/dev/projects") {
          const body = await req.json();
          const orgId = Number(body.org_id || 0);
          const name = String(body.name || "").trim().slice(0, 60);
          const description = String(body.description || "").trim().slice(0, 240) || null;
          const gb = Number(body.dedicated_gb || 0);
          if (!orgId || !name) return json({ error: "Organização e nome são obrigatórios." }, 400);
          if (gb < 10) return json({ error: "O mínimo permitido por projeto é 10 GB." }, 400);

          const dedicatedBytes = Math.round(gb * 1024 * 1024 * 1024);
          const projects = await sbFetch(env, `dev_projects?owner_id=eq.${uid}&select=dedicated_bytes`);
          const usedDev = projects.reduce((acc, p) => acc + Number(p.dedicated_bytes || 0), 0);
          if (usedDev + dedicatedBytes > devQuota) {
            return json({ error: "Capacidade insuficiente: excede seus GB disponíveis." }, 400);
          }

          const ref = randToken("cfp_", 12).toLowerCase();
          const pubKey = randToken("cf_pub_", 28);
          const secKey = randToken("cf_sec_", 32);
          const rows = await sbFetch(env, "dev_projects", {
            method: "POST",
            headers: { Prefer: "return=representation" },
            body: JSON.stringify({
              org_id: orgId,
              owner_id: uid,
              project_ref: ref,
              name,
              description,
              dedicated_bytes: dedicatedBytes,
              publishable_key: pubKey,
              secret_key: secKey,
            }),
          });
          const project = rows[0];
          await saveProjectDb(env, project, { tables: {}, auth_users: [] }).catch(() => {});
          return json({ project });
        }

        const devProjM = path.match(/^\/dev\/projects\/(cfp_[a-z0-9]+)(\/.*)?$/);
        if (devProjM) {
          const ref = devProjM[1];
          const sub = devProjM[2] || "";
          const proj = (await sbFetch(env, `dev_projects?project_ref=eq.${ref}&owner_id=eq.${uid}&limit=1`))[0];
          if (!proj) return json({ error: "Projeto não encontrado." }, 404);

          if (req.method === "GET" && !sub) {
            const [db, storageFiles] = await Promise.all([
              loadProjectDb(env, proj),
              sbFetch(env, `dev_storage_files?project_id=eq.${proj.id}&order=created_at.desc&limit=100`),
            ]);
            const tables = Object.values(db.tables).sort((a, b) => a.name.localeCompare(b.name));
            const authUsers = db.auth_users.map((u) => ({ id: u.id, email: u.email, metadata: u.metadata || {}, status: u.status, created_at: u.created_at }));
            const envVars = (db.env_vars || []).map((v) => ({
              key: v.key,
              is_secret: v.is_secret !== false,
              masked_value: v.is_secret === false ? v.value : maskSecretValue(v.value),
              updated_at: v.updated_at,
            }));
            const rawProv = db.auth_providers || {};
            const authProviders = {};
            for (const pName of ["google", "github", "discord", "telegram"]) {
              const cfg = rawProv[pName] || {};
              authProviders[pName] = {
                enabled: Boolean(cfg.enabled),
                client_id: cfg.client_id || "",
                has_secret: Boolean(cfg.client_secret),
              };
            }
            const recentLogs = await sbFetch(env, `dev_project_logs?project_id=eq.${proj.id}&order=created_at.desc&limit=40`).catch(() => []);
            return json({
              project: proj,
              tables,
              auth_users: authUsers,
              storage_files: storageFiles,
              env_vars: envVars,
              auth_providers: authProviders,
              edge_functions: db.edge_functions || [],
              compute: db.compute || { warm_cache: true, rate_limit_rpm: 120 },
              realtime_events: db.realtime_events || [],
              webhooks: db.webhooks || [],
              cron_jobs: db.cron_jobs || [],
              saved_queries: db.saved_queries || [],
              bucket_policies: db.bucket_policies || {},
              triggers: db.triggers || [],
              logs: recentLogs,
            });
          }

          if (req.method === "PATCH" && !sub) {
            const body = await req.json();
            const patch = {};
            if (typeof body.name === "string" && body.name.trim()) patch.name = body.name.trim().slice(0, 60);
            if ("description" in body) patch.description = String(body.description || "").trim().slice(0, 240) || null;
            if (typeof body.auth_enabled === "boolean") patch.auth_enabled = body.auth_enabled;
            if (typeof body.auth_allow_signup === "boolean") patch.auth_allow_signup = body.auth_allow_signup;
            if (body.rotate_pub) patch.publishable_key = randToken("cf_pub_", 28);
            if (body.rotate_sec) patch.secret_key = randToken("cf_sec_", 32);
            if ("dedicated_gb" in body) {
              const newBytes = Math.round(Number(body.dedicated_gb) * 1024 * 1024 * 1024);
              if (newBytes < MIN_PROJECT_BYTES) return json({ error: "Mínimo de 10 GB." }, 400);
              if (newBytes < Number(proj.used_bytes)) return json({ error: "Não pode reduzir abaixo do já usado." }, 400);
              const others = await sbFetch(env, `dev_projects?owner_id=eq.${uid}&id=neq.${proj.id}&select=dedicated_bytes`);
              const otherSum = others.reduce((acc, p) => acc + Number(p.dedicated_bytes || 0), 0);
              if (otherSum + newBytes > devQuota) return json({ error: "Excede seu saldo disponível." }, 400);
              patch.dedicated_bytes = newBytes;
            }
            const updated = await sbFetch(env, `dev_projects?id=eq.${proj.id}`, {
              method: "PATCH",
              headers: { Prefer: "return=representation" },
              body: JSON.stringify(patch),
            });
            return json({ project: updated[0] });
          }

          if (req.method === "DELETE" && !sub) {
            if (proj.db_group_id && proj.db_message_id) {
              const g = (await sbFetch(env, `storage_groups?id=eq.${proj.db_group_id}&limit=1`))[0];
              if (g) await tgCall(env, "deleteMessage", { chat_id: g.chat_id, message_id: proj.db_message_id }).catch(() => {});
            }
            const sFiles = await sbFetch(env, `dev_storage_files?project_id=eq.${proj.id}&limit=200`);
            for (const sf of sFiles) {
              if (sf.group_id && sf.message_id) {
                const g = (await sbFetch(env, `storage_groups?id=eq.${sf.group_id}&limit=1`))[0];
                if (g) await tgCall(env, "deleteMessage", { chat_id: g.chat_id, message_id: sf.message_id }).catch(() => {});
              }
            }
            invalidateProjectCaches(proj.project_ref, ctx);
            await sbFetch(env, `dev_projects?id=eq.${proj.id}`, { method: "DELETE" });
            return json({ ok: true });
          }

          if (req.method === "POST" && sub === "/sql") {
            const body = await req.json();
            const result = await runProjectSql(env, proj, body.sql);
            return json(result);
          }

          if (req.method === "POST" && sub === "/tables") {
            const body = await req.json();
            const tName = sanitizeIdent(body.name);
            if (!tName) return json({ error: "Nome de tabela inválido." }, 400);
            const cols = Array.isArray(body.columns)
              ? body.columns
                  .map((c) => ({ name: sanitizeIdent(c.name), type: String(c.type || "text").toLowerCase(), nullable: Boolean(c.nullable ?? true) }))
                  .filter((c) => c.name)
              : [];
            const db = await loadProjectDb(env, proj, ctx);
            if (db.tables[tName]) return json({ error: `Tabela '${tName}' já existe.` }, 409);
            const table = { name: tName, columns: cols, nextId: 1, rows: [], created_at: new Date().toISOString() };
            db.tables[tName] = table;
            await saveProjectDb(env, proj, db);
            return json({ table });
          }

          const tblRowsM = sub.match(/^\/tables\/([a-z0-9_]+)(\/rows(?:\/(\d+))?)?$/);
          if (tblRowsM) {
            const tName = sanitizeIdent(tblRowsM[1]);
            const db = await loadProjectDb(env, proj, ctx);
            const tbl = db.tables[tName];
            if (!tbl) return json({ error: "Tabela não encontrada." }, 404);

            if (req.method === "DELETE" && !tblRowsM[2]) {
              delete db.tables[tName];
              await saveProjectDb(env, proj, db);
              return json({ ok: true });
            }
            if (req.method === "GET" && tblRowsM[2] === "/rows") {
              return json({ table: tbl, rows: tbl.rows.slice(0, 100) });
            }
            if (req.method === "POST" && tblRowsM[2] === "/rows") {
              const body = await req.json();
              const nowIso = new Date().toISOString();
              const row = { id: tbl.nextId++, data: body.data || {}, created_at: nowIso, updated_at: nowIso };
              tbl.rows.unshift(row);
              await saveProjectDb(env, proj, db);
              return json({ row });
            }
            if (req.method === "DELETE" && tblRowsM[3]) {
              const targetId = Number(tblRowsM[3]);
              tbl.rows = tbl.rows.filter((r) => r.id !== targetId);
              await saveProjectDb(env, proj, db);
              return json({ ok: true });
            }
          }

          if (req.method === "POST" && sub === "/env") {
            const body = await req.json();
            const key = String(body.key || "").trim().toUpperCase().replace(/[^A-Z0-9_]/g, "_");
            const value = String(body.value ?? "");
            const isSecret = body.is_secret !== false;
            if (!/^[A-Z0-9_]{2,64}$/.test(key) || !value) {
              return json({ error: "Informe nome válido (EX: STRIPE_KEY) e valor." }, 400);
            }
            const db = await loadProjectDb(env, proj, ctx);
            db.env_vars = Array.isArray(db.env_vars) ? db.env_vars : [];
            const idx = db.env_vars.findIndex((x) => x.key === key);
            const entry = { key, value, is_secret: isSecret, updated_at: new Date().toISOString() };
            if (idx >= 0) db.env_vars[idx] = entry;
            else db.env_vars.unshift(entry);
            await saveProjectDb(env, proj, db);
            return json({ ok: true, key });
          }

          const devEnvDelM = sub.match(/^\/env\/([A-Z0-9_]+)$/);
          if (req.method === "DELETE" && devEnvDelM) {
            const db = await loadProjectDb(env, proj, ctx);
            db.env_vars = (db.env_vars || []).filter((x) => x.key !== devEnvDelM[1]);
            await saveProjectDb(env, proj, db);
            return json({ ok: true });
          }

          const tblPolicyM = sub.match(/^\/tables\/([a-z0-9_]+)\/policy$/);
          if (req.method === "POST" && tblPolicyM) {
            const tName = sanitizeIdent(tblPolicyM[1]);
            const body = await req.json();
            const db = await loadProjectDb(env, proj, ctx);
            const tbl = db.tables[tName];
            if (!tbl) return json({ error: "Tabela não encontrada." }, 404);
            if (["public", "auth", "owner", "secret"].includes(body.access_policy)) tbl.access_policy = body.access_policy;
            if (typeof body.realtime === "boolean") tbl.realtime = body.realtime;
            await saveProjectDb(env, proj, db);
            return json({ ok: true, table: tbl });
          }

          if (req.method === "POST" && sub === "/functions") {
            const body = await req.json();
            const slug = String(body.slug || body.name || "").trim().toLowerCase().replace(/[^a-z0-9_-]/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
            if (!slug) return json({ error: "Informe um slug válido (ex: enviar-pedido)." }, 400);
            const db = await loadProjectDb(env, proj, ctx);
            db.edge_functions = Array.isArray(db.edge_functions) ? db.edge_functions : [];
            const idx = db.edge_functions.findIndex((f) => f.slug === slug);
            const entry = {
              slug,
              name: String(body.name || slug).trim().slice(0, 60),
              target_url: String(body.target_url || "").trim(),
              forward_method: String(body.forward_method || "POST").toUpperCase(),
              auth_header_name: String(body.auth_header_name || "").trim(),
              auth_header_value: String(body.auth_header_value || "").trim(),
              save_table: sanitizeIdent(body.save_table || ""),
              require_auth: Boolean(body.require_auth),
              enabled: body.enabled !== false,
              invocations: idx >= 0 ? Number(db.edge_functions[idx].invocations || 0) : 0,
              updated_at: new Date().toISOString(),
            };
            if (idx >= 0) db.edge_functions[idx] = entry;
            else db.edge_functions.unshift(entry);
            await saveProjectDb(env, proj, db);
            return json({ ok: true, function: entry });
          }

          const devFnM = sub.match(/^\/functions\/([a-z0-9_-]+)(?:\/(invoke))?$/);
          if (devFnM) {
            const slug = devFnM[1];
            const act = devFnM[2] || "";
            const db = await loadProjectDb(env, proj, ctx);
            if (req.method === "DELETE" && !act) {
              db.edge_functions = (db.edge_functions || []).filter((f) => f.slug !== slug);
              await saveProjectDb(env, proj, db);
              return json({ ok: true });
            }
            if (req.method === "POST" && act === "invoke") {
              const fnObj = (db.edge_functions || []).find((f) => f.slug === slug);
              if (!fnObj) return json({ error: "Função não encontrada." }, 404);
              const body = await req.json().catch(() => ({}));
              const out = await executeProjectEdgeFunction(env, proj, db, fnObj, body.payload ?? {}, true);
              return json(out);
            }
          }

          if (req.method === "POST" && sub === "/compute") {
            const body = await req.json();
            const db = await loadProjectDb(env, proj, ctx);
            db.compute = {
              warm_cache: body.warm_cache !== false,
              rate_limit_rpm: Math.max(10, Math.min(5000, Number(body.rate_limit_rpm || 120))),
            };
            await saveProjectDb(env, proj, db);
            if (!db.compute.warm_cache) invalidateProjectCaches(proj.project_ref, ctx);
            return json({ ok: true, compute: db.compute });
          }

          if (req.method === "POST" && sub === "/compute/purge") {
            invalidateProjectCaches(proj.project_ref, ctx);
            return json({ ok: true });
          }

          const tblFkM = sub.match(/^\/tables\/([a-zA-Z0-9_]+)\/fk$/);
          if (req.method === "POST" && tblFkM) {
            const tName = sanitizeIdent(tblFkM[1]);
            const body = await req.json();
            const db = await loadProjectDb(env, proj, ctx);
            const tbl = db.tables[tName];
            if (!tbl) return json({ error: "Tabela não encontrada." }, 404);
            tbl.foreign_keys = Array.isArray(tbl.foreign_keys) ? tbl.foreign_keys : [];
            if (body.action === "delete") {
              tbl.foreign_keys = tbl.foreign_keys.filter((f) => f.col !== body.col);
            } else {
              const col = sanitizeIdent(body.col || "");
              const ref_table = sanitizeIdent(body.ref_table || "");
              const ref_col = sanitizeIdent(body.ref_col || "id") || "id";
              if (!col || !ref_table || !db.tables[ref_table]) {
                return json({ error: "Informe coluna e tabela de destino válidas." }, 400);
              }
              tbl.foreign_keys = tbl.foreign_keys.filter((f) => f.col !== col);
              tbl.foreign_keys.push({ col, ref_table, ref_col });
            }
            await saveProjectDb(env, proj, db);
            return json({ ok: true, foreign_keys: tbl.foreign_keys });
          }

          if (req.method === "POST" && sub === "/crons") {
            const body = await req.json();
            const name = String(body.name || "").trim().slice(0, 60);
            const fnSlug = String(body.function_slug || "").trim();
            const schedule = String(body.schedule || "*/15 * * * *").trim().slice(0, 40);
            if (!name || !fnSlug) return json({ error: "Informe nome e Edge Function." }, 400);
            const db = await loadProjectDb(env, proj, ctx);
            db.cron_jobs = Array.isArray(db.cron_jobs) ? db.cron_jobs : [];
            db.cron_jobs.unshift({
              id: crypto.randomUUID(),
              name,
              schedule,
              function_slug: fnSlug,
              runs_count: 0,
              last_run_at: null,
              enabled: true,
            });
            await saveProjectDb(env, proj, db);
            return json({ ok: true, cron_jobs: db.cron_jobs });
          }

          const cronActM = sub.match(/^\/crons\/([^/]+)(?:\/(run))?$/);
          if (cronActM) {
            const cid = cronActM[1];
            const act = cronActM[2] || "";
            const db = await loadProjectDb(env, proj, ctx);
            db.cron_jobs = Array.isArray(db.cron_jobs) ? db.cron_jobs : [];
            if (req.method === "DELETE" && !act) {
              db.cron_jobs = db.cron_jobs.filter((c) => c.id !== cid);
              await saveProjectDb(env, proj, db);
              return json({ ok: true });
            }
            if (req.method === "POST" && act === "run") {
              const job = db.cron_jobs.find((c) => c.id === cid);
              if (!job) return json({ error: "Cron job não encontrado." }, 404);
              const fnObj = (db.edge_functions || []).find((f) => f.slug === job.function_slug);
              if (!fnObj) return json({ error: "Edge Function vinculada não encontrada." }, 404);
              const out = await executeProjectEdgeFunction(env, proj, db, fnObj, { cron_id: job.id, cron_name: job.name }, true);
              job.runs_count = Number(job.runs_count || 0) + 1;
              job.last_run_at = new Date().toISOString();
              await saveProjectDb(env, proj, db);
              return json({ ok: true, result: out, job });
            }
          }

          if (req.method === "POST" && sub === "/queries") {
            const body = await req.json();
            const name = String(body.name || "").trim().slice(0, 60);
            const sql = String(body.sql || "").trim().slice(0, 2000);
            if (!name || !sql) return json({ error: "Informe nome e SQL." }, 400);
            const db = await loadProjectDb(env, proj, ctx);
            db.saved_queries = Array.isArray(db.saved_queries) ? db.saved_queries : [];
            db.saved_queries.unshift({ id: crypto.randomUUID(), name, sql });
            if (db.saved_queries.length > 25) db.saved_queries.length = 25;
            await saveProjectDb(env, proj, db);
            return json({ ok: true, saved_queries: db.saved_queries });
          }

          const qDelM = sub.match(/^\/queries\/([^/]+)$/);
          if (req.method === "DELETE" && qDelM) {
            const db = await loadProjectDb(env, proj, ctx);
            db.saved_queries = (db.saved_queries || []).filter((q) => q.id !== qDelM[1]);
            await saveProjectDb(env, proj, db);
            return json({ ok: true });
          }

          const csvImpM = sub.match(/^\/tables\/([a-zA-Z0-9_]+)\/import-csv$/);
          if (req.method === "POST" && csvImpM) {
            const tName = sanitizeIdent(csvImpM[1]);
            const body = await req.json();
            const rowsIn = Array.isArray(body.rows) ? body.rows.slice(0, 500) : [];
            if (!tName || !rowsIn.length) return json({ error: "Tabela ou linhas CSV inválidas." }, 400);
            const db = await loadProjectDb(env, proj, ctx);
            if (!db.tables[tName]) {
              const cols = Object.keys(rowsIn[0]).map((c) => ({ name: sanitizeIdent(c) || "col", type: "text", nullable: true }));
              db.tables[tName] = { name: tName, columns: cols, nextId: 1, rows: [], created_at: new Date().toISOString() };
            }
            const tbl = db.tables[tName];
            const nowIso = new Date().toISOString();
            for (const r of rowsIn) {
              tbl.rows.unshift({ id: tbl.nextId++, data: r, created_at: nowIso, updated_at: nowIso });
            }
            await saveProjectDb(env, proj, db);
            return json({ ok: true, imported: rowsIn.length });
          }

          if (req.method === "POST" && sub === "/storage/policy") {
            const body = await req.json();
            const bucket = sanitizeFolder(String(body.bucket || "public")) || "public";
            const policy = ["public", "auth", "secret"].includes(body.policy) ? body.policy : "public";
            const db = await loadProjectDb(env, proj, ctx);
            db.bucket_policies = db.bucket_policies || {};
            db.bucket_policies[bucket] = policy;
            await saveProjectDb(env, proj, db);
            return json({ ok: true, bucket_policies: db.bucket_policies });
          }

          if (req.method === "POST" && sub === "/storage/sign") {
            const body = await req.json();
            const code = String(body.code || "").trim();
            const ttl = Math.max(60, Math.min(7 * 86400, Number(body.expires_in || 3600)));
            const exp = Math.floor(Date.now() / 1000) + ttl;
            const secret = env.BOT_TOKEN || env.SUPABASE_SERVICE_ROLE_KEY || "cefar-sign";
            const sig = toHex(await hmacSha256Bytes(new TextEncoder().encode(secret), `${proj.project_ref}:${code}:${exp}`));
            const baseUrl = new URL(req.url).origin;
            return json({ signed_url: `${baseUrl}/v1/proj/${proj.project_ref}/storage/signed/${code}?exp=${exp}&sig=${sig}`, expires_at: exp });
          }

          if (req.method === "POST" && sub === "/triggers") {
            const body = await req.json();
            const table = sanitizeIdent(body.table || "");
            const event = ["INSERT", "UPDATE", "DELETE", "*"].includes(body.event) ? body.event : "INSERT";
            const function_slug = String(body.function_slug || "").trim();
            if (!table || !function_slug) return json({ error: "Informe tabela e Edge Function." }, 400);
            const db = await loadProjectDb(env, proj, ctx);
            db.triggers = Array.isArray(db.triggers) ? db.triggers : [];
            db.triggers.unshift({ id: crypto.randomUUID(), table, event, function_slug, enabled: true });
            await saveProjectDb(env, proj, db);
            return json({ ok: true, triggers: db.triggers });
          }

          const trigDelM = sub.match(/^\/triggers\/([^/]+)$/);
          if (req.method === "DELETE" && trigDelM) {
            const db = await loadProjectDb(env, proj, ctx);
            db.triggers = (db.triggers || []).filter((t) => t.id !== trigDelM[1]);
            await saveProjectDb(env, proj, db);
            return json({ ok: true });
          }

          const authUsrPatchM = sub.match(/^\/auth\/users\/([^/]+)$/);
          if (req.method === "PATCH" && authUsrPatchM) {
            const body = await req.json();
            const db = await loadProjectDb(env, proj, ctx);
            const u = db.auth_users.find((x) => x.id === authUsrPatchM[1]);
            if (!u) return json({ error: "Usuário não encontrado." }, 404);
            if (body.status === "active" || body.status === "blocked") u.status = body.status;
            if (body.metadata && typeof body.metadata === "object") u.metadata = body.metadata;
            await saveProjectDb(env, proj, db);
            return json({ ok: true, user: { id: u.id, email: u.email, metadata: u.metadata, status: u.status } });
          }

          if (req.method === "POST" && sub === "/webhooks") {
            const body = await req.json();
            const urlStr = String(body.url || "").trim();
            if (!urlStr.startsWith("http")) return json({ error: "Informe uma URL http/https válida." }, 400);
            const db = await loadProjectDb(env, proj, ctx);
            db.webhooks = Array.isArray(db.webhooks) ? db.webhooks : [];
            const hook = {
              id: crypto.randomUUID(),
              name: String(body.name || "Webhook").trim().slice(0, 60),
              url: urlStr,
              events: Array.isArray(body.events) && body.events.length ? body.events : ["INSERT", "UPDATE", "DELETE"],
              secret: String(body.secret || "").trim(),
              enabled: true,
              created_at: new Date().toISOString(),
            };
            db.webhooks.unshift(hook);
            await saveProjectDb(env, proj, db);
            return json({ ok: true, webhook: hook });
          }

          const devWhM = sub.match(/^\/webhooks\/([0-9a-f-]+)$/);
          if (req.method === "DELETE" && devWhM) {
            const db = await loadProjectDb(env, proj, ctx);
            db.webhooks = (db.webhooks || []).filter((w) => w.id !== devWhM[1]);
            await saveProjectDb(env, proj, db);
            return json({ ok: true });
          }

          if (req.method === "DELETE" && sub === "/logs") {
            await sbFetch(env, `dev_project_logs?project_id=eq.${proj.id}`, { method: "DELETE" }).catch(() => {});
            return json({ ok: true });
          }

          if (req.method === "POST" && sub === "/providers") {
            const body = await req.json();
            const provider = String(body.provider || "").toLowerCase();
            if (!["google", "github", "discord", "telegram"].includes(provider)) {
              return json({ error: "Provedor não suportado." }, 400);
            }
            const db = await loadProjectDb(env, proj, ctx);
            db.auth_providers = db.auth_providers || {};
            const prev = db.auth_providers[provider] || {};
            db.auth_providers[provider] = {
              enabled: Boolean(body.enabled),
              client_id: String(body.client_id ?? prev.client_id ?? "").trim(),
              client_secret: body.client_secret ? String(body.client_secret).trim() : (prev.client_secret || ""),
              updated_at: new Date().toISOString(),
            };
            await saveProjectDb(env, proj, db);
            return json({ ok: true });
          }

          if (req.method === "POST" && sub === "/auth/users") {
            const body = await req.json();
            const email = String(body.email || "").trim().toLowerCase();
            const password = String(body.password || "");
            if (!email.includes("@") || password.length < 6) return json({ error: "E-mail válido e senha 6+ chars." }, 400);
            const db = await loadProjectDb(env, proj, ctx);
            if (db.auth_users.some((x) => x.email === email)) return json({ error: "E-mail já cadastrado." }, 409);
            const pHash = await hashUserPassword(password);
            const u = { id: crypto.randomUUID(), email, password_hash: pHash, metadata: {}, status: "active", created_at: new Date().toISOString() };
            db.auth_users.unshift(u);
            await saveProjectDb(env, proj, db);
            return json({ user: { id: u.id, email: u.email, status: u.status, created_at: u.created_at } });
          }

          const authUsrM = sub.match(/^\/auth\/users\/([0-9a-f-]+)$/);
          if (authUsrM) {
            const targetUid = authUsrM[1];
            const db = await loadProjectDb(env, proj, ctx);
            if (req.method === "PATCH") {
              const body = await req.json();
              const u = db.auth_users.find((x) => x.id === targetUid);
              if (u) {
                u.status = body.status === "blocked" ? "blocked" : "active";
                await saveProjectDb(env, proj, db);
              }
              return json({ ok: true });
            }
            if (req.method === "DELETE") {
              db.auth_users = db.auth_users.filter((x) => x.id !== targetUid);
              await saveProjectDb(env, proj, db);
              return json({ ok: true });
            }
          }

          if (req.method === "POST" && sub === "/storage/upload") {
            const form = await req.formData();
            const file = form.get("file");
            const bucket = sanitizeFolder(String(form.get("bucket") || "public")) || "public";
            const isPublic = String(form.get("is_public") ?? "true") !== "false";
            if (!(file instanceof File)) return json({ error: "Arquivo ausente." }, 400);
            if (file.size > 48 * 1024 * 1024) return json({ error: "Limite direto: 48 MB." }, 413);
            if (Number(proj.used_bytes) + file.size > Number(proj.dedicated_bytes)) {
              return json({ error: "Cota dedicada do projeto esgotada." }, 400);
            }
            const up = await uploadToTelegramPool(env, file);
            const code = generateFileCode();
            const rows = await sbFetch(env, "dev_storage_files", {
              method: "POST",
              headers: { Prefer: "return=representation" },
              body: JSON.stringify({
                project_id: proj.id,
                bucket,
                is_public: isPublic,
                code,
                name: file.name.slice(0, 180),
                mime_type: up.mime || null,
                size_bytes: file.size,
                group_id: up.grp.id,
                message_id: up.messageId,
                tg_file_id: up.tgFileId,
              }),
            });
            await sbFetch(env, `dev_projects?id=eq.${proj.id}`, {
              method: "PATCH",
              body: JSON.stringify({ used_bytes: Number(proj.used_bytes) + file.size }),
            });
            return json({ file: rows[0] });
          }

          if (req.method === "POST" && sub === "/storage/multipart/init") {
            const body = await req.json();
            const sizeBytes = Number(body.size_bytes || 0);
            if (sizeBytes <= 0) return json({ error: "Tamanho inválido." }, 400);
            if (Number(proj.used_bytes) + sizeBytes > Number(proj.dedicated_bytes)) {
              return json({ error: "Cota dedicada do projeto esgotada." }, 400);
            }
            return json({ upload_id: crypto.randomUUID(), chunk_size: MULTIPART_CHUNK_BYTES });
          }

          if (req.method === "POST" && sub === "/storage/multipart/part") {
            const form = await req.formData();
            const file = form.get("file");
            const idx = Number(form.get("index") || 0);
            if (!(file instanceof File)) return json({ error: "Bloco ausente." }, 400);
            const up = await uploadToTelegramPool(env, file, true);
            return json({ idx, size: file.size, group_id: up.grp.id, message_id: up.messageId, tg_file_id: up.tgFileId });
          }

          if (req.method === "POST" && sub === "/storage/multipart/complete") {
            const body = await req.json();
            const chunks = Array.isArray(body.chunks) ? body.chunks : [];
            const sizeBytes = Number(body.size_bytes || 0);
            if (!chunks.length || sizeBytes <= 0) return json({ error: "Blocos inválidos." }, 400);
            if (Number(proj.used_bytes) + sizeBytes > Number(proj.dedicated_bytes)) {
              return json({ error: "Cota dedicada do projeto esgotado." }, 400);
            }
            const bucket = sanitizeFolder(String(body.bucket || "public")) || "public";
            const isPublic = body.is_public !== false;
            const code = generateFileCode();
            const rows = await sbFetch(env, "dev_storage_files", {
              method: "POST",
              headers: { Prefer: "return=representation" },
              body: JSON.stringify({
                project_id: proj.id,
                bucket,
                is_public: isPublic,
                code,
                name: String(body.name || "arquivo").slice(0, 180),
                mime_type: body.mime_type || "application/octet-stream",
                size_bytes: sizeBytes,
                group_id: chunks[0].group_id,
                message_id: chunks[0].message_id,
                tg_file_id: chunks[0].tg_file_id,
                chunks,
              }),
            });
            await sbFetch(env, `dev_projects?id=eq.${proj.id}`, {
              method: "PATCH",
              body: JSON.stringify({ used_bytes: Number(proj.used_bytes) + sizeBytes }),
            });
            return json({ file: rows[0] });
          }

          const storDelM = sub.match(/^\/storage\/files\/(\d+)$/);
          if (req.method === "DELETE" && storDelM) {
            const sf = (await sbFetch(env, `dev_storage_files?id=eq.${Number(storDelM[1])}&project_id=eq.${proj.id}&limit=1`))[0];
            if (!sf) return json({ error: "Arquivo não encontrado." }, 404);
            const itemsToDel = Array.isArray(sf.chunks) && sf.chunks.length ? sf.chunks : [{ group_id: sf.group_id, message_id: sf.message_id }];
            for (const it of itemsToDel) {
              if (it.group_id && it.message_id) {
                const g = (await sbFetch(env, `storage_groups?id=eq.${it.group_id}&limit=1`))[0];
                if (g) await tgCall(env, "deleteMessage", { chat_id: g.chat_id, message_id: it.message_id }).catch(() => {});
              }
            }
            await sbFetch(env, `dev_storage_files?id=eq.${sf.id}`, { method: "DELETE" });
            if (sf.code) {
              edgeCacheDel(`pub-meta/${proj.project_ref}/${sf.code}`, ctx);
              edgeCacheDel(`pub-media/${proj.project_ref}/${sf.code}`, ctx);
              edgeCacheDel(`pub-media/${proj.project_ref}/${sf.code}?thumb=1`, ctx);
              edgeCacheDel(`pub-media/${proj.project_ref}/${sf.code}?dl=1`, ctx);
            }
            await sbFetch(env, `dev_projects?id=eq.${proj.id}`, {
              method: "PATCH",
              body: JSON.stringify({ used_bytes: Math.max(0, Number(proj.used_bytes) - Number(sf.size_bytes)) }),
            });
            return json({ ok: true });
          }
        }
      }

      // =================================================================
      // ADMIN ENDPOINTS
      // =================================================================
      if (path.startsWith("/admin")) {
        if (!isAdmin) return json({ error: "Acesso restrito." }, 403);

        async function runOperatorGroupTest(botToken) {
          const groups = await sbFetch(env, "storage_groups?status=neq.removed&order=number.asc&limit=100");
          const verified = [];
          const failed = [];
          for (const g of groups) {
            try {
              const sent = await tgCallWithToken(botToken, "sendMessage", {
                chat_id: g.chat_id,
                text: "CefarCloud · Verificação automática de Bot Operador",
              });
              await tgCallWithToken(botToken, "deleteMessage", {
                chat_id: g.chat_id,
                message_id: sent.message_id,
              }).catch(() => {});
              verified.push(g.id);
            } catch (e) {
              failed.push({ id: g.id, title: g.title || g.chat_id, error: e.message });
            }
          }
          return { total: groups.length, verified, failed };
        }

        if (req.method === "GET" && path === "/admin/operators") {
          const ops = await sbFetch(env, "bot_operators?order=created_at.desc&limit=50");
          return json({
            operators: ops.map((o) => ({ ...o, masked_token: maskBotToken(o.bot_token), bot_token: undefined })),
          });
        }

        if (req.method === "POST" && path === "/admin/operators/create") {
          const body = await req.json();
          const token = String(body.token || "").trim();
          if (!token.includes(":")) return json({ error: "Token de bot inválido." }, 400);
          const me = await tgCallWithToken(token, "getMe", {});
          const testRes = await runOperatorGroupTest(token);
          const okCount = testRes.verified.length;
          const isAvail = okCount > 0;
          const msg = isAvail
            ? `Disponível em ${okCount}/${testRes.total} grupo(s)`
            : `Bot não está autorizado nos grupos (0/${testRes.total})`;

          const rows = await sbFetch(env, "bot_operators?on_conflict=bot_id", {
            method: "POST",
            headers: { Prefer: "resolution=merge-duplicates,return=representation" },
            body: JSON.stringify({
              bot_id: me.id,
              username: me.username || null,
              first_name: me.first_name || "Bot Operador",
              bot_token: token,
              status: isAvail ? "active" : "error",
              cooldown_until: null,
              verified_groups: testRes.verified,
              last_test_at: new Date().toISOString(),
              last_test_ok: isAvail,
              last_test_msg: msg,
            }),
          });
          const op = rows[0];
          await audit(env, uid, "operator_create", `@${me.username || me.id}`, { okCount, total: testRes.total });
          return json({
            operator: { ...op, masked_token: maskBotToken(op.bot_token), bot_token: undefined },
            report: testRes,
            message: msg,
          });
        }

        const admOpM = path.match(/^\/admin\/operators\/(\d+)(?:\/(test|toggle))?$/);
        if (admOpM) {
          const opId = Number(admOpM[1]);
          const act = admOpM[2] || "";
          const op = (await sbFetch(env, `bot_operators?id=eq.${opId}&limit=1`))[0];
          if (!op) return json({ error: "Operador não encontrado." }, 404);
          if (req.method === "DELETE" && !act) {
            await sbFetch(env, `bot_operators?id=eq.${opId}`, { method: "DELETE" });
            return json({ ok: true });
          }
          if (req.method === "POST" && act === "toggle") {
            const nextStatus = op.status === "active" ? "disabled" : "active";
            await sbFetch(env, `bot_operators?id=eq.${opId}`, {
              method: "PATCH",
              body: JSON.stringify({ status: nextStatus, cooldown_until: null }),
            });
            return json({ ok: true, status: nextStatus });
          }
          if (req.method === "POST" && act === "test") {
            const testRes = await runOperatorGroupTest(op.bot_token);
            const okCount = testRes.verified.length;
            const isAvail = okCount > 0;
            const msg = isAvail
              ? `Disponível em ${okCount}/${testRes.total} grupo(s)`
              : `Sem acesso aos grupos (0/${testRes.total})`;
            await sbFetch(env, `bot_operators?id=eq.${opId}`, {
              method: "PATCH",
              body: JSON.stringify({
                status: isAvail ? "active" : "error",
                cooldown_until: null,
                verified_groups: testRes.verified,
                last_test_at: new Date().toISOString(),
                last_test_ok: isAvail,
                last_test_msg: msg,
              }),
            });
            return json({ ok: true, message: msg, report: testRes });
          }
        }

        if (req.method === "GET" && path === "/admin/overview") {
          const [totals, daily, groups, reports, promos, settings, pendingUsers, recentUsers] = await Promise.all([
            sbRpc(env, "platform_totals"),
            sbRpc(env, "daily_summary"),
            sbFetch(env, "storage_groups?status=neq.removed&order=number.asc&limit=100"),
            sbFetch(env, "reports?status=eq.open&order=created_at.desc&limit=50"),
            sbFetch(env, "promotions?order=created_at.desc&limit=20"),
            sbFetch(env, "settings?key=neq.tg_session&order=key.asc&limit=100"),
            sbFetch(env, "users?status=eq.pending&order=created_at.desc&limit=30"),
            sbFetch(env, "users?order=created_at.desc&limit=200"),
          ]);
          return json({
            totals: totals[0] ?? {},
            daily: daily[0] ?? {},
            groups,
            reports,
            promotions: promos,
            settings,
            pending_users: pendingUsers,
            recent_users: recentUsers || [],
          });
        }

        const admGrp = path.match(/^\/admin\/groups\/(\d+)\/action$/);
        if (req.method === "POST" && admGrp) {
          const gid = Number(admGrp[1]);
          const body = await req.json();
          const grp = (await sbFetch(env, `storage_groups?id=eq.${gid}&limit=1`))[0];
          if (!grp) return json({ error: "Grupo não encontrado." }, 404);
          if (body.action === "toggle") {
            const st = grp.status === "active" ? "paused" : "active";
            await sbFetch(env, `storage_groups?id=eq.${gid}`, { method: "PATCH", body: JSON.stringify({ status: st, fail_count: 0 }) });
            await audit(env, uid, "group_status", String(gid), { status: st });
          } else if (body.action === "swap") {
            const kd = grp.kind === "storage" ? "backup" : "storage";
            await sbFetch(env, `storage_groups?id=eq.${gid}`, { method: "PATCH", body: JSON.stringify({ kind: kd }) });
            await audit(env, uid, "group_swap", String(gid), { kind: kd });
          } else if (body.action === "health") {
            await tgCall(env, "getChat", { chat_id: grp.chat_id });
            await sbFetch(env, `storage_groups?id=eq.${gid}`, {
              method: "PATCH",
              body: JSON.stringify({ status: "active", fail_count: 0, last_check_at: new Date().toISOString() }),
            });
          }
          return json({ ok: true });
        }

        if (req.method === "GET" && path === "/admin/users/search") {
          const q = (url.searchParams.get("q") || "").trim().replace(/^@/, "");
          if (!q) return json({ users: [] });
          const encQ = encodeURIComponent(q);
          const query = /^\d+$/.test(q) ? `users?id=eq.${q}&limit=10` : `users?or=(username.ilike.*${encQ}*,first_name.ilike.*${encQ}*)&limit=25`;
          const rows = await sbFetch(env, query);
          return json({ users: rows });
        }

        const admUsr = path.match(/^\/admin\/users\/(\d+)\/action$/);
        if (req.method === "POST" && admUsr) {
          const targetId = Number(admUsr[1]);
          const body = await req.json();
          if (body.action === "grant_gb") {
            const bytes = Math.round(Number(body.gb) * 1024 * 1024 * 1024);
            if (bytes <= 0) return json({ error: "Valor inválido." }, 400);
            const days = Number(body.days || 0);
            const exp = days > 0 ? new Date(Date.now() + days * 86400 * 1000).toISOString() : null;
            await sbFetch(env, "quota_grants", {
              method: "POST",
              body: JSON.stringify({ user_id: targetId, bytes, source: "admin", note: body.note || "Bônus admin", granted_by: uid, expires_at: exp }),
            });
            await sbRpc(env, "recalc_quota", { p_user: targetId });
            await audit(env, uid, "grant_gb", String(targetId), { bytes, days });
          } else if (body.action === "verify") {
            const st = body.status === "active" ? "active" : "quarantine";
            await sbFetch(env, `users?id=eq.${targetId}`, {
              method: "PATCH",
              body: JSON.stringify({ status: st, verified_at: new Date().toISOString(), vouches_left: st === "active" ? 3 : 0 }),
            });
            await sbRpc(env, "recalc_quota", { p_user: targetId });
            await audit(env, uid, "manual_verify", String(targetId), { status: st });
          } else if (body.action === "release") {
            await sbFetch(env, `users?id=eq.${targetId}`, { method: "PATCH", body: JSON.stringify({ status: "active", vouches_left: 3 }) });
            await audit(env, uid, "release_quarantine", String(targetId));
          } else if (body.action === "ban") {
            await sbFetch(env, `users?id=eq.${targetId}`, {
              method: "PATCH",
              body: JSON.stringify({ status: "banned", ban_reason: body.reason || "Violação", banned_at: new Date().toISOString() }),
            });
            await sbFetch(env, `share_links?owner_id=eq.${targetId}`, { method: "PATCH", body: JSON.stringify({ blocked: true, reason: "Conta banida" }) });
            await audit(env, uid, "ban_user", String(targetId), { reason: body.reason });
          } else if (body.action === "unban") {
            await sbFetch(env, `users?id=eq.${targetId}`, { method: "PATCH", body: JSON.stringify({ status: "active", ban_reason: null, banned_at: null }) });
            await audit(env, uid, "unban_user", String(targetId));
          }
          return json({ ok: true });
        }

        const admRep = path.match(/^\/admin\/reports\/(\d+)\/action$/);
        if (req.method === "POST" && admRep) {
          const rid = Number(admRep[1]);
          const body = await req.json();
          const rep = (await sbFetch(env, `reports?id=eq.${rid}&limit=1`))[0];
          if (!rep) return json({ error: "Caso não encontrado." }, 404);
          if (body.action === "remove" && rep.file_id) {
            const f = (await sbFetch(env, `files?id=eq.${rep.file_id}&limit=1`))[0];
            if (f) await deleteFileEverywhere(env, f, uid, true, rep.reason);
            await sbFetch(env, `reports?id=eq.${rid}`, {
              method: "PATCH",
              body: JSON.stringify({ status: "removed", resolved_by: uid, resolved_at: new Date().toISOString() }),
            });
          } else if (body.action === "ban" && rep.target_user_id) {
            await sbFetch(env, `users?id=eq.${rep.target_user_id}`, {
              method: "PATCH",
              body: JSON.stringify({ status: "banned", ban_reason: `Caso #D-${rid}`, banned_at: new Date().toISOString() }),
            });
            await sbFetch(env, `reports?id=eq.${rid}`, {
              method: "PATCH",
              body: JSON.stringify({ status: "banned", resolved_by: uid, resolved_at: new Date().toISOString() }),
            });
          } else if (body.action === "ignore") {
            if (rep.share_token) {
              await sbFetch(env, `share_links?token=eq.${rep.share_token}`, { method: "PATCH", body: JSON.stringify({ blocked: false, reason: null }) });
            }
            await sbFetch(env, `reports?id=eq.${rid}`, {
              method: "PATCH",
              body: JSON.stringify({ status: "ignored", resolved_by: uid, resolved_at: new Date().toISOString() }),
            });
          }
          await audit(env, uid, `report_${body.action}`, `#D-${rid}`);
          return json({ ok: true });
        }

        if (req.method === "POST" && path === "/admin/promotions") {
          const body = await req.json();
          if (body.action === "close") {
            await sbFetch(env, `promotions?id=eq.${Number(body.id)}`, { method: "PATCH", body: JSON.stringify({ active: false }) });
            return json({ ok: true });
          }
          const bytes = Math.round(Number(body.gb) * 1024 * 1024 * 1024);
          const rows = await sbFetch(env, "promotions", {
            method: "POST",
            headers: { Prefer: "return=representation" },
            body: JSON.stringify({
              name: String(body.name || "Promoção"),
              bytes,
              audience: body.audience === "new" ? "new" : "all",
              mode: body.mode === "auto" ? "auto" : "code",
              code: body.mode === "code" ? String(body.code || "").trim().toUpperCase() : null,
              bonus_days: Number(body.bonus_days) > 0 ? Number(body.bonus_days) : null,
              max_uses: Number(body.max_uses) > 0 ? Number(body.max_uses) : null,
              active: true,
              created_by: uid,
            }),
          });
          await audit(env, uid, "promo_create", String(rows[0].id));
          return json({ promotion: rows[0] });
        }

        if (req.method === "POST" && path === "/admin/settings") {
          const body = await req.json();
          const key = String(body.key || "");
          if (!key || key === "tg_session") return json({ error: "Chave protegida." }, 400);
          await sbFetch(env, "settings?on_conflict=key", {
            method: "POST",
            headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
            body: JSON.stringify({ key, value: String(body.value ?? "") }),
          });
          await audit(env, uid, "setting_update", key, { value: body.value });
          return json({ ok: true });
        }

        if (req.method === "POST" && path === "/admin/global-search") {
          const body = await req.json();
          const nowMs = Date.now();
          const sess = globalSearchFailures.get(uid) ?? { fails: 0, lockedUntil: 0 };
          if (sess.lockedUntil > nowMs) {
            return json({ error: "Busca Global bloqueada por 15 minutos após 3 erros." }, 429);
          }
          if (!env.ADMIN_SEARCH_SECRET || !(await constantTimeEqual(body.password, env.ADMIN_SEARCH_SECRET))) {
            sess.fails += 1;
            if (sess.fails >= 3) {
              sess.lockedUntil = nowMs + 15 * 60 * 1000;
              sess.fails = 0;
            }
            globalSearchFailures.set(uid, sess);
            await audit(env, uid, "global_search_auth_fail");
            return json({ error: "Senha incorreta." }, 403);
          }
          sess.fails = 0;
          globalSearchFailures.set(uid, sess);

          const term = String(body.term || "").trim();
          await audit(env, uid, "global_search", term);
          if (term.toUpperCase().startsWith("CF-")) {
            const files = await sbFetch(env, `files?code=eq.${encodeURIComponent(term.toUpperCase())}&limit=1`);
            return json({ kind: "file", file: files[0] ?? null });
          }
          let targetUser = null;
          if (/^\d+$/.test(term.replace(/\D/g, ""))) {
            const digits = term.replace(/\D/g, "");
            const byId = await sbFetch(env, `users?id=eq.${digits}&limit=1`);
            if (byId.length) targetUser = byId[0];
            else if (env.PHONE_SALT) {
              const pHash = toHex(await hmacSha256Bytes(new TextEncoder().encode(env.PHONE_SALT), digits));
              const byPhone = await sbFetch(env, `users?phone_hash=eq.${pHash}&limit=1`);
              if (byPhone.length) targetUser = byPhone[0];
            }
          } else {
            const byName = await sbFetch(env, `users?username=ilike.${encodeURIComponent(term.replace(/^@/, ""))}&limit=1`);
            if (byName.length) targetUser = byName[0];
          }
          if (!targetUser) return json({ kind: "none" });
          const files = await sbFetch(env, `files?user_id=eq.${targetUser.id}&order=created_at.desc&limit=30`);
          return json({ kind: "user", user: targetUser, files });
        }
      }

      return json({ error: "Rota não encontrada." }, 404);
    } catch (err) {
      return json({ error: err instanceof Error ? err.message : "Erro interno" }, 500);
    }
  },

  async scheduled(_event, env, ctx) {
    if (typeof globalThis.__CEFAR_NODE_RUNTIME === "undefined") {
      const keepUrl = env.RENDER_KEEPALIVE_URL || "https://cefar-api-render.onrender.com/health";
      if (ctx?.waitUntil) ctx.waitUntil(fetch(keepUrl, { method: "GET" }).catch(() => {}));
      else fetch(keepUrl, { method: "GET" }).catch(() => {});
    }
    try {
      const projs = await sbFetch(env, "dev_projects?select=*&limit=100");
      for (const proj of projs) {
        const db = await loadProjectDb(env, proj, ctx).catch(() => null);
        if (!db || !Array.isArray(db.cron_jobs) || !db.cron_jobs.length) continue;
        let touched = false;
        for (const job of db.cron_jobs) {
          if (job.enabled === false) continue;
          const fnObj = (db.edge_functions || []).find((f) => f.slug === job.function_slug);
          if (!fnObj) continue;
          await executeProjectEdgeFunction(env, proj, db, fnObj, { cron_id: job.id, cron_name: job.name, scheduled: true }, true).catch(() => {});
          job.runs_count = Number(job.runs_count || 0) + 1;
          job.last_run_at = new Date().toISOString();
          touched = true;
        }
        if (touched) await saveProjectDb(env, proj, db).catch(() => {});
      }
    } catch {}
  },
};
