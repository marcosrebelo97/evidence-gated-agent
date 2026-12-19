import assert from 'node:assert/strict';
import { test } from 'node:test';
import { exportarCsv } from '../src/exportar.mjs';
import { listarPedidos } from '../src/pedidos.mjs';

const pedidos = [
  { id: 1, cliente: 'Ana', status: 'pago', total: 120, criadoEm: '2026-03-01T10:00:00Z' },
  { id: 2, cliente: 'Bia', status: 'cancelado', total: 80.5, criadoEm: '2026-03-05T09:00:00Z' },
  { id: 3, cliente: 'Caio', status: 'pago', total: 1999.9, criadoEm: '2026-03-03T18:30:00Z' },
];

test('lista do mais recente para o mais antigo', () => {
  assert.deepEqual(listarPedidos(pedidos).map((p) => p.id), [2, 3, 1]);
});

test('filtra por status e recusa status desconhecido', () => {
  assert.deepEqual(listarPedidos(pedidos, { status: 'pago' }).map((p) => p.id), [3, 1]);
  assert.throws(() => listarPedidos(pedidos, { status: 'perdido' }), RangeError);
});

test('exporta CSV com cabeçalho', () => {
  assert.equal(exportarCsv(listarPedidos(pedidos, { status: 'pago' })), 'id;cliente;status;total;data\n3;Caio;pago;1999.90;03/03/2026\n1;Ana;pago;120.00;01/03/2026');
});
