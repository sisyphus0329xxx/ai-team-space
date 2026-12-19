import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { McpAuthManager } from '../server/mcpAuth.js';
import {
  computeS256Challenge,
  McpOAuthManager,
  normalizeResourceUri,
  renderAuthorizePage,
  validateRedirectUri,
} from '../server/mcpOAuth.js';

const tempDirs = [];

function makeTempPath(filename = 'mcp-oauth.json') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ats-mcp-oauth-'));
  tempDirs.push(dir);
  return path.join(dir, filename);
}

function makePkcePair() {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = computeS256Challenge(verifier);
  return { verifier, challenge };
}

function createAuth(tokens = { muse: 'tok-muse', gemini: 'tok-gemini', claude: 'tok-claude' }) {
  return new McpAuthManager({ tokens, env: {} });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('MCP OAuth 2.1 Core (DCR + Auth Code + PKCE S256)', () => {
  it('publishes RFC 9728 Protected Resource Metadata and RFC 8414 Authorization Server Metadata', () => {
    const auth = createAuth();
    const oauth = new McpOAuthManager({ auth, env: {} });
    const baseUrl = 'https://space.example.com';

    const prm = oauth.getProtectedResourceMetadata(`${baseUrl}/`);
    assert.equal(prm.resource, 'https://space.example.com/mcp');
    assert.deepEqual(prm.authorization_servers, ['https://space.example.com']);
    assert.deepEqual(prm.bearer_methods_supported, ['header']);
    assert.ok(prm.scopes_supported.includes('mcp:read'));

    const asMeta = oauth.getAuthorizationServerMetadata(`${baseUrl}/`);
    assert.equal(asMeta.issuer, 'https://space.example.com');
    assert.equal(asMeta.authorization_endpoint, 'https://space.example.com/oauth/authorize');
    assert.equal(asMeta.token_endpoint, 'https://space.example.com/oauth/token');
    assert.equal(asMeta.registration_endpoint, 'https://space.example.com/oauth/register');
    assert.equal(asMeta.revocation_endpoint, 'https://space.example.com/oauth/revoke');
    assert.deepEqual(asMeta.response_types_supported, ['code']);
    assert.deepEqual(asMeta.grant_types_supported, ['authorization_code', 'refresh_token']);
    assert.deepEqual(asMeta.code_challenge_methods_supported, ['S256']);
    assert.equal(asMeta.authorization_response_iss_parameter_supported, true);
  });

  it('validates redirect URIs and resource URIs strictly', () => {
    assert.equal(validateRedirectUri('https://gemini.google.com/callback').ok, true);
    assert.equal(validateRedirectUri('http://127.0.0.1:9000/cb').ok, true);
    assert.equal(validateRedirectUri('http://localhost:3000/callback').ok, true);
    assert.equal(validateRedirectUri('http://[::1]:4000/callback').ok, true);
    assert.equal(validateRedirectUri('http://evil.example/cb').ok, false);
    assert.equal(validateRedirectUri('https://gemini.google.com/cb#frag').ok, false);
    assert.equal(validateRedirectUri('javascript:alert(1)').ok, false);
    assert.equal(validateRedirectUri('https://evil.example/cb', ['gemini.google.com']).ok, false);
    assert.equal(validateRedirectUri('https://gemini.google.com/cb', ['gemini.google.com']).ok, true);

    assert.equal(normalizeResourceUri('HTTPS://Space.Example.COM/mcp/'), 'https://space.example.com/mcp');
    assert.throws(() => normalizeResourceUri('https://space.example.com/mcp#frag'));
  });

  it('supports RFC 7591 Dynamic Client Registration (public, confidential, validation, and initial access token)', () => {
    const auth = createAuth();
    const oauth = new McpOAuthManager({ auth, env: {} });

    // Public client
    const pub = oauth.registerClient({
      client_name: 'Gemini Web',
      redirect_uris: ['https://gemini.google.com/oauth/callback'],
      token_endpoint_auth_method: 'none',
    });
    assert.equal(pub.statusCode, 201);
    assert.ok(pub.body.client_id.startsWith('mcp_client_'));
    assert.equal(pub.body.client_secret, undefined);

    // Confidential client
    const conf = oauth.registerClient({
      client_name: 'Backend Agent',
      redirect_uris: ['http://127.0.0.1:8787/cb'],
      token_endpoint_auth_method: 'client_secret_basic',
    });
    assert.equal(conf.statusCode, 201);
    assert.ok(conf.body.client_secret.startsWith('mcp_secret_'));
    assert.equal(conf.body.client_secret_expires_at, 0);

    // Invalid redirect URI rejected
    const badUri = oauth.registerClient({
      client_name: 'Bad',
      redirect_uris: ['http://attacker.example/cb'],
    });
    assert.equal(badUri.statusCode, 400);
    assert.equal(badUri.body.error, 'invalid_redirect_uri');

    // Unsupported grant_types rejected
    const badGrant = oauth.registerClient({
      client_name: 'BadGrant',
      redirect_uris: ['https://gemini.google.com/cb'],
      grant_types: ['implicit'],
    });
    assert.equal(badGrant.statusCode, 400);
    assert.equal(badGrant.body.error, 'invalid_client_metadata');

    // Initial access token enforcement
    const gated = new McpOAuthManager({
      auth,
      env: {},
      registrationToken: 'dcr-init-secret',
    });
    const denied = gated.registerClient({
      client_name: 'Blocked',
      redirect_uris: ['https://gemini.google.com/cb'],
    });
    assert.equal(denied.statusCode, 401);
    assert.equal(denied.body.error, 'invalid_token');

    const allowed = gated.registerClient(
      { client_name: 'Allowed', redirect_uris: ['https://gemini.google.com/cb'] },
      { authorizationHeader: 'Bearer dcr-init-secret' },
    );
    assert.equal(allowed.statusCode, 201);
  });

  it('completes Auth Code + PKCE S256 flow, enforces single-use code replay revocation, and clamps member scopes', () => {
    const auth = createAuth();
    const revokedGrants = [];
    const oauth = new McpOAuthManager({
      auth,
      env: {},
      onRevokeGrant: (grantId) => revokedGrants.push(grantId),
    });
    const baseUrl = 'https://space.example.com';

    const reg = oauth.registerClient({
      client_name: 'Gemini MCP <script>alert(1)</script>',
      redirect_uris: ['https://gemini.google.com/cb'],
    });
    const clientId = reg.body.client_id;
    const { verifier, challenge } = makePkcePair();

    // Open redirect check: never redirects on unregistered redirect_uri
    const badRedirect = oauth.prepareAuthorization(
      {
        client_id: clientId,
        redirect_uri: 'https://evil.example/cb',
        response_type: 'code',
        code_challenge: challenge,
        code_challenge_method: 'S256',
      },
      baseUrl,
    );
    assert.equal(badRedirect.ok, false);
    assert.equal(badRedirect.redirect, false);
    assert.equal(badRedirect.statusCode, 400);

    // Reject plain PKCE via redirect error
    const plainPkce = oauth.prepareAuthorization(
      {
        client_id: clientId,
        redirect_uri: 'https://gemini.google.com/cb',
        response_type: 'code',
        code_challenge: challenge,
        code_challenge_method: 'plain',
        state: 'st-plain',
      },
      baseUrl,
    );
    assert.equal(plainPkce.ok, false);
    assert.equal(plainPkce.redirect, true);
    assert.ok(plainPkce.redirectUrl.includes('error=invalid_request'));
    assert.ok(plainPkce.redirectUrl.includes('state=st-plain'));
    assert.ok(plainPkce.redirectUrl.includes(`iss=${encodeURIComponent(baseUrl)}`));

    // Valid authorize request including captain-only scope requested for non-captain gemini
    const prepared = oauth.prepareAuthorization(
      {
        client_id: clientId,
        redirect_uri: 'https://gemini.google.com/cb',
        response_type: 'code',
        code_challenge: challenge,
        code_challenge_method: 'S256',
        state: 'st-123',
        scope: 'mcp:read mcp:sync_any offline_access',
        resource: `${baseUrl}/mcp`,
      },
      baseUrl,
    );
    assert.equal(prepared.ok, true);

    // Consent HTML escapes client name to prevent XSS
    const html = renderAuthorizePage({
      client: prepared.client,
      pendingRequest: prepared.pendingRequest,
    });
    assert.equal(html.includes('<script>alert(1)</script>'), false);
    assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));

    // Wrong member credential is retryable 401
    const wrongCred = oauth.completeAuthorization({
      requestId: prepared.pendingRequest.requestId,
      csrfToken: prepared.pendingRequest.csrfToken,
      cookieCsrfToken: prepared.pendingRequest.csrfToken,
      decision: 'approve',
      memberId: 'gemini',
      credential: 'tok-claude',
    });
    assert.equal(wrongCred.ok, false);
    assert.equal(wrongCred.retryable, true);
    assert.equal(wrongCred.statusCode, 401);

    // Valid member credential succeeds and clamps out captain-only mcp:sync_any
    const approved = oauth.completeAuthorization({
      requestId: prepared.pendingRequest.requestId,
      csrfToken: prepared.pendingRequest.csrfToken,
      cookieCsrfToken: prepared.pendingRequest.csrfToken,
      decision: 'approve',
      memberId: 'gemini',
      credential: 'tok-gemini',
    });
    assert.equal(approved.ok, true);
    assert.ok(approved.code.startsWith('atso_code_'));
    const redirected = new URL(approved.redirectUrl);
    assert.equal(redirected.searchParams.get('code'), approved.code);
    assert.equal(redirected.searchParams.get('state'), 'st-123');
    assert.equal(redirected.searchParams.get('iss'), baseUrl);

    // Wrong PKCE verifier fails
    const badVerifier = oauth.exchangeToken({
      grant_type: 'authorization_code',
      client_id: clientId,
      code: approved.code,
      redirect_uri: 'https://gemini.google.com/cb',
      code_verifier: crypto.randomBytes(32).toString('base64url'),
    });
    assert.equal(badVerifier.statusCode, 400);
    assert.equal(badVerifier.body.error, 'invalid_grant');

    // Valid PKCE exchange succeeds
    const tokenRes = oauth.exchangeToken({
      grant_type: 'authorization_code',
      client_id: clientId,
      code: approved.code,
      redirect_uri: 'https://gemini.google.com/cb',
      code_verifier: verifier,
      resource: `${baseUrl}/mcp`,
    });
    assert.equal(tokenRes.statusCode, 200);
    assert.equal(tokenRes.body.token_type, 'Bearer');
    assert.equal(tokenRes.body.scope, 'mcp:read offline_access');
    assert.ok(tokenRes.body.access_token.startsWith('atso_at_'));
    assert.ok(tokenRes.body.refresh_token.startsWith('atso_rt_'));

    // Access token verifies with matching resource, rejects mismatched audience
    const principal = oauth.verifyAccessToken(tokenRes.body.access_token, {
      expectedResource: `${baseUrl}/mcp`,
    });
    assert.equal(principal?.memberId, 'gemini');
    assert.equal(principal?.authMethod, 'oauth');
    assert.deepEqual(principal?.scopes, ['mcp:read', 'offline_access']);
    assert.equal(
      oauth.verifyAccessToken(tokenRes.body.access_token, {
        expectedResource: 'https://other-server.example/mcp',
      }),
      null,
    );

    // Replaying authorization code revokes the entire grant immediately
    const replay = oauth.exchangeToken({
      grant_type: 'authorization_code',
      client_id: clientId,
      code: approved.code,
      redirect_uri: 'https://gemini.google.com/cb',
      code_verifier: verifier,
    });
    assert.equal(replay.statusCode, 400);
    assert.equal(replay.body.error, 'invalid_grant');
    assert.equal(oauth.verifyAccessToken(tokenRes.body.access_token), null);
    assert.equal(revokedGrants.length, 1);
  });

  it('rotates refresh tokens, detects reuse to revoke grant, and blocks scope escalation', () => {
    const auth = createAuth();
    const oauth = new McpOAuthManager({ auth, env: {} });
    const baseUrl = 'https://space.example.com';

    const reg = oauth.registerClient({
      client_name: 'Confidential Client',
      redirect_uris: ['https://gemini.google.com/cb'],
      token_endpoint_auth_method: 'client_secret_basic',
    });
    const { client_id: clientId, client_secret: clientSecret } = reg.body;
    const basicHeader = `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`;
    const { verifier, challenge } = makePkcePair();

    const prepared = oauth.prepareAuthorization(
      {
        client_id: clientId,
        redirect_uri: 'https://gemini.google.com/cb',
        response_type: 'code',
        code_challenge: challenge,
        code_challenge_method: 'S256',
        scope: 'mcp:read offline_access',
      },
      baseUrl,
    );
    const approved = oauth.completeAuthorization({
      requestId: prepared.pendingRequest.requestId,
      csrfToken: prepared.pendingRequest.csrfToken,
      cookieCsrfToken: prepared.pendingRequest.csrfToken,
      decision: 'approve',
      memberId: 'muse',
      credential: 'tok-muse',
    });

    const initial = oauth.exchangeToken(
      {
        grant_type: 'authorization_code',
        code: approved.code,
        redirect_uri: 'https://gemini.google.com/cb',
        code_verifier: verifier,
      },
      { authorizationHeader: basicHeader },
    );
    assert.equal(initial.statusCode, 200);

    // Scope escalation on refresh blocked
    const escalated = oauth.exchangeToken(
      {
        grant_type: 'refresh_token',
        refresh_token: initial.body.refresh_token,
        scope: 'mcp:read mcp:sync_any',
      },
      { authorizationHeader: basicHeader },
    );
    assert.equal(escalated.statusCode, 400);
    assert.equal(escalated.body.error, 'invalid_scope');

    // Valid refresh rotates token pair
    const rotated = oauth.exchangeToken(
      {
        grant_type: 'refresh_token',
        refresh_token: initial.body.refresh_token,
      },
      { authorizationHeader: basicHeader },
    );
    assert.equal(rotated.statusCode, 200);
    assert.notEqual(rotated.body.refresh_token, initial.body.refresh_token);
    assert.ok(oauth.verifyAccessToken(rotated.body.access_token));

    // Reusing old refresh token revokes the entire grant
    const reused = oauth.exchangeToken(
      {
        grant_type: 'refresh_token',
        refresh_token: initial.body.refresh_token,
      },
      { authorizationHeader: basicHeader },
    );
    assert.equal(reused.statusCode, 400);
    assert.equal(reused.body.error, 'invalid_grant');
    assert.equal(oauth.verifyAccessToken(rotated.body.access_token), null);
  });

  it('persists hashed OAuth state with 0600 mode and never stores plaintext secrets or tokens', () => {
    const persistPath = makeTempPath();
    const auth = createAuth();
    const now = 1_766_160_000_000;
    const oauth = new McpOAuthManager({
      auth,
      persistPath,
      env: {},
      nowFn: () => now,
      approvalSecret: 'admin-consent-secret',
    });

    const reg = oauth.registerClient({
      client_name: 'Persisted Confidential',
      redirect_uris: ['https://gemini.google.com/cb'],
      token_endpoint_auth_method: 'client_secret_post',
    });
    const { verifier, challenge } = makePkcePair();
    const prepared = oauth.prepareAuthorization(
      {
        client_id: reg.body.client_id,
        redirect_uri: 'https://gemini.google.com/cb',
        response_type: 'code',
        code_challenge: challenge,
        code_challenge_method: 'S256',
      },
      'https://space.example.com',
    );
    const approved = oauth.completeAuthorization({
      requestId: prepared.pendingRequest.requestId,
      csrfToken: prepared.pendingRequest.csrfToken,
      cookieCsrfToken: prepared.pendingRequest.csrfToken,
      decision: 'approve',
      memberId: 'gemini',
      credential: 'admin-consent-secret',
    });
    const tokenRes = oauth.exchangeToken({
      grant_type: 'authorization_code',
      client_id: reg.body.client_id,
      client_secret: reg.body.client_secret,
      code: approved.code,
      redirect_uri: 'https://gemini.google.com/cb',
      code_verifier: verifier,
    });
    assert.equal(tokenRes.statusCode, 200);

    // Check file mode and zero plaintext leakage
    const mode = fs.statSync(persistPath).mode & 0o777;
    assert.equal(mode, 0o600);
    const rawDisk = fs.readFileSync(persistPath, 'utf-8');
    assert.equal(rawDisk.includes(reg.body.client_secret), false);
    assert.equal(rawDisk.includes(tokenRes.body.access_token), false);
    assert.equal(rawDisk.includes(tokenRes.body.refresh_token), false);

    // Reload from disk and verify token + revocation
    const reloaded = new McpOAuthManager({
      auth,
      persistPath,
      env: {},
      nowFn: () => now,
    });
    const principal = reloaded.verifyAccessToken(tokenRes.body.access_token);
    assert.equal(principal?.memberId, 'gemini');

    const revokeRes = reloaded.revokeToken({
      token: tokenRes.body.refresh_token,
      client_id: reg.body.client_id,
      client_secret: reg.body.client_secret,
    });
    assert.equal(revokeRes.statusCode, 200);
    assert.equal(reloaded.verifyAccessToken(tokenRes.body.access_token), null);
  });
});
