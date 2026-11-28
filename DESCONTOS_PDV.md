# Descontos no PDV

Duas modalidades, **mutuamente exclusivas** por venda:

| Modalidade | `vendas.desconto_modo` | O que é |
|---|---|---|
| Sem desconto | `NONE` | padrão (e o de todas as vendas antigas) |
| Por produto | `ITEM` | desconto **por unidade** em uma ou mais linhas (R$ ou %) |
| No total | `SALE` | desconto sobre o subtotal da venda (R$ ou %) |

A modalidade nunca é "escolhida": é **derivada** do que existe na venda. Se houver os dois tipos, a venda é inválida.

## Cálculo (`lib/vendas/desconto.ts`, usado por PDV, fila offline e servidor)
Tudo em **inteiros** (centavos / milésimos / pontos-base), arredondamento meio-para-cima em centavos:
- desconto por unidade: valor fixo ou `round(preço × % / 100)`; nunca maior que o preço;
- total da linha: `round((preço − desconto) × quantidade)`;
- desconto no total: valor fixo (preservado enquanto ≤ subtotal; se o subtotal cair abaixo, **pede correção**) ou % recalculado sobre o subtotal atual;
- percentual entre 0 e 100, até 2 casas; total final precisa ser > 0 quando há desconto (não há como pagar R$ 0,00).

## Servidor (a fonte da verdade)
`validarEstruturaVenda` recalcula tudo a partir de preço ORIGINAL × quantidade × descontos informados. O total enviado é só conferido
(`total_incoerente`). Combinação das duas modalidades, desconto malformado/acima do limite, total zerado e `desconto_modo`
incoerente são **bloqueantes**: a venda não é gravada, fica **retida** em `vendas_revisao` (nada se perde em silêncio) e o
administrador só pode rejeitá-la. `gravarVendaNaTransacao` repete o cálculo (barreira final, vale para chamada direta).
O preço original de cada item continua conferido com o cadastro (o desconto nunca é embutido no preço).

## Banco (`20260108000000_descontos_pdv`, aditiva)
- `vendas`: `desconto_modo`, `desconto_tipo`, `desconto_informado` (só SALE), `subtotal`; `desconto` (já existia) = desconto efetivo total.
- `itens_venda`: `preco_unitario` = preço **cobrado** (por isso todos os relatórios que somam `preco_unitario × quantidade` já estão corretos),
  `preco_original` (snapshot do cadastro), `desconto_unitario`, `desconto_tipo`, `desconto_informado`.
- CHECKs de coerência (`total = subtotal − desconto`, tipo só no SALE etc.); trigger recusa item com desconto em venda que não seja `ITEM`;
  trigger impede alterar os descontos de uma venda gravada.
- Vendas e itens antigos: `NONE`/`0`/`NULL` — continuam sendo exibidos como sempre. **Estoque**: a trigger de baixa usa só `quantidade`, intacta.

## Offline
Sem mudar a versão/estrutura do IndexedDB: campos **opcionais** em `vendas_locais`, `itens_venda_locais` e `carrinho_local`; o desconto no total
do carrinho fica em `configuracoes_local` (`carrinho_desconto_venda`). O payload da fila ganhou `desconto_modo`, `desconto_venda` e
`itens[].desconto` (opcionais: itens antigos da fila continuam válidos e são enviados como estavam). A fila é idempotente pelo id da venda.

## Responsável e auditoria
Reaproveita o existente: `vendas.funcionario_id` (PIN da venda), `vendas.usuario_id` (login), `vendas.dispositivo`, e os eventos
locais `desconto_aplicado` / `desconto_removido`. Não há limite/motivo por cargo (ver `PRODUCT_RULES.md` §2).
