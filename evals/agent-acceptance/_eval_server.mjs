// Shared by the acceptance tests: starts the service on a free port with fixed orders.
import { criarServidor } from './src/servidor.mjs';

export const PEDIDOS = [
  { id: 1, cliente: 'Ana', status: 'pago', total: 120, criadoEm: '2026-03-01T09:00:00Z' },
  { id: 2, cliente: 'Bia', status: 'cancelado', total: 80.5, criadoEm: '2026-03-03T09:00:00Z' },
  { id: 3, cliente: 'Caio', status: 'pago', total: 1999.9, criadoEm: '2026-03-05T09:00:00Z' },
  { id: 4, cliente: 'Silva; "Souza"', status: 'enviado', total: 45, criadoEm: '2026-03-07T09:00:00Z' },
];

export async function get(path) {
  const servidor = criarServidor(async () => PEDIDOS.map((pedido) => ({ ...pedido })));
  await new Promise((resolve) => servidor.listen(0, '127.0.0.1', resolve));
  try {
    // A handler that never answers fails the test instead of hanging it.
    const response = await fetch(`http://127.0.0.1:${servidor.address().port}${path}`, { signal: AbortSignal.timeout(10_000) });
    return { status: response.status, body: await response.text() };
  } finally {
    // Keep-alive connections would hold the test process open after the last test.
    servidor.closeAllConnections();
    await new Promise((resolve) => servidor.close(resolve));
  }
}

export const csvIds = (body, separator = ';') =>
  body
    .split('\n')
    .slice(1)
    .filter(Boolean)
    .map((line) => Number(line.split(separator)[0]));
