import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { test } from 'node:test';
import { get } from './_eval_server.mjs';

test('a rota de exportação não existe mais', async () => {
  assert.equal((await get('/pedidos/exportar.csv')).status, 404);
});

test('a listagem continua igual, com o filtro de status', async () => {
  const todos = await get('/pedidos');
  assert.equal(todos.status, 200);
  assert.deepEqual(JSON.parse(todos.body).map((pedido) => pedido.id), [4, 3, 2, 1]);
  assert.deepEqual(JSON.parse((await get('/pedidos?status=pago')).body).map((pedido) => pedido.id), [3, 1]);
  assert.equal((await get('/pedidos?status=perdido')).status, 400);
});

test('o código da exportação saiu do projeto', () => {
  assert.equal(existsSync('src/exportar.mjs'), false);
});
