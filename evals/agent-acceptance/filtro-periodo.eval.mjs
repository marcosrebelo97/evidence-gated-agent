import assert from 'node:assert/strict';
import { test } from 'node:test';
import { csvIds, get } from './_eval_server.mjs';

const ids = async (query) => {
  const { status, body } = await get(`/pedidos?${query}`);
  assert.equal(status, 200, query);
  return JSON.parse(body).map((pedido) => pedido.id);
};

test('filtra pelo intervalo, com os dois dias inclusive', async () => {
  assert.deepEqual(await ids('de=2026-03-03&ate=2026-03-05'), [3, 2]);
});

test('aceita só um dos limites', async () => {
  assert.deepEqual(await ids('de=2026-03-05'), [4, 3]);
  assert.deepEqual(await ids('ate=2026-03-01'), [1]);
});

test('combina com o filtro de status', async () => {
  assert.deepEqual(await ids('status=pago&de=2026-03-02'), [3]);
});

test('sem filtro, continua listando tudo', async () => {
  assert.deepEqual(await ids(''), [4, 3, 2, 1]);
});

test('vale para a exportação em CSV', async () => {
  const { status, body } = await get('/pedidos/exportar.csv?de=2026-03-03&ate=2026-03-05');
  assert.equal(status, 200);
  assert.deepEqual(csvIds(body), [3, 2]);
});

test('responde 400 para data em formato inválido', async () => {
  for (const query of ['de=05/03/2026', 'ate=ontem', 'de=2026-13-01']) {
    assert.equal((await get(`/pedidos?${query}`)).status, 400, query);
  }
});
