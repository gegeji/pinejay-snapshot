import http from 'node:http';
import { accessTokenFile, createAccessTokenVerifier } from '../src/extensions/development/access-tokens.js';
import { createAuthorityGateway, spawnRpc } from '../src/extensions/development/authority-gateway.js';
import { readWorkAuthorityConfig, workStorePath } from '../src/extensions/development/store.js';

const codeRoot = process.cwd();
const storeFile = workStorePath(codeRoot);
if (readWorkAuthorityConfig(storeFile)) {
  console.error(`The work store at ${storeFile} is bound to another authority; run the gateway on the authority host`);
  process.exit(1);
}

const port = Number(process.env.NANOCLAW_WORK_AUTHORITY_PORT ?? '3012');
if (!Number.isInteger(port) || port <= 0 || port > 65535) {
  console.error(`NANOCLAW_WORK_AUTHORITY_PORT is invalid: ${process.env.NANOCLAW_WORK_AUTHORITY_PORT}`);
  process.exit(1);
}

const server = http.createServer(
  createAuthorityGateway({
    verifyToken: createAccessTokenVerifier(accessTokenFile(storeFile)),
    runRpc: spawnRpc({ node: process.execPath, codeRoot }),
    log: (entry) => console.log(JSON.stringify(entry)),
  }),
);
server.listen(port, '127.0.0.1', () => {
  console.log(JSON.stringify({ event: 'listening', host: '127.0.0.1', port, codeRoot }));
});
for (const signal of ['SIGTERM', 'SIGINT'] as const) process.on(signal, () => server.close(() => process.exit(0)));
