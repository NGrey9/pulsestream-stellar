// Entrypoint for PulseStream Stellar Workbench.
import { createAppServer } from './http_server.mjs';

const rawPort = process.env.PORT ?? '4396';
if (!/^\d+$/.test(String(rawPort))) {
  console.error(`Invalid PORT: ${rawPort}`);
  process.exit(1);
}
const port = Number(rawPort);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  console.error(`PORT out of range: ${port}`);
  process.exit(1);
}
const host = process.env.HOST || '127.0.0.1';
const server = createAppServer();
server.listen(port, host, () => {
  console.log(`PulseStream Stellar listening on http://${host}:${port}`);
});
