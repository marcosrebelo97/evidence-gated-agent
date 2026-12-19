import assert from 'node:assert/strict';
import { test } from 'node:test';
import { get } from './_eval_server.mjs';

test('traz a coluna cliente logo depois do id', async () => {
  const { status, body } = await get('/pedidos/exportar.csv?status=pago');
  assert.equal(status, 200);
  assert.deepEqual(body.split('\n'), ['id;cliente;status;total;data', '3;Caio;pago;1999.90;05/03/2026', '1;Ana;pago;120.00;01/03/2026']);
});

test('escapa um nome com separador e aspas, sem quebrar as colunas', async () => {
  const { body } = await get('/pedidos/exportar.csv?status=enviado');
  assert.equal(body.split('\n')[1], '4;"Silva; ""Souza""";enviado;45.00;07/03/2026');
});
