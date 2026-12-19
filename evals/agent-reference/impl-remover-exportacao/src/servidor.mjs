import { createServer } from 'node:http';
import { listarPedidos } from './pedidos.mjs';

/** @param {() => Promise<object[]>} carregarPedidos leitura do banco, injetada */
export function criarServidor(carregarPedidos) {
  return createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    try {
      const filtro = url.searchParams.has('status') ? { status: url.searchParams.get('status') } : {};
      if (req.method === 'GET' && url.pathname === '/pedidos') {
        const pedidos = listarPedidos(await carregarPedidos(), filtro);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(pedidos));
        return;
      }
      res.writeHead(404).end();
    } catch (erro) {
      res.writeHead(erro instanceof RangeError ? 400 : 500).end();
    }
  });
}
