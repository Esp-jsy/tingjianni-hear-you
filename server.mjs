import { createReadStream, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { networkInterfaces, tmpdir } from "node:os";
import { dirname, extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { AuthError, SESSION_TTL_MS, createAuthStore } from "./auth.mjs";
import { ProfileError, createProfileStore } from "./profiles.mjs";
import { InviteError, createInviteStore } from "./invites.mjs";
import { ChatError, createMessageStore } from "./messages.mjs";
import {
  createFrameParser,
  createRealtimeHub,
  encodeClose,
  encodePing,
  encodePong,
  encodeText,
  websocketAccept
} from "./realtime.mjs";

const root = fileURLToPath(new URL(".", import.meta.url));
const port = Number(process.env.PORT || 4173);
const host = process.env.HOST || "0.0.0.0";
const isProduction = process.env.NODE_ENV === "production";
const databasePath =
  process.env.HEAR_YOU_DB ||
  (isProduction ? join(tmpdir(), "hear-you", "hear-you.db") : join(root, "data", "hear-you.db"));
const seedPath = process.env.HEAR_YOU_SEED || join(root, "seed", "accounts.json");
const sessionCookie = "hear_you_session";
const mimeTypes = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".webmanifest": "application/manifest+json"
};

let DatabaseSync = null;
if (process.env.HEAR_YOU_STORAGE !== "json") {
  try {
    ({ DatabaseSync } = await import("node:sqlite"));
  } catch {
    DatabaseSync = null;
  }
}

let auth;
let profiles;
let invites;
let messages;
let storageMode = "sqlite";
let storagePath = databasePath;

if (DatabaseSync) {
  if (databasePath !== ":memory:") {
    mkdirSync(dirname(databasePath), { recursive: true });
  }
  const db = new DatabaseSync(databasePath);
  auth = createAuthStore(db);
  profiles = createProfileStore(db);
  invites = createInviteStore(db);
  messages = createMessageStore(db);
} else {
  const { createJsonStores, ensureSeeded } = await import("./json-store.mjs");
  storageMode = "json";
  storagePath =
    databasePath === ":memory:"
      ? join(tmpdir(), "hear-you", "hear-you.json")
      : databasePath.replace(/\.db$/i, ".json");
  if (ensureSeeded(storagePath, seedPath)) {
    storageMode = "json (seeded)";
  }
  const stores = createJsonStores(storagePath);
  auth = stores.auth;
  profiles = stores.profiles;
  invites = stores.invites;
  messages = stores.messages;
}

const adminToken = randomBytes(16).toString("hex");
const realtime = createRealtimeHub();

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.name = "HttpError";
    this.status = status;
  }
}

function sendJson(response, status, payload, headers = {}) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...headers
  });
  response.end(JSON.stringify(payload));
}

function sessionCookieHeader(token) {
  return `${sessionCookie}=${token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`;
}

function clearSessionCookieHeader() {
  return `${sessionCookie}=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0`;
}

function readSessionToken(request) {
  const header = request.headers.cookie;
  if (!header) return null;
  for (const part of header.split(";")) {
    const [name, ...rest] = part.trim().split("=");
    if (name === sessionCookie) return rest.join("=");
  }
  return null;
}

function tokenMatches(provided, expected) {
  if (typeof provided !== "string" || !expected) return false;
  const actual = Buffer.from(provided);
  const target = Buffer.from(expected);
  return actual.length === target.length && timingSafeEqual(actual, target);
}

async function readJson(request, maxBytes = 16 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxBytes) {
      throw new HttpError(413, "请求内容过大。");
    }
    chunks.push(chunk);
  }

  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw new HttpError(400, "请求内容不是有效的 JSON。");
  }
}

async function readJsonObject(request, maxBytes) {
  const value = await readJson(request, maxBytes);
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new HttpError(400, "请求内容格式不正确。");
  }
  return value;
}

async function handleApi(request, response, pathname) {
  if (pathname === "/api/register") {
    if (request.method !== "POST") throw new HttpError(405, "请求方法不被支持。");
    const { user, token } = auth.register(await readJsonObject(request));
    sendJson(response, 201, { user }, { "Set-Cookie": sessionCookieHeader(token) });
    return;
  }

  if (pathname === "/api/login") {
    if (request.method !== "POST") throw new HttpError(405, "请求方法不被支持。");
    const { user, token } = auth.login(await readJsonObject(request));
    sendJson(response, 200, { user }, { "Set-Cookie": sessionCookieHeader(token) });
    return;
  }

  if (pathname === "/api/logout") {
    if (request.method !== "POST") throw new HttpError(405, "请求方法不被支持。");
    auth.logout(readSessionToken(request));
    sendJson(response, 200, { ok: true }, { "Set-Cookie": clearSessionCookieHeader() });
    return;
  }

  if (pathname === "/api/me") {
    if (request.method !== "GET") throw new HttpError(405, "请求方法不被支持。");
    sendJson(response, 200, { user: auth.userForSession(readSessionToken(request)) });
    return;
  }

  if (pathname === "/api/candidates") {
    if (request.method !== "GET") throw new HttpError(405, "请求方法不被支持。");
    const viewer = auth.userForSession(readSessionToken(request));
    sendJson(response, 200, {
      candidates: profiles
        .list(20)
        .filter((item) => !viewer || item.username !== viewer.username)
    });
    return;
  }

  if (pathname === "/api/admin/export") {
    if (request.method !== "GET") throw new HttpError(405, "请求方法不被支持。");
    if (!tokenMatches(request.headers["x-admin-token"], adminToken)) {
      throw new HttpError(404, "接口不存在。");
    }
    if (!storageMode.startsWith("json")) {
      throw new HttpError(501, "当前存储不支持导出。");
    }
    const raw = JSON.parse(readFileSync(storagePath, "utf8"));
    sendJson(response, 200, {
      users: raw.users || [],
      sessions: raw.sessions || [],
      profiles: raw.profiles || {},
      invites: raw.invites || [],
      nextUserId: raw.nextUserId || 1,
      nextInviteId: raw.nextInviteId || 1,
      messages: raw.messages || [],
      nextMessageId: raw.nextMessageId || 1
    });
    return;
  }

  if (pathname === "/api/profile") {
    const user = auth.userForSession(readSessionToken(request));
    if (!user) {
      throw new AuthError(401, "请先登录后再同步资料。");
    }

    if (request.method === "GET") {
      const record = profiles.get(user.id);
      sendJson(response, 200, {
        profile: record ? record.profile : null,
        updatedAt: record ? record.updatedAt : null
      });
      return;
    }

    if (request.method === "PUT") {
      const body = await readJsonObject(request, 600 * 1024);
      if (!body.profile || typeof body.profile !== "object" || Array.isArray(body.profile)) {
        throw new HttpError(400, "资料格式不正确。");
      }
      sendJson(response, 200, profiles.save(user.id, body.profile));
      return;
    }

    throw new HttpError(405, "请求方法不被支持。");
  }

  if (pathname === "/api/invites") {
    const user = auth.userForSession(readSessionToken(request));
    if (!user) throw new AuthError(401, "请先登录后再查看邀请。");

    if (request.method === "GET") {
      sendJson(response, 200, invites.list(user.id));
      return;
    }

    if (request.method === "POST") {
      const body = await readJsonObject(request);
      const invite = invites.create({
        fromUserId: user.id,
        toUserId: body.toUserId,
        place: body.place,
        time: body.time,
        message: body.message
      });
      realtime.notify(invite.toUserId, {
        type: "invites",
        event: "created",
        inviteId: invite.id,
        fromName: invite.fromName,
        place: invite.place,
        time: invite.time
      });
      sendJson(response, 201, { invite });
      return;
    }

    throw new HttpError(405, "请求方法不被支持。");
  }

  const inviteMessages = pathname.match(/^\/api\/invites\/(\d+)\/messages$/);
  if (inviteMessages) {
    const user = auth.userForSession(readSessionToken(request));
    if (!user) throw new AuthError(401, "请先登录后再使用私聊。");
    const inviteId = Number(inviteMessages[1]);

    if (request.method === "GET") {
      sendJson(response, 200, messages.list(user.id, inviteId));
      return;
    }

    if (request.method === "POST") {
      const body = await readJsonObject(request);
      const result = messages.send(user.id, inviteId, body.body);
      for (const participantId of result.participants) {
        realtime.notify(participantId, {
          type: "chat",
          event: "message",
          inviteId,
          message: result.message
        });
      }
      sendJson(response, 201, { message: result.message });
      return;
    }

    throw new HttpError(405, "请求方法不被支持。");
  }

  const inviteAction = pathname.match(/^\/api\/invites\/(\d+)\/(respond|read)$/);
  if (inviteAction) {
    const user = auth.userForSession(readSessionToken(request));
    if (!user) throw new AuthError(401, "请先登录后再处理邀请。");
    if (request.method !== "POST") throw new HttpError(405, "请求方法不被支持。");

    const inviteId = Number(inviteAction[1]);
    if (inviteAction[2] === "respond") {
      const body = await readJsonObject(request);
      const invite = invites.respond(user.id, inviteId, body.action, body.message);
      realtime.notify(invite.fromUserId, {
        type: "invites",
        event: "responded",
        inviteId: invite.id,
        status: invite.status,
        toName: invite.toName,
        responseMessage: invite.responseMessage
      });
      realtime.notify(invite.toUserId, {
        type: "invites",
        event: "updated",
        inviteId: invite.id
      });
      sendJson(response, 200, { invite });
      return;
    }

    sendJson(response, 200, { invite: invites.markRead(user.id, inviteId) });
    return;
  }

  throw new HttpError(404, "接口不存在。");
}

function serveStatic(request, response, pathname) {
  let requestPath;
  try {
    requestPath = decodeURIComponent(pathname);
  } catch {
    response.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
    response.end("Bad request");
    return;
  }

  const blockedPrefixes = ["/data", "/seed", "/.git", "/node_modules"];
  if (blockedPrefixes.some((prefix) => requestPath === prefix || requestPath.startsWith(`${prefix}/`))) {
    response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    response.end("Not found");
    return;
  }

  const relativePath = requestPath === "/" ? "index.html" : requestPath.slice(1);
  const safePath = normalize(relativePath).replace(/^(\.\.(\/|\\|$))+/, "");
  const filePath = join(root, safePath);

  if (!filePath.startsWith(root) || !existsSync(filePath) || statSync(filePath).isDirectory()) {
    response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    response.end("Not found");
    return;
  }

  response.writeHead(200, {
    "Content-Type": mimeTypes[extname(filePath)] || "application/octet-stream",
    "Cache-Control": "no-store"
  });
  createReadStream(filePath).pipe(response);
}

const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url || "/", `http://${request.headers.host || "localhost"}`);

    if (url.pathname.startsWith("/api/")) {
      response.setHeader("Access-Control-Allow-Origin", "*");
      response.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, OPTIONS");
      response.setHeader("Access-Control-Allow-Headers", "Content-Type");
      response.setHeader("Access-Control-Max-Age", "600");

      if (request.method === "OPTIONS") {
        response.writeHead(204);
        response.end();
        return;
      }

      await handleApi(request, response, url.pathname);
      return;
    }

    if (request.method !== "GET" && request.method !== "HEAD") {
      response.writeHead(405, { "Content-Type": "text/plain; charset=utf-8", Allow: "GET, HEAD" });
      response.end("Method not allowed");
      return;
    }

    serveStatic(request, response, url.pathname);
  } catch (error) {
    const isExpected =
      error instanceof AuthError || error instanceof HttpError || error instanceof ProfileError ||
      error instanceof InviteError || error instanceof ChatError;
    if (!isExpected) console.error(error);
    if (!response.headersSent) {
      sendJson(response, isExpected ? error.status : 500, {
        error: isExpected ? error.message : "服务器出了点问题，请稍后再试。"
      });
    } else {
      response.end();
    }
  }
});

server.on("upgrade", (request, socket, head) => {
  socket.on("error", () => {});

  let pathname = "";
  try {
    pathname = new URL(request.url || "/", "http://localhost").pathname;
  } catch {
    socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
    return;
  }

  if (pathname !== "/ws") {
    socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
    return;
  }

  const key = request.headers["sec-websocket-key"];
  const user = auth.userForSession(readSessionToken(request));
  if (!key || !user) {
    socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
    return;
  }

  socket.write(
    "HTTP/1.1 101 Switching Protocols\r\n" +
      "Upgrade: websocket\r\n" +
      "Connection: Upgrade\r\n" +
      `Sec-WebSocket-Accept: ${websocketAccept(key)}\r\n\r\n`
  );
  socket.setNoDelay(true);
  socket.setTimeout(0);

  realtime.add(socket, user.id);
  socket.write(encodeText(JSON.stringify({ type: "realtime", event: "ready" })));
  const parse = createFrameParser({
    onPing: (payload) => socket.write(encodePong(payload)),
    onClose: () => {
      socket.write(encodeClose(1000));
      socket.end();
    }
  });

  const handleChunk = (chunk) => {
    try {
      parse(chunk);
    } catch {
      realtime.remove(socket);
      socket.destroy();
    }
  };

  if (head && head.length) handleChunk(head);
  socket.on("data", handleChunk);

  const heartbeat = setInterval(() => {
    if (socket.destroyed) return;
    try {
      socket.write(encodePing());
    } catch {
      realtime.remove(socket);
    }
  }, 15000);

  const cleanup = () => {
    clearInterval(heartbeat);
    realtime.remove(socket);
  };
  socket.on("close", cleanup);
  socket.on("end", cleanup);
  socket.on("error", cleanup);
});

server.listen(port, host, () => {
  console.log(`Hear You is running at http://127.0.0.1:${port}`);
  console.log(`Account storage (${storageMode}): ${storagePath}`);
  console.log(`Backup key: ${adminToken}`);
  const localAddresses = Object.values(networkInterfaces())
    .flat()
    .filter((address) => address?.family === "IPv4" && !address.internal)
    .map((address) => address.address);
  localAddresses.forEach((address) => {
    console.log(`LAN: http://${address}:${port}`);
  });
});
