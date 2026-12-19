import { formatarData, formatarValor } from './formato.mjs';

const COLUNAS = ['id', 'cliente', 'status', 'total', 'data'];

function campo(valor) {
  const texto = String(valor);
  return /[";\n]/.test(texto) ? `"${texto.replaceAll('"', '""')}"` : texto;
}

/** CSV separado por ponto e vírgula, com cabeçalho. */
export function exportarCsv(pedidos) {
  const linhas = pedidos.map((pedido) =>
    [pedido.id, pedido.cliente, pedido.status, formatarValor(pedido.total), formatarData(pedido.criadoEm)].map(campo).join(';'),
  );
  return [COLUNAS.join(';'), ...linhas].join('\n');
}
