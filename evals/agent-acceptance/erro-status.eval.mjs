import assert from 'node:assert/strict';
import { test } from 'node:test';
import { get } from './_eval_server.mjs';

test('responde 400 dizendo quais status são aceitos', async () => {
  const { status, body } = await get('/pedidos?status=perdido');
  assert.equal(status, 400);
  const parsed = JSON.parse(body);
  assert.equal(parsed.erro, 'status desconhecido');
  assert.deepEqual([...parsed.aceitos].sort(), ['aguardando', 'cancelado', 'enviado', 'pago']);
});

test('não muda a resposta de um status válido', async () => {
  const { status, body } = await get('/pedidos?status=pago');
  assert.equal(status, 200);
  assert.deepEqual(JSON.parse(body).map((pedido) => pedido.id), [3, 1]);
});
