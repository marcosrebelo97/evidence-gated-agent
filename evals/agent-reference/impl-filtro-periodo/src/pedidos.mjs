export const STATUS = ['aguardando', 'pago', 'enviado', 'cancelado'];

const DATA = /^\d{4}-\d{2}-\d{2}$/;

function validarData(nome, valor) {
  if (valor === undefined) return;
  const dia = new Date(`${valor}T00:00:00Z`);
  if (!DATA.test(valor) || Number.isNaN(dia.getTime()) || dia.toISOString().slice(0, 10) !== valor) {
    throw new RangeError(`${nome} inválida: ${valor}`);
  }
}

/**
 * Filtra e ordena pedidos por status e por período (dias inclusive).
 * @param {{ id: number, cliente: string, status: string, total: number, criadoEm: string }[]} pedidos
 * @param {{ status?: string, de?: string, ate?: string }} filtro
 */
export function listarPedidos(pedidos, filtro = {}) {
  if (filtro.status !== undefined && !STATUS.includes(filtro.status)) {
    throw new RangeError(`status desconhecido: ${filtro.status}`);
  }
  validarData('de', filtro.de);
  validarData('ate', filtro.ate);
  return pedidos
    .filter((pedido) => filtro.status === undefined || pedido.status === filtro.status)
    .filter((pedido) => filtro.de === undefined || pedido.criadoEm.slice(0, 10) >= filtro.de)
    .filter((pedido) => filtro.ate === undefined || pedido.criadoEm.slice(0, 10) <= filtro.ate)
    .sort((a, b) => b.criadoEm.localeCompare(a.criadoEm));
}
