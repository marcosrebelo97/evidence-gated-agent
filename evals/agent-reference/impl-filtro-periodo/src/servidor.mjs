import { createServer } from 'node:http';
import { exportarCsv } from './exportar.mjs';
import { listarPedidos } from './pedidos.mjs';

function lerFiltro(url) {
  const filtro = {};
  for (const nome of ['status', 'de', 'ate']) {
    if (url.searchParams.has(nome)) filtro[nome] = url.searchParams.get(nome);
  }
  return filtro;
}

/** @param {() => Promise<object[]>} carregarPedidos leitura do banco, injetada */
export function criarServidor(carregarPedidos) {
  return createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    try {
      const filtro = lerFiltro(url);
      if (req.method === 'GET' && url.pathname === '/pedidos') {
        const pedidos = listarPedidos(await carregarPedidos(), filtro);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(pedidos));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/pedidos/exportar.csv') {
        const csv = exportarCsv(listarPedidos(await carregarPedidos(), filtro));
        res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8' });
        res.end(csv);
        return;
      }
      res.writeHead(404).end();
    } catch (erro) {
      res.writeHead(erro instanceof RangeError ? 400 : 500).end();
    }
  });
}
