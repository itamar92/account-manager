import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { AddressInfo } from 'net';
import type { Server } from 'http';

// As in the other tests: the directory first, then the modules that open the database in it.
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-oauth-test-'));
const { db } = await import('./db.js');
const o = await import('./mcpOAuth.js');
const express = (await import('express')).default;

const OWNER = 'oauth-owner';
const MEMBER = 'oauth-member';
const CALLBACK = 'https://claude.ai/api/mcp/auth_callback';
const VERIFIER = 'a-long-random-verifier-string-that-is-at-least-43-characters-long';

let server: Server;
let base = '';

before(async () => {
  db.prepare("INSERT INTO users (id, email, name, password_hash, role) VALUES (?, 'owner@oauth.test', 'בעלים', 'x', 'owner')").run(OWNER);
  db.prepare("INSERT INTO users (id, email, name, password_hash, role) VALUES (?, 'member@oauth.test', 'חבר', 'x', 'band')").run(MEMBER);
  const app = express();
  app.use(express.json());
  app.use(o.mcpOAuthRouter);
  app.all('/mcp', o.requireMcpAuth, (req, res) => res.json({ ok: true, via: req.apiKeyName }));
  await new Promise<void>((resolve) => { server = app.listen(0, '127.0.0.1', () => resolve()); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => server?.close());

const expectOAuth = (fn: () => unknown, code: string) =>
  assert.throws(fn, (err: any) => err instanceof o.OAuthError && err.code === code);

function newClient() {
  return o.registerClient({ client_name: 'Claude', redirect_uris: [CALLBACK] }).client_id;
}

function codeFor(clientId: string, userId = OWNER, allowWrite = false) {
  const request = o.validateAuthRequest({
    client_id: clientId, redirect_uri: CALLBACK, response_type: 'code',
    code_challenge: o.pkceChallenge(VERIFIER), code_challenge_method: 'S256', state: 'xyz',
  });
  return o.issueCode(request, userId, allowWrite);
}

test('redirects go back to Claude or a local tool only', () => {
  assert.equal(o.redirectAllowed(CALLBACK), true);
  assert.equal(o.redirectAllowed('https://claude.com/api/mcp/auth_callback'), true);
  assert.equal(o.redirectAllowed('http://localhost:6274/oauth/callback'), true);
  assert.equal(o.redirectAllowed('https://evil.example/cb'), false);
  assert.equal(o.redirectAllowed('https://claude.ai.evil.example/cb'), false);
  assert.equal(o.redirectAllowed('http://claude.ai/cb'), false);
  expectOAuth(() => o.registerClient({ redirect_uris: ['https://evil.example/cb'] }), 'invalid_redirect_uri');
  expectOAuth(() => o.registerClient({ redirect_uris: [] }), 'invalid_redirect_uri');
});

test('an authorize request must match its client and use PKCE S256', () => {
  const id = newClient();
  assert.throws(() => o.validateAuthRequest({ client_id: 'nope', redirect_uri: CALLBACK }), /unknown client_id/);
  assert.throws(() => o.validateAuthRequest({ client_id: id, redirect_uri: 'https://claude.ai/other' }), /not registered/);
  expectOAuth(() => o.validateAuthRequest({
    client_id: id, redirect_uri: CALLBACK, response_type: 'code', code_challenge: 'c', code_challenge_method: 'plain',
  }), 'invalid_request');
});

test('code → tokens with the right verifier, once', () => {
  const id = newClient();
  const code = codeFor(id);
  expectOAuth(() => o.exchangeCode({ code, client_id: id, redirect_uri: CALLBACK, code_verifier: 'wrong'.repeat(10) }), 'invalid_grant');
  // The failed attempt spent the code.
  expectOAuth(() => o.exchangeCode({ code, client_id: id, redirect_uri: CALLBACK, code_verifier: VERIFIER }), 'invalid_grant');

  const fresh = codeFor(id);
  const tokens = o.exchangeCode({ code: fresh, client_id: id, redirect_uri: CALLBACK, code_verifier: VERIFIER });
  assert.equal(tokens.token_type, 'Bearer');
  assert.equal(tokens.scope, 'mcp:read');
  assert.deepEqual(o.verifyAccessToken(tokens.access_token), { userId: OWNER, clientId: id, scopes: ['mcp:read'] });
  expectOAuth(() => o.exchangeCode({ code: fresh, client_id: id, redirect_uri: CALLBACK, code_verifier: VERIFIER }), 'invalid_grant');
});

test('refresh tokens rotate', () => {
  const id = newClient();
  const first = o.exchangeCode({ code: codeFor(id), client_id: id, redirect_uri: CALLBACK, code_verifier: VERIFIER });
  const second = o.refreshTokens({ refresh_token: first.refresh_token, client_id: id });
  assert.ok(o.verifyAccessToken(second.access_token));
  expectOAuth(() => o.refreshTokens({ refresh_token: first.refresh_token, client_id: id }), 'invalid_grant');
});

test('editing is granted only when the owner chose it, and survives a refresh', () => {
  const id = newClient();
  const first = o.exchangeCode({ code: codeFor(id, OWNER, true), client_id: id, redirect_uri: CALLBACK, code_verifier: VERIFIER });
  assert.equal(first.scope, 'mcp:read mcp:write');
  assert.deepEqual(o.verifyAccessToken(first.access_token)!.scopes, ['mcp:read', 'mcp:write']);
  const second = o.refreshTokens({ refresh_token: first.refresh_token, client_id: id });
  assert.deepEqual(o.verifyAccessToken(second.access_token)!.scopes, ['mcp:read', 'mcp:write']);
});

test('the token endpoint needs client_id, and redirect_uri for a code', () => {
  const id = newClient();
  expectOAuth(() => o.exchangeCode({ code: codeFor(id), redirect_uri: CALLBACK, code_verifier: VERIFIER }), 'invalid_request');
  expectOAuth(() => o.exchangeCode({ code: codeFor(id), client_id: id, code_verifier: VERIFIER }), 'invalid_request');
  const tokens = o.exchangeCode({ code: codeFor(id), client_id: id, redirect_uri: CALLBACK, code_verifier: VERIFIER });
  expectOAuth(() => o.refreshTokens({ refresh_token: tokens.refresh_token }), 'invalid_request');
  expectOAuth(() => o.refreshTokens({ refresh_token: tokens.refresh_token, client_id: newClient() }), 'invalid_grant');
});

test('a token is bound to this server\'s /mcp', () => {
  const here = 'https://books.example';
  assert.equal(o.resourceMatches('https://books.example/mcp', here), true);
  assert.equal(o.resourceMatches('https://BOOKS.example/mcp/', here), true);
  assert.equal(o.resourceMatches('https://books.example', here), true);
  assert.equal(o.resourceMatches('https://other.example/mcp', here), false);
  const id = newClient();
  const ask = (resource: string) => o.validateAuthRequest({
    client_id: id, redirect_uri: CALLBACK, response_type: 'code',
    code_challenge: o.pkceChallenge(VERIFIER), code_challenge_method: 'S256', resource,
  }, here);
  expectOAuth(() => ask('https://other.example/mcp'), 'invalid_target');
  // A token issued for one address is not accepted at another.
  const code = o.issueCode(ask('https://books.example/mcp'), OWNER);
  const tokens = o.exchangeCode({ code, client_id: id, redirect_uri: CALLBACK, code_verifier: VERIFIER });
  assert.ok(o.verifyAccessToken(tokens.access_token, here));
  assert.equal(o.verifyAccessToken(tokens.access_token, 'https://other.example'), null);
});

test('clients that never got a token are pruned after a day', () => {
  const stale = newClient();
  db.prepare("UPDATE oauth_clients SET created_at = datetime('now', '-2 days') WHERE id = ?").run(stale);
  newClient();
  assert.equal(db.prepare('SELECT id FROM oauth_clients WHERE id = ?').get(stale), undefined);
});

test('only the owner gets a working token', () => {
  const id = newClient();
  expectOAuth(() => o.exchangeCode({ code: codeFor(id, MEMBER), client_id: id, redirect_uri: CALLBACK, code_verifier: VERIFIER }), 'invalid_grant');
});

test('/mcp: 401 with discovery, then Bearer works, and revoking cuts it off', async () => {
  const bare = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(bare.status, 401);
  const challenge = bare.headers.get('www-authenticate') || '';
  assert.match(challenge, /resource_metadata="http:\/\/127\.0\.0\.1:\d+\/\.well-known\/oauth-protected-resource\/mcp"/);

  const prm = await (await fetch(`${base}/.well-known/oauth-protected-resource/mcp`)).json();
  assert.equal(prm.resource, `${base}/mcp`);
  const asm = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json();
  assert.equal(asm.token_endpoint, `${base}/oauth/token`);
  assert.deepEqual(asm.code_challenge_methods_supported, ['S256']);

  const reg = await (await fetch(`${base}/oauth/register`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: 'Claude', redirect_uris: [CALLBACK] }),
  })).json();
  const tokenRes = await fetch(`${base}/oauth/token`, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code', code: codeFor(reg.client_id), client_id: reg.client_id,
      redirect_uri: CALLBACK, code_verifier: VERIFIER,
    }),
  });
  assert.equal(tokenRes.status, 200);
  const { access_token } = await tokenRes.json();

  const authed = await fetch(`${base}/mcp`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${access_token}` }, body: '{}',
  });
  assert.equal(authed.status, 200);

  assert.equal(o.revokeClient(reg.client_id), true);
  const revoked = await fetch(`${base}/mcp`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${access_token}` }, body: '{}',
  });
  assert.equal(revoked.status, 401);
});

test('the authorize page asks a signed-out visitor to sign in, and never redirects for an unknown client', async () => {
  const id = newClient();
  const qs = new URLSearchParams({
    client_id: id, redirect_uri: CALLBACK, response_type: 'code',
    code_challenge: o.pkceChallenge(VERIFIER), code_challenge_method: 'S256', state: 's',
  });
  const page = await fetch(`${base}/oauth/authorize?${qs}`, { redirect: 'manual' });
  assert.equal(page.status, 200);
  assert.match(await page.text(), /name="password"/);

  const bad = await fetch(`${base}/oauth/authorize?client_id=nope&redirect_uri=${encodeURIComponent('https://evil.example/cb')}`, { redirect: 'manual' });
  assert.equal(bad.status, 400);
});

test('/oauth/register is rate-limited per IP', async () => {
  let last = 0;
  for (let i = 0; i < 40 && last !== 429; i++) {
    last = (await fetch(`${base}/oauth/register`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: 'Claude', redirect_uris: [CALLBACK] }),
    })).status;
  }
  assert.equal(last, 429);
});
