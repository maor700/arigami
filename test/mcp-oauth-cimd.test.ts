import { expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { runInChild } from './_child.js';
import { tmpDir } from './_tmp.js';

test('CIMD uses the configured scope and rejects overprivileged grants', () => {
  const dir = tmpDir('arigami-cimd-');
  fs.mkdirSync(path.join(dir, 'user'));
  fs.writeFileSync(path.join(dir, 'user', 'mcp-catalog.json'), JSON.stringify([{
    slug: 'vendor',
    url: 'https://mcp.vendor.example/mcp',
    auth: 'oauth',
    oauthClientMetadata: true,
    oauthScope: 'vendor.read vendor.write offline_access',
  }]));
  const result = runInChild(`
    const grants = await import('./server/lib/mcp-grants.ts');
    const { mcpSpec } = await import('./server/mcp-catalog.ts');
    const { MCP_OAUTH_CALLBACK, MCP_OAUTH_CLIENT_METADATA, mcpOAuthClientMetadata } =
      await import('./server/lib/mcp-oauth-client.ts');
    const spec = mcpSpec('vendor');
    const origin = 'https://cockpit.example';
    const redirect = origin + MCP_OAUTH_CALLBACK;
    const clientMetadataUrl = spec.oauthClientMetadata ? origin + MCP_OAUTH_CLIENT_METADATA : undefined;
    const issuer = 'https://vendor.example';
    const resource = spec.url;
    const requestedScope = spec.oauthScope;
    const fullScope = requestedScope + ' vendor.unexpected';
    let returnedScope = fullScope;
    const fetchFn = async (input) => {
      const url = String(input);
      if (url.startsWith('https://mcp.vendor.example/.well-known/oauth-protected-resource')) {
        return Response.json({ resource, authorization_servers: [issuer], scopes_supported: fullScope.split(' ') });
      }
      if (url === issuer + '/.well-known/oauth-authorization-server') {
        return Response.json({
          issuer,
          authorization_endpoint: issuer + '/authorize',
          token_endpoint: issuer + '/token',
          response_types_supported: ['code'],
          code_challenge_methods_supported: ['S256'],
          client_id_metadata_document_supported: true,
        });
      }
      if (url === issuer + '/token') {
        return Response.json({ access_token: 'test-token', token_type: 'Bearer', scope: returnedScope });
      }
      throw new Error('Unexpected OAuth request: ' + url);
    };
    const start = () => grants.startLogin({ name: spec.slug, slug: spec.slug, owner: 'global', url: resource },
      redirect, { scope: requestedScope, clientMetadataUrl, fetchFn });
    const first = await start();
    if (!first.url) throw new Error(first.error);
    const params = new URL(first.url).searchParams;
    const rejected = await grants.finishLogin(params.get('state'), 'test-code', { fetchFn });
    const liveAfterRejection = grants.isLive(spec.slug);
    returnedScope = 'vendor.read vendor.write';
    const second = await start();
    if (!second.url) throw new Error(second.error);
    const allowed = await grants.finishLogin(new URL(second.url).searchParams.get('state'), 'test-code', { fetchFn });
    emit({
      scope: params.get('scope'),
      clientId: params.get('client_id'),
      redirect: params.get('redirect_uri'),
      publishedRedirect: mcpOAuthClientMetadata(redirect).redirect_uris[0],
      rejected: !rejected.ok && rejected.error.includes('outside the requested scopes'),
      liveAfterRejection,
      allowed: allowed.ok && grants.isLive(spec.slug),
    });
  `, { ARIGAMI_DIR: dir });
  expect(result).toEqual({
    ok: true,
    out: [{
      scope: 'vendor.read vendor.write offline_access',
      clientId: 'https://cockpit.example/__api/mcp-oauth/client-metadata.json',
      redirect: 'https://cockpit.example/__api/mcp-oauth/callback',
      publishedRedirect: 'https://cockpit.example/__api/mcp-oauth/callback',
      rejected: true,
      liveAfterRejection: false,
      allowed: true,
    }],
  });
});
