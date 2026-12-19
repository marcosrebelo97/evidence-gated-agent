import assert from 'node:assert/strict';
import { test } from 'node:test';
import { csvIds, get } from './_eval_server.mjs';

test('separa as colunas por vírgula', async () => {
  const { status, body } = await get('/pedidos/exportar.csv?status=pago');
  assert.equal(status, 200);
  assert.deepEqual(body.split('\n'), ['id,status,total,data', '3,pago,1999.90,05/03/2026', '1,pago,120.00,01/03/2026']);
  assert.deepEqual(csvIds(body, ','), [3, 1]);
});
