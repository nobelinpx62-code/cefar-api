// Cloudflare Worker: cefar-api
// API rápida para o Telegram Mini App (CefarCloud Drive + Painel Admin)
// Zero dependências Node — compatível direto com o editor online da Cloudflare

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-telegram-init-data, range",
  "Access-Control-Expose-Headers": "Content-Range, Accept-Ranges, Content-Length",
  "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
};

const globalSearchFailures = new Map();
const tgFilePathCache = new Map();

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

async function tgCall(env, method, body) {
  const res = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  if (!data.ok) {
    throw new Error(data.description || `Telegram ${data.error_code}`);
  }
  return data.result;
}

async function getCachedTgFilePath(env, tgFileId) {
  const now = Date.now();
  const cached = tgFilePathCache.get(tgFileId);
  if (cached && cached.exp > now) return cached.path;
  const fInfo = await tgCall(env, "getFile", { file_id: tgFileId });
  tgFilePathCache.set(tgFileId, { path: fInfo.file_path, exp: now + 45 * 60 * 1000 });
  if (tgFilePathCache.size > 500) {
    const firstKey = tgFilePathCache.keys().next().value;
    if (firstKey) tgFilePathCache.delete(firstKey);
  }
  return fInfo.file_path;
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

async function constantTimeEqual(a, b) {
  const enc = new TextEncoder();
  const ha = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(String(a || ""))));
  const hb = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(String(b || ""))));
  let diff = 0;
  for (let i = 0; i < ha.length; i++) diff |= ha[i] ^ hb[i];
  return diff === 0;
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

export default {
  async fetch(req, env, ctx) {
    if (req.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    try {
      const url = new URL(req.url);
      const path = url.pathname.replace(/^\/(functions\/v1\/)?cefar-api/, "") || "/";
      const botUsername = env.BOT_USERNAME || "cefar_cloud_bot";
      const adminIds = new Set(
        (env.ADMIN_IDS || "")
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
          .map((s) => Number(s)),
      );

      const initData = req.headers.get("x-telegram-init-data") || url.searchParams.get("initData") || "";
      const tgUser = await verifyTelegramInitData(env, initData);
      if (!tgUser) {
        return json({ error: "Sessão Telegram inválida ou expirada." }, 401);
      }

      const uid = tgUser.id;
      const isAdmin = adminIds.has(uid);
      const users = await sbFetch(env, `users?id=eq.${uid}&limit=1`);
      const user = users[0];
      if (!user) return json({ error: "Conta não encontrada. Envie /start no bot." }, 403);
      if (user.status === "banned") return json({ error: "Conta suspensa." }, 403);
      if (user.status === "pending" && !isAdmin) {
        return json({ error: "Conta não verificada. Use /verify no bot primeiro." }, 403);
      }

      if (req.method === "GET" && path === "/bootstrap") {
        const [grants, trustEvents, folders, files] = await Promise.all([
          sbFetch(env, `quota_grants?user_id=eq.${uid}&revoked=eq.false&order=created_at.desc&limit=20`),
          sbFetch(env, `trust_events?user_id=eq.${uid}&order=created_at.desc&limit=10`),
          sbFetch(env, `folders?user_id=eq.${uid}&order=name.asc&limit=100`),
          sbFetch(env, `files?user_id=eq.${uid}&status=eq.ready&folder_id=is.null&order=created_at.desc&limit=200`),
        ]);
        return json({ user, is_admin: isAdmin, grants, trust_events: trustEvents, folders, files, bot_username: botUsername });
      }

      if (req.method === "GET" && path === "/me") {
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
          const groups = await sbFetch(env, `storage_groups?kind=eq.storage&status=eq.active&order=items_count.asc&limit=10`);
          if (!groups.length) throw new Error("Nenhum canal de armazenamento ativo.");
          const grp = groups[Math.floor(Math.random() * groups.length)];

          const tgForm = new FormData();
          tgForm.append("chat_id", String(grp.chat_id));
          const mime = file.type || "";
          let method = "sendDocument";
          let field = "document";
          if (mime.startsWith("image/") && mime !== "image/gif" && file.size <= 10 * 1024 * 1024) {
            method = "sendPhoto";
            field = "photo";
          } else if (mime.startsWith("video/")) {
            method = "sendVideo";
            field = "video";
          } else if (mime.startsWith("audio/")) {
            method = "sendAudio";
            field = "audio";
          }
          tgForm.append(field, file, file.name);

          const tgRes = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, { method: "POST", body: tgForm });
          const tgData = await tgRes.json();
          if (!tgData.ok) throw new Error(tgData.description || "Falha ao enviar para o Telegram.");

          const resMsg = tgData.result;
          const mediaObj = resMsg.document || resMsg.video || resMsg.audio || (resMsg.photo ? resMsg.photo[resMsg.photo.length - 1] : null);
          const tgFileId = mediaObj?.file_id ?? null;
          const fingerprint = mediaObj?.file_unique_id ? `tg:${mediaObj.file_unique_id}` : null;

          const code = generateFileCode();
          const insertedFiles = await sbFetch(env, "files", {
            method: "POST",
            headers: { Prefer: "return=representation" },
            body: JSON.stringify({
              user_id: uid,
              folder_id: folderId,
              name: file.name.slice(0, 180),
              size_bytes: file.size,
              mime_type: mime || null,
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
              group_id: grp.id,
              message_id: resMsg.message_id,
              tg_file_id: tgFileId,
            }),
          });

          const bkpPromise = (async () => {
            const bkpGroups = await sbFetch(env, `storage_groups?kind=eq.backup&status=eq.active&limit=5`);
            if (!bkpGroups.length) return;
            const bkp = bkpGroups[0];
            const bRes = await tgCall(env, "copyMessage", { chat_id: bkp.chat_id, from_chat_id: grp.chat_id, message_id: resMsg.message_id });
            await sbFetch(env, "chunk_replicas", {
              method: "POST",
              headers: { Prefer: "return=minimal" },
              body: JSON.stringify({
                chunk_id: insertedChunks[0].id,
                group_id: bkp.id,
                message_id: bRes.message_id,
                tg_file_id: tgFileId,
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
        const found = await sbFetch(env, `files?code=eq.${code}&user_id=eq.${uid}&status=eq.ready&limit=1`);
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
          if (Number(fileRow.size_bytes) > 20 * 1024 * 1024) {
            return json({ error: "Arquivo > 20 MB. Use 'Enviar no Chat' para baixar." }, 413);
          }
          const chunks = await sbFetch(env, `file_chunks?file_id=eq.${fileRow.id}&idx=eq.0&limit=1`);
          if (!chunks.length || !chunks[0].tg_file_id) return json({ error: "Mídia indisponível." }, 404);
          const tgFilePath = await getCachedTgFilePath(env, chunks[0].tg_file_id);
          const upstreamHeaders = {};
          const rangeHdr = req.headers.get("range");
          if (rangeHdr) upstreamHeaders["Range"] = rangeHdr;

          const tgFileRes = await fetch(`https://api.telegram.org/file/bot${env.BOT_TOKEN}/${tgFilePath}`, {
            headers: upstreamHeaders,
          });
          if (!tgFileRes.ok && tgFileRes.status !== 206) {
            tgFilePathCache.delete(chunks[0].tg_file_id);
            return json({ error: "Erro ao obter mídia no Telegram." }, 502);
          }

          const headers = new Headers(CORS_HEADERS);
          headers.set("Content-Type", fileRow.mime_type || "application/octet-stream");
          headers.set("Accept-Ranges", "bytes");
          headers.set("Cache-Control", "private, max-age=600");
          const contentRange = tgFileRes.headers.get("content-range");
          const contentLength = tgFileRes.headers.get("content-length");
          if (contentRange) headers.set("Content-Range", contentRange);
          if (contentLength) headers.set("Content-Length", contentLength);
          if (url.searchParams.get("download") === "1") {
            headers.set("Content-Disposition", `attachment; filename="${encodeURIComponent(fileRow.name)}"`);
          }
          return new Response(tgFileRes.body, { status: tgFileRes.status, headers });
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

      if (path.startsWith("/admin")) {
        if (!isAdmin) return json({ error: "Acesso restrito." }, 403);

        if (req.method === "GET" && path === "/admin/overview") {
          const [totals, daily, groups, reports, promos, settings, pendingUsers] = await Promise.all([
            sbRpc(env, "platform_totals"),
            sbRpc(env, "daily_summary"),
            sbFetch(env, "storage_groups?status=neq.removed&order=number.asc&limit=100"),
            sbFetch(env, "reports?status=eq.open&order=created_at.desc&limit=50"),
            sbFetch(env, "promotions?order=created_at.desc&limit=20"),
            sbFetch(env, "settings?key=neq.tg_session&order=key.asc&limit=100"),
            sbFetch(env, "users?status=eq.pending&order=created_at.desc&limit=30"),
          ]);
          return json({
            totals: totals[0] ?? {},
            daily: daily[0] ?? {},
            groups,
            reports,
            promotions: promos,
            settings,
            pending_users: pendingUsers,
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
          const query = /^\d+$/.test(q) ? `users?id=eq.${q}&limit=10` : `users?username=ilike.*${encodeURIComponent(q)}*&limit=15`;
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
};
