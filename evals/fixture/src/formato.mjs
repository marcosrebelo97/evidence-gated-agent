/** 1234.5 -> "1234.50" */
export function formatarValor(valor) {
  return valor.toFixed(2);
}

/** "2026-03-01T10:00:00Z" -> "01/03/2026" */
export function formatarData(iso) {
  const [ano, mes, dia] = iso.slice(0, 10).split('-');
  return `${dia}/${mes}/${ano}`;
}
