export const MCP_OAUTH_CALLBACK = '/__api/mcp-oauth/callback';
export const MCP_OAUTH_CLIENT_METADATA = '/__api/mcp-oauth/client-metadata.json';

export function mcpOAuthClientMetadata(redirectUri: string) {
  return {
    client_name: 'Arigami',
    redirect_uris: [redirectUri],
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
  };
}
