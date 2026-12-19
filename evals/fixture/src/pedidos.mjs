export const STATUS = ['aguardando', 'pago', 'enviado', 'cancelado'];

/**
 * Filtra e ordena pedidos. O único filtro hoje é o de status.
 * @param {{ id: number, cliente: string, status: string, total: number, criadoEm: string }[]} pedidos
 * @param {{ status?: string }} filtro
 */
export function listarPedidos(pedidos, filtro = {}) {
  if (filtro.status !== undefined && !STATUS.includes(filtro.status)) {
    throw new RangeError(`status desconhecido: ${filtro.status}`);
  }
  return pedidos
    .filter((pedido) => filtro.status === undefined || pedido.status === filtro.status)
    .sort((a, b) => b.criadoEm.localeCompare(a.criadoEm));
}
