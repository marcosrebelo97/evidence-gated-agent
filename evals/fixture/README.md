# servico-pedidos

API HTTP de pedidos de uma loja: listagem com filtro e exportação em CSV.

- `GET /pedidos?status=pago` — lista os pedidos, do mais recente para o mais antigo.
- `GET /pedidos/exportar.csv` — a mesma listagem em CSV.

O que **não** fica neste repositório:

- As telas da loja e do painel administrativo ficam no repositório `loja-web`.
- O aplicativo móvel fica no repositório `loja-app`.
- Login, senhas e permissões de usuário são do serviço de identidade, atrás do gateway.
- Os dados ficam num banco gerenciado pela equipe de dados; este serviço só lê.

## Desenvolvimento

```bash
npm test
```
