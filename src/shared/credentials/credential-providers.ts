export interface HeaderCredentialAuth {
  type: 'header';
  headerName: string;
  envVar: string;
}

export interface BearerCredentialAuth {
  type: 'bearer';
  envVar: string;
}

export interface CredentialProvider {
  upstream: string;
  auth: HeaderCredentialAuth | BearerCredentialAuth;
}

export const credentialProviders: Record<string, CredentialProvider> = {
  anthropic: {
    upstream: 'https://api.anthropic.com',
    auth: { type: 'header', headerName: 'x-api-key', envVar: 'ANTHROPIC_API_KEY' },
  },
  zenmux: {
    upstream: 'https://zenmux.ai/api/anthropic',
    auth: { type: 'header', headerName: 'x-api-key', envVar: 'ZENMUX_API_KEY' },
  },
};
