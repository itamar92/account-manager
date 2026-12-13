/**
 * OAuth 2.1 sign-in for the MCP endpoint, so claude.ai (and the Claude apps) can add `/mcp` as a
 * custom connector with nothing but its address.
 *
 * Claude's "Add custom connector" window takes a name and a URL. It cannot send the X-API-Key
 * header that `/mcp` has always asked for, so it falls back to the MCP authorization spec:
 *
 *   1. POST /mcp without credentials → 401 with `WWW-Authenticate: Bearer resource_metadata=…`
 *   2. GET  /.well-known/oauth-protected-resource      → which authorization server to use (us)
 *   3. GET  /.well-known/oauth-authorization-server    → where to register, authorize, get tokens
 *   4. POST /oauth/register   (Dynamic Client Registration, RFC 7591) → a client_id
 *   5. GET  /oauth/authorize  → the owner signs in (the app's own password) and presses «אישור»
 *   6. POST /oauth/token      → an access token (1 hour) and a refresh token (30 days), PKCE S256
 *   7. POST /mcp with `Authorization: Bearer …` → the tools in `mcpTools.ts`
 *
 * A token always carries `mcp:read`: the read-only tools, the same as an API key. It carries
 * `mcp:write` too only when the owner pressed «קריאה ועריכה» on the consent page; that unlocks the
 * few narrow edit tools (marked `write: true` in mcpTools.ts), which an API key never reaches.
 * A token opens nothing else — `/api` and `/api/v1` never look at it.
 *
 * A token is bound to this server's `/mcp` (the `resource` it was asked for, RFC 8707): a
 * request for another resource is refused, and a token issued for one is not accepted here.
 * `/oauth/register` and `/oauth/authorize` are open to anyone, so both are rate-limited per IP,
 * open requests are capped in number, and a registered client that never got a token is pruned.
 *
 * Only the **owner** can approve, and a token stops working the moment its user is no longer an
 * owner. Redirects are limited to Claude's own hosts (MCP_OAUTH_REDIRECT_HOSTS widens the list),
 * so a stranger who registers a client cannot send a code anywhere but back to Claude.
 * `MCP_OAUTH=off` switches the whole flow off and leaves `/mcp` on API keys alone.
 *
 * Every secret (code, access token, refresh token) is stored as its sha256, like the API keys.
 */

import express, { Router, type Request, type Response, type NextFunction } from 'express';
import { createHash, randomBytes } from 'crypto';
import { db, sha256, uuid } from './db.js';
import { clearLoginAttempts, clientIp, createSession, login, loginRateLimit, requireApiKey, requireOwner } from './auth.js';

// ---------- schema ----------
db.exec(`
CREATE TABLE IF NOT EXISTS oauth_clients (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  redirect_uris TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  last_used_at TEXT
);

CREATE TABLE IF NOT EXISTS oauth_codes (
  code_hash TEXT PRIMARY KEY,
  client_id TEXT NOT NULL REFERENCES oauth_clients(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  redirect_uri TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  resource TEXT,
  scope TEXT NOT NULL DEFAULT 'mcp:read',
  expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS oauth_tokens (
  token_hash TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('access','refresh')),
  client_id TEXT NOT NULL REFERENCES oauth_clients(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  resource TEXT,
  scope TEXT NOT NULL DEFAULT 'mcp:read',
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
`);

const ACCESS_TTL_S = 3600;
const REFRESH_TTL_S = 30 * 24 * 3600;
const CODE_TTL_S = 600;
const PENDING_TTL_MS = 10 * 60 * 1000;
/** Open authorization requests kept in memory at most; past this the oldest are dropped. */
const MAX_PENDING = 200;
/** A registered client that never received a token is deleted after this long. */
const UNUSED_CLIENT_TTL_S = 24 * 3600;
/** Requests per IP per window to /oauth/register and GET /oauth/authorize. */
const OPEN_ENDPOINT_MAX = 30;
const OPEN_ENDPOINT_WINDOW_MS = 10 * 60 * 1000;
export const MCP_SCOPE = 'mcp:read';
/**
 * The few edits the MCP server allows (see the write tools in mcpTools.ts). Granted only when the
 * owner picks «קריאה ועריכה» on the consent page — whatever scope the client asked for — so a
 * connection is read-only unless the owner chose otherwise for it.
 */
export const MCP_WRITE_SCOPE = 'mcp:write';
const ALL_SCOPES = [MCP_SCOPE, MCP_WRITE_SCOPE];
const scopeList = (scope: unknown): string[] =>
  String(scope ?? '').split(/\s+/).filter((s) => ALL_SCOPES.includes(s));

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      /** What the caller of /mcp may do: always mcp:read, plus mcp:write when the owner granted it. */
      mcpScopes?: string[];
    }
  }
}

export const oauthEnabled = () => (process.env.MCP_OAUTH || '').trim().toLowerCase() !== 'off';

export class OAuthError extends Error {
  code: string;
  status: number;
  constructor(code: string, message: string, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

// ---------- helpers ----------

const base64url = (buf: Buffer) => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const newSecret = (prefix: string) => `${prefix}${base64url(randomBytes(32))}`;
const isoIn = (seconds: number) => new Date(Date.now() + seconds * 1000).toISOString();
const expired = (iso: string) => Date.parse(iso) <= Date.now();

/** PKCE S256: base64url(sha256(verifier)). */
export const pkceChallenge = (verifier: string) => base64url(createHash('sha256').update(verifier).digest());

/**
 * The address this server is reached at, as the client saw it. MCP_PUBLIC_URL wins when set;
 * otherwise the request's own host, which behind the Cloudflare Tunnel is the public hostname and
 * arrives with X-Forwarded-Proto: https. Deliberately not PUBLIC_BASE_URL, which may name a
 * separate quotes hostname rather than the one Claude was given.
 */
export function baseUrl(req: Request): string {
  const fixed = process.env.MCP_PUBLIC_URL?.trim();
  if (fixed) return fixed.replace(/\/+$/, '');
  const forwarded = req.headers['x-forwarded-proto'];
  const proto = (typeof forwarded === 'string' && forwarded.split(',')[0].trim()) || req.protocol;
  return `${proto}://${req.get('host')}`;
}

/** Hosts a code may be sent back to. Claude's callback lives on claude.ai (and claude.com). */
function allowedRedirectHosts(): string[] {
  const extra = (process.env.MCP_OAUTH_REDIRECT_HOSTS || '')
    .split(',').map((h) => h.trim().toLowerCase()).filter(Boolean);
  return ['claude.ai', 'claude.com', ...extra];
}

export function redirectAllowed(uri: string): boolean {
  let url: URL;
  try { url = new URL(uri); } catch { return false; }
  if (url.hash) return false;
  const host = url.hostname.toLowerCase();
  const loopback = host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
  if (url.protocol === 'http:' && loopback) return true; // local tools (MCP Inspector, Claude Code)
  if (url.protocol !== 'https:') return false;
  return allowedRedirectHosts().some((allowed) => host === allowed || host.endsWith(`.${allowed}`));
}

/**
 * Whether `resource` (RFC 8707) names this server's MCP endpoint. Claude sends the address it was
 * given, `<base>/mcp`; the bare base is accepted as well. Trailing slashes and letter case in the
 * scheme and host do not matter.
 */
export function resourceMatches(resource: string, base: string): boolean {
  const norm = (u: string) => {
    try {
      const url = new URL(u);
      return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, '')}`.toLowerCase();
    } catch { return null; }
  };
  const r = norm(resource);
  return r !== null && (r === norm(`${base}/mcp`) || r === norm(base));
}

// ---------- clients ----------

interface ClientRow { id: string; name: string; redirect_uris: string }

export function registerClient(body: any) {
  const uris = body?.redirect_uris;
  if (!Array.isArray(uris) || uris.length === 0 || uris.some((u) => typeof u !== 'string')) {
    throw new OAuthError('invalid_redirect_uri', 'redirect_uris must be a non-empty list of URLs');
  }
  const bad = uris.find((u: string) => !redirectAllowed(u));
  if (bad) throw new OAuthError('invalid_redirect_uri', `redirect URI not allowed: ${bad}`);
  const authMethod = body?.token_endpoint_auth_method ?? 'none';
  if (authMethod !== 'none') {
    throw new OAuthError('invalid_client_metadata', 'only public clients (token_endpoint_auth_method "none") are supported');
  }
  const name = typeof body?.client_name === 'string' && body.client_name.trim()
    ? body.client_name.trim().slice(0, 100)
    : 'MCP client';
  // Registration is open to anyone: clients that never got as far as a token go after a day.
  db.prepare(
    `DELETE FROM oauth_clients WHERE last_used_at IS NULL AND created_at < datetime('now', ?)
       AND NOT EXISTS (SELECT 1 FROM oauth_tokens t WHERE t.client_id = oauth_clients.id)`
  ).run(`-${UNUSED_CLIENT_TTL_S} seconds`);
  const id = `amc_${uuid().replace(/-/g, '')}`;
  db.prepare('INSERT INTO oauth_clients (id, name, redirect_uris) VALUES (?, ?, ?)').run(id, name, JSON.stringify(uris));
  return {
    client_id: id,
    client_id_issued_at: Math.floor(Date.now() / 1000),
    client_name: name,
    redirect_uris: uris,
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
    scope: ALL_SCOPES.join(' '),
  };
}

function getClient(id: unknown): ClientRow | undefined {
  if (typeof id !== 'string' || !id) return undefined;
  return db.prepare('SELECT id, name, redirect_uris FROM oauth_clients WHERE id = ?').get(id) as ClientRow | undefined;
}

const clientRedirects = (client: ClientRow): string[] => JSON.parse(client.redirect_uris);

// ---------- authorization requests ----------

export interface AuthRequest {
  clientId: string;
  clientName: string;
  redirectUri: string;
  codeChallenge: string;
  state?: string;
  resource?: string;
}

/**
 * Checks an /authorize request. Errors that make the redirect itself untrustworthy (unknown
 * client, unregistered redirect) throw with `redirect: false` and are shown on the page; the rest
 * go back to the client as `?error=…`, as the spec asks.
 */
export function validateAuthRequest(q: Record<string, unknown>, base?: string): AuthRequest {
  const client = getClient(q.client_id);
  if (!client) throw Object.assign(new OAuthError('invalid_client', 'unknown client_id'), { redirect: false });
  const redirectUri = typeof q.redirect_uri === 'string' ? q.redirect_uri : '';
  if (!clientRedirects(client).includes(redirectUri)) {
    throw Object.assign(new OAuthError('invalid_request', 'redirect_uri is not registered for this client'), { redirect: false });
  }
  if (q.response_type !== 'code') throw new OAuthError('unsupported_response_type', 'response_type must be code');
  if (typeof q.code_challenge !== 'string' || !q.code_challenge) {
    throw new OAuthError('invalid_request', 'PKCE code_challenge is required');
  }
  if (q.code_challenge_method !== 'S256') throw new OAuthError('invalid_request', 'code_challenge_method must be S256');
  if (q.resource !== undefined) {
    if (typeof q.resource !== 'string' || (base !== undefined && !resourceMatches(q.resource, base))) {
      throw new OAuthError('invalid_target', 'resource is not this server\'s /mcp');
    }
  }
  return {
    clientId: client.id,
    clientName: client.name,
    redirectUri,
    codeChallenge: q.code_challenge,
    state: typeof q.state === 'string' ? q.state : undefined,
    resource: typeof q.resource === 'string' ? q.resource : undefined,
  };
}

/** One authorization code, valid for ten minutes, for one client, one redirect and one user. */
export function issueCode(request: AuthRequest, userId: string, allowWrite = false): string {
  const code = newSecret('amcode_');
  const scope = allowWrite ? ALL_SCOPES.join(' ') : MCP_SCOPE;
  db.prepare(
    `INSERT INTO oauth_codes (code_hash, client_id, user_id, redirect_uri, code_challenge, resource, scope, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(sha256(code), request.clientId, userId, request.redirectUri, request.codeChallenge, request.resource ?? null, scope,
    isoIn(CODE_TTL_S));
  return code;
}

// ---------- tokens ----------

function issueTokens(clientId: string, userId: string, resource: string | null, scopeText: unknown) {
  const access = newSecret('amo_');
  const refresh = newSecret('amr_');
  // Read is always there; anything unknown in a stored scope is dropped rather than trusted.
  const scope = [...new Set([MCP_SCOPE, ...scopeList(scopeText)])].join(' ');
  const insert = db.prepare(
    'INSERT INTO oauth_tokens (token_hash, kind, client_id, user_id, resource, scope, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
  );
  insert.run(sha256(access), 'access', clientId, userId, resource, scope, isoIn(ACCESS_TTL_S));
  insert.run(sha256(refresh), 'refresh', clientId, userId, resource, scope, isoIn(REFRESH_TTL_S));
  db.prepare("UPDATE oauth_clients SET last_used_at = datetime('now') WHERE id = ?").run(clientId);
  // Housekeeping, cheap at this size: nothing expired is ever read again.
  db.prepare("DELETE FROM oauth_tokens WHERE expires_at < ?").run(new Date().toISOString());
  db.prepare("DELETE FROM oauth_codes WHERE expires_at < ?").run(new Date().toISOString());
  return {
    access_token: access,
    token_type: 'Bearer',
    expires_in: ACCESS_TTL_S,
    refresh_token: refresh,
    scope,
  };
}

const userIsOwner = (userId: string) =>
  (db.prepare('SELECT role FROM users WHERE id = ?').get(userId) as { role: string } | undefined)?.role === 'owner';

export function exchangeCode(p: { code?: unknown; client_id?: unknown; redirect_uri?: unknown; code_verifier?: unknown }) {
  if (typeof p.code !== 'string' || typeof p.code_verifier !== 'string') {
    throw new OAuthError('invalid_request', 'code and code_verifier are required');
  }
  const row = db.prepare('SELECT * FROM oauth_codes WHERE code_hash = ?').get(sha256(p.code)) as any;
  // A code is good once: delete it before anything else, so a replay finds nothing.
  if (row) db.prepare('DELETE FROM oauth_codes WHERE code_hash = ?').run(row.code_hash);
  if (!row || expired(row.expires_at)) throw new OAuthError('invalid_grant', 'code is invalid or expired');
  if (typeof p.client_id !== 'string' || !p.client_id) throw new OAuthError('invalid_request', 'client_id is required');
  if (typeof p.redirect_uri !== 'string' || !p.redirect_uri) throw new OAuthError('invalid_request', 'redirect_uri is required');
  if (p.client_id !== row.client_id) throw new OAuthError('invalid_grant', 'code was issued to another client');
  if (p.redirect_uri !== row.redirect_uri) throw new OAuthError('invalid_grant', 'redirect_uri does not match');
  if (pkceChallenge(p.code_verifier) !== row.code_challenge) throw new OAuthError('invalid_grant', 'PKCE verification failed');
  if (!userIsOwner(row.user_id)) throw new OAuthError('invalid_grant', 'user is no longer allowed');
  return issueTokens(row.client_id, row.user_id, row.resource, row.scope);
}

export function refreshTokens(p: { refresh_token?: unknown; client_id?: unknown }) {
  if (typeof p.refresh_token !== 'string') throw new OAuthError('invalid_request', 'refresh_token is required');
  if (typeof p.client_id !== 'string' || !p.client_id) throw new OAuthError('invalid_request', 'client_id is required');
  const row = db.prepare("SELECT * FROM oauth_tokens WHERE token_hash = ? AND kind = 'refresh'")
    .get(sha256(p.refresh_token)) as any;
  // Rotation: the old refresh token is spent whatever happens next.
  if (row) db.prepare('DELETE FROM oauth_tokens WHERE token_hash = ?').run(row.token_hash);
  if (!row || expired(row.expires_at)) throw new OAuthError('invalid_grant', 'refresh token is invalid or expired');
  if (p.client_id !== row.client_id) throw new OAuthError('invalid_grant', 'refresh token was issued to another client');
  if (!userIsOwner(row.user_id)) throw new OAuthError('invalid_grant', 'user is no longer allowed');
  return issueTokens(row.client_id, row.user_id, row.resource, row.scope);
}

/**
 * The user behind a live access token, or null. With `base`, a token issued for another
 * resource than this server's /mcp is refused too.
 */
export function verifyAccessToken(token: string, base?: string): { userId: string; clientId: string; scopes: string[] } | null {
  const row = db.prepare("SELECT client_id, user_id, resource, scope, expires_at FROM oauth_tokens WHERE token_hash = ? AND kind = 'access'")
    .get(sha256(token)) as { client_id: string; user_id: string; resource: string | null; scope: string | null; expires_at: string } | undefined;
  if (!row || expired(row.expires_at) || !userIsOwner(row.user_id)) return null;
  if (base !== undefined && row.resource && !resourceMatches(row.resource, base)) return null;
  return { userId: row.user_id, clientId: row.client_id, scopes: [...new Set([MCP_SCOPE, ...scopeList(row.scope)])] };
}

/** Cuts a connected client off: its registration and every token it holds. */
export function revokeClient(id: string): boolean {
  return db.prepare('DELETE FROM oauth_clients WHERE id = ?').run(id).changes > 0;
}

export function listClients() {
  return db.prepare(
    `SELECT c.id, c.name, c.created_at, c.last_used_at,
            (SELECT COUNT(*) FROM oauth_tokens t WHERE t.client_id = c.id AND t.kind = 'refresh') AS active_grants,
            (SELECT MAX(t.scope LIKE '%mcp:write%') FROM oauth_tokens t WHERE t.client_id = c.id) AS can_edit
     FROM oauth_clients c ORDER BY c.created_at`
  ).all();
}

// ---------- /mcp guard ----------

/**
 * X-API-Key keeps working exactly as before (Claude Desktop's bridge, Claude Code on the VM).
 * Otherwise a Bearer token from the flow above. With neither, a 401 that tells an MCP client
 * where to start signing in.
 */
export function requireMcpAuth(req: Request, res: Response, next: NextFunction) {
  // An API key reads only: the edits are for a connection the owner approved as such.
  if (typeof req.headers['x-api-key'] === 'string' && req.headers['x-api-key']) {
    req.mcpScopes = [MCP_SCOPE];
    return requireApiKey(req, res, next);
  }

  const header = req.headers.authorization;
  const bearer = typeof header === 'string' && /^Bearer\s+/i.test(header) ? header.replace(/^Bearer\s+/i, '').trim() : '';
  if (bearer && oauthEnabled()) {
    const who = verifyAccessToken(bearer, baseUrl(req));
    if (who) {
      req.apiKeyName = `oauth:${who.clientId}`;
      req.mcpScopes = who.scopes;
      return next();
    }
  }

  if (oauthEnabled()) {
    const meta = `${baseUrl(req)}/.well-known/oauth-protected-resource/mcp`;
    res.setHeader(
      'WWW-Authenticate',
      bearer ? `Bearer error="invalid_token", resource_metadata="${meta}"` : `Bearer resource_metadata="${meta}"`
    );
  }
  return res.status(401).json({ error: bearer ? 'invalid or expired token' : 'missing X-API-Key header or Bearer token' });
}

// ---------- the sign-in page ----------

const HTML_ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => HTML_ESCAPES[c]);

function page(title: string, body: string) {
  return `<!doctype html>
<html lang="he" dir="rtl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>${escapeHtml(title)}</title>
<style>
  body{font-family:system-ui,-apple-system,"Segoe UI",sans-serif;background:#f6f5fa;color:#1f2937;margin:0;display:flex;min-height:100vh;align-items:center;justify-content:center}
  main{background:#fff;border-radius:16px;box-shadow:0 4px 24px rgba(0,0,0,.06);padding:28px;max-width:380px;width:calc(100% - 32px)}
  h1{font-size:20px;margin:0 0 12px} p{line-height:1.5;margin:0 0 14px;color:#4b5563}
  label{display:block;font-size:14px;margin:10px 0 4px} input{width:100%;box-sizing:border-box;padding:10px;border:1px solid #d1d5db;border-radius:10px;font-size:16px}
  .row{display:flex;gap:10px;margin-top:18px} button{flex:1;padding:11px;border-radius:10px;border:0;font-size:16px;cursor:pointer}
  .primary{background:#4f46e5;color:#fff} .secondary{background:#eef2ff;color:#3730a3} .err{color:#b91c1c}
  code{direction:ltr;unicode-bidi:embed}
</style></head><body><main>${body}</main></body></html>`;
}

/**
 * Open authorization requests, keyed by a random id that the page's form carries. In memory, like
 * the login limiter: one process serves everything, and a restart only means signing in again.
 */
const pending = new Map<string, { request: AuthRequest; created: number }>();

function rememberPending(request: AuthRequest): string {
  const now = Date.now();
  for (const [k, v] of pending) if (now - v.created > PENDING_TTL_MS) pending.delete(k);
  // A Map keeps insertion order, so the first keys are the oldest.
  while (pending.size >= MAX_PENDING) pending.delete(pending.keys().next().value!);
  const id = base64url(randomBytes(24));
  pending.set(id, { request, created: now });
  return id;
}

function loginPage(pendingId: string, request: AuthRequest, error?: string) {
  return page('התחברות', `
    <h1>התחברות כדי לאשר גישה</h1>
    <p><b>${escapeHtml(request.clientName)}</b> מבקש גישת קריאה לנתונים. התחבר עם חשבון הבעלים.</p>
    ${error ? `<p class="err">${escapeHtml(error)}</p>` : ''}
    <form method="post" action="/oauth/authorize">
      <input type="hidden" name="pending" value="${escapeHtml(pendingId)}">
      <input type="hidden" name="action" value="login">
      <label for="email">אימייל</label><input id="email" name="email" type="email" autocomplete="username" required>
      <label for="password">סיסמה</label><input id="password" name="password" type="password" autocomplete="current-password" required>
      <div class="row"><button class="primary" type="submit">התחברות</button></div>
    </form>`);
}

function consentPage(pendingId: string, request: AuthRequest) {
  const host = new URL(request.redirectUri).host;
  return page('אישור גישה', `
    <h1>לאשר גישה?</h1>
    <p><b>${escapeHtml(request.clientName)}</b> יוכל לקרוא את נתוני העסק והלהקה: הופעות, הכנסות, הוצאות, צוות וקמפיינים.</p>
    <p>בקריאה ועריכה הוא יוכל גם לעשות את השינויים האלה, אחד בכל פעם: לסמן רשומה בלוח ההופעות שהיא לא הופעה (וגם לבטל את הסימון), לעדכן סכום הכנסה, סטטוס תשלום או שורת עלות של הופעה, ולהחליף איש צוות בהופעה. שום דבר אחר לא ניתן לשינוי, ושום דבר לא נמחק.</p>
    <p>אחרי האישור תחזור אל <code>${escapeHtml(host)}</code>.</p>
    <form method="post" action="/oauth/authorize">
      <input type="hidden" name="pending" value="${escapeHtml(pendingId)}">
      <div class="row">
        <button class="primary" type="submit" name="action" value="approve">קריאה בלבד</button>
        <button class="secondary" type="submit" name="action" value="approve_write">קריאה ועריכה</button>
        <button class="secondary" type="submit" name="action" value="deny">ביטול</button>
      </div>
    </form>`);
}

/**
 * A per-IP limit for the endpoints anyone can call without signing in, so a script cannot fill
 * the client table or the pending map. Generous for a person connecting Claude a few times.
 */
const openEndpointHits = new Map<string, { count: number; first: number }>();
export function openEndpointRateLimit(req: Request, res: Response, next: NextFunction) {
  const now = Date.now();
  if (openEndpointHits.size > 1000) {
    for (const [k, v] of openEndpointHits) if (now - v.first > OPEN_ENDPOINT_WINDOW_MS) openEndpointHits.delete(k);
  }
  const key = clientIp(req);
  const entry = openEndpointHits.get(key);
  if (!entry || now - entry.first > OPEN_ENDPOINT_WINDOW_MS) {
    openEndpointHits.set(key, { count: 1, first: now });
    return next();
  }
  if (++entry.count > OPEN_ENDPOINT_MAX) {
    res.setHeader('Retry-After', String(Math.ceil((OPEN_ENDPOINT_WINDOW_MS - (now - entry.first)) / 1000)));
    return res.status(429).json({ error: 'slow_down', error_description: 'too many requests, try again in a few minutes' });
  }
  next();
}

const errorPage = (message: string) => page('שגיאה', `<h1>לא ניתן להמשיך</h1><p class="err">${escapeHtml(message)}</p>`);

function redirectWith(res: Response, redirectUri: string, params: Record<string, string | undefined>, issuer: string) {
  const url = new URL(redirectUri);
  for (const [k, v] of Object.entries(params)) if (v !== undefined) url.searchParams.set(k, v);
  url.searchParams.set('iss', issuer);
  res.redirect(302, url.toString());
}

// ---------- routes ----------

export const mcpOAuthRouter = Router();

// Only these paths: the router is mounted at the app's root, and a bare use() would catch every request.
mcpOAuthRouter.use(['/.well-known/oauth-protected-resource', '/.well-known/oauth-authorization-server', '/oauth'], (_req, res, next) => {
  if (!oauthEnabled()) return res.status(404).json({ error: 'OAuth is switched off (MCP_OAUTH=off)' });
  next();
});

const protectedResource = (req: Request, res: Response) => {
  const base = baseUrl(req);
  res.json({
    resource: `${base}/mcp`,
    authorization_servers: [base],
    scopes_supported: ALL_SCOPES,
    bearer_methods_supported: ['header'],
    resource_name: 'Account Manager',
  });
};
mcpOAuthRouter.get('/.well-known/oauth-protected-resource', protectedResource);
mcpOAuthRouter.get('/.well-known/oauth-protected-resource/mcp', protectedResource);

const authServerMetadata = (req: Request, res: Response) => {
  const base = baseUrl(req);
  res.json({
    issuer: base,
    authorization_endpoint: `${base}/oauth/authorize`,
    token_endpoint: `${base}/oauth/token`,
    registration_endpoint: `${base}/oauth/register`,
    scopes_supported: ALL_SCOPES,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    token_endpoint_auth_methods_supported: ['none'],
    code_challenge_methods_supported: ['S256'],
  });
};
mcpOAuthRouter.get('/.well-known/oauth-authorization-server', authServerMetadata);
mcpOAuthRouter.get('/.well-known/oauth-authorization-server/mcp', authServerMetadata);

const noStore = (res: Response) => res.set({ 'Cache-Control': 'no-store', Pragma: 'no-cache' });

function sendOAuthError(res: Response, err: unknown) {
  if (err instanceof OAuthError) return res.status(err.status).json({ error: err.code, error_description: err.message });
  console.error('[oauth] unexpected error:', err);
  return res.status(500).json({ error: 'server_error' });
}

mcpOAuthRouter.post('/oauth/register', openEndpointRateLimit, (req, res) => {
  noStore(res);
  try {
    res.status(201).json(registerClient(req.body));
  } catch (err) {
    sendOAuthError(res, err);
  }
});

mcpOAuthRouter.get('/oauth/authorize', openEndpointRateLimit, (req, res) => {
  res.set({ 'X-Robots-Tag': 'noindex, nofollow', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY' });
  noStore(res);
  let request: AuthRequest;
  try {
    request = validateAuthRequest(req.query as Record<string, unknown>, baseUrl(req));
  } catch (err) {
    const e = err as OAuthError & { redirect?: boolean };
    if (e.redirect === false || !(e instanceof OAuthError)) return res.status(400).send(errorPage(e.message));
    const client = getClient(req.query.client_id);
    const redirectUri = String(req.query.redirect_uri);
    if (client && clientRedirects(client).includes(redirectUri)) {
      return redirectWith(res, redirectUri, {
        error: e.code, error_description: e.message,
        state: typeof req.query.state === 'string' ? req.query.state : undefined,
      }, baseUrl(req));
    }
    return res.status(400).send(errorPage(e.message));
  }
  const id = rememberPending(request);
  if (req.user?.role === 'owner') return res.send(consentPage(id, request));
  if (req.user) return res.status(403).send(errorPage('רק בעל החשבון יכול לאשר גישה.'));
  return res.send(loginPage(id, request));
});

mcpOAuthRouter.post(
  '/oauth/authorize',
  express.urlencoded({ extended: false }),
  (req, res, next) => (req.body?.action === 'login' ? loginRateLimit(req, res, next) : next()),
  (req, res) => {
    res.set({ 'X-Robots-Tag': 'noindex, nofollow', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY' });
    noStore(res);
    const id = typeof req.body?.pending === 'string' ? req.body.pending : '';
    const entry = pending.get(id);
    if (!entry || Date.now() - entry.created > PENDING_TTL_MS) {
      pending.delete(id);
      return res.status(400).send(errorPage('הבקשה פגה. חזור ל-Claude ונסה שוב.'));
    }
    const { request } = entry;
    const action = req.body?.action;

    if (action === 'login') {
      const user = login(String(req.body.email || ''), String(req.body.password || ''));
      if (!user) return res.status(401).send(loginPage(id, request, 'אימייל או סיסמה שגויים.'));
      clearLoginAttempts(req);
      if (user.role !== 'owner') return res.status(403).send(errorPage('רק בעל החשבון יכול לאשר גישה.'));
      createSession(res, user.id);
      return res.send(consentPage(id, request));
    }

    if (req.user?.role !== 'owner') return res.status(401).send(loginPage(id, request));
    pending.delete(id);

    if (action === 'deny') {
      return redirectWith(res, request.redirectUri, { error: 'access_denied', state: request.state }, baseUrl(req));
    }
    if (action === 'approve' || action === 'approve_write') {
      const code = issueCode(request, req.user!.id, action === 'approve_write');
      return redirectWith(res, request.redirectUri, { code, state: request.state }, baseUrl(req));
    }
    return res.status(400).send(errorPage('פעולה לא מוכרת.'));
  }
);

mcpOAuthRouter.post('/oauth/token', express.urlencoded({ extended: false }), (req, res) => {
  noStore(res);
  try {
    const body = req.body ?? {};
    if (body.grant_type === 'authorization_code') return res.json(exchangeCode(body));
    if (body.grant_type === 'refresh_token') return res.json(refreshTokens(body));
    throw new OAuthError('unsupported_grant_type', 'grant_type must be authorization_code or refresh_token');
  } catch (err) {
    sendOAuthError(res, err);
  }
});

/** Owner-only: which Claude connections exist, and cutting one off. Mounted under /api. */
export const mcpOAuthAdminRouter = Router();
mcpOAuthAdminRouter.get('/mcp-oauth/clients', requireOwner, (_req, res) => res.json(listClients()));
mcpOAuthAdminRouter.delete('/mcp-oauth/clients/:id', requireOwner, (req, res) => {
  if (!revokeClient(req.params.id)) return res.status(404).json({ error: 'not found' });
  res.json({ ok: true });
});
