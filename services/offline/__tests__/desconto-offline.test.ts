import { describe, it, expect, beforeEach, vi } from "vitest";
import { registrarVendaLocal, buscarItensDaVendaLocal } from "../vendas-local.service";
import { processarFilaSincronizacao } from "../worker-sincronizacao.service";
import {
  carregarCarrinhoLocal,
  carregarDescontoVendaLocal,
  salvarCarrinhoLocal,
  salvarDescontoVendaLocal,
  limparCarrinhoLocal,
} from "../carrinho-local.service";
import { getOfflineDB } from "../db";
import { prepararCaixaDeTeste } from "./caixa-fixture";
import { aplicarDescontoItem } from "@/lib/vendas/desconto";
import type { ItemCarrinho } from "@/lib/vendas/carrinho";
import type { PayloadVendaFila } from "@/lib/offline-sync/sincronizar-venda-action";

beforeEach(async () => {
  const db = getOfflineDB();
  await Promise.all([
    db.vendas_locais.clear(),
    db.itens_venda_locais.clear(),
    db.estoque_local.clear(),
    db.fila_sincronizacao.clear(),
    db.carrinho_local.clear(),
    db.auditoria_local.clear(),
    db.configuracoes_local.clear(),
  ]);
  await prepararCaixaDeTeste();
  await db.estoque_local.bulkPut([
    { produto_id: "cerveja", quantidade_atual: 50, estoque_minimo: 0, updated_at: "" },
    { produto_id: "coca", quantidade_atual: 50, estoque_minimo: 0, updated_at: "" },
  ]);
});

const base = (): ItemCarrinho[] => [
  { produto_id: "cerveja", nome: "Cerveja Antarctica 350 ml", preco_unitario: 5, quantidade: 3 },
  { produto_id: "coca", nome: "Coca-Cola 2 L", preco_unitario: 10, quantidade: 1 },
];

const dados = (extra: Record<string, unknown> = {}) => ({
  itens: base(),
  formaPagamento: "pix" as const,
  funcionarioId: "func-1",
  funcionarioNome: "Maria",
  ...extra,
});

async function payloadDaFila(vendaId: string): Promise<PayloadVendaFila> {
  const item = await getOfflineDB().fila_sincronizacao.get(vendaId);
  return JSON.parse(item!.payload);
}

describe("venda offline com desconto por produto", () => {
  it("grava itens com o desconto, o total final e a modalidade; o payload da fila leva tudo para o servidor", async () => {
    const r = aplicarDescontoItem(base(), null, "cerveja", { tipo: "valor", valor: 1 });
    if (!r.ok) throw new Error("falhou");
    const res = await registrarVendaLocal(dados({ itens: r.valor }));
    expect(res.sucesso).toBe(true);

    const db = getOfflineDB();
    const venda = await db.vendas_locais.get(res.vendaId!);
    expect(venda).toMatchObject({ total: 22, subtotal: 25, desconto_modo: "ITEM", desconto_total: 3, desconto_venda: null });

    const itens = await buscarItensDaVendaLocal(res.vendaId!);
    const cerveja = itens.find((i) => i.produto_id === "cerveja")!;
    expect(cerveja).toMatchObject({ preco_unitario: 5, desconto: { tipo: "valor", valor: 1 }, desconto_unitario: 1, preco_final: 4 });
    expect(itens.find((i) => i.produto_id === "coca")).toMatchObject({ preco_unitario: 10, desconto: null, desconto_unitario: 0 });

    const payload = await payloadDaFila(res.vendaId!);
    expect(payload).toMatchObject({ total: 22, desconto_modo: "ITEM", desconto_venda: null });
    expect(payload.itens[0]).toMatchObject({ produto_id: "cerveja", quantidade: 3, preco_unitario: 5, desconto: { tipo: "valor", valor: 1 } });
    expect(payload.pagamentos).toEqual([{ forma: "pix", valor_centavos: 2200 }]);
  });

  it("o estoque local baixa pela QUANTIDADE vendida (3), nunca pelo valor", async () => {
    const r = aplicarDescontoItem(base(), null, "cerveja", { tipo: "percentual", valor: 50 });
    if (!r.ok) throw new Error("falhou");
    await registrarVendaLocal(dados({ itens: r.valor }));
    const db = getOfflineDB();
    expect((await db.estoque_local.get("cerveja"))?.quantidade_atual).toBe(47);
    expect((await db.estoque_local.get("coca"))?.quantidade_atual).toBe(49);
  });
});

describe("venda offline com desconto no total", () => {
  it("grava o desconto geral sem mexer nos preços dos itens", async () => {
    const res = await registrarVendaLocal(dados({ descontoVenda: { tipo: "percentual", valor: 10 } }));
    expect(res.sucesso).toBe(true);
    const venda = await getOfflineDB().vendas_locais.get(res.vendaId!);
    expect(venda).toMatchObject({ total: 22.5, subtotal: 25, desconto_modo: "SALE", desconto_total: 2.5, desconto_venda: { tipo: "percentual", valor: 10 } });
    const itens = await buscarItensDaVendaLocal(res.vendaId!);
    expect(Object.fromEntries(itens.map((i) => [i.produto_id, i.preco_unitario]))).toEqual({ cerveja: 5, coca: 10 });
    expect(itens.every((i) => !i.desconto)).toBe(true);
    const payload = await payloadDaFila(res.vendaId!);
    expect(payload).toMatchObject({ total: 22.5, desconto_modo: "SALE", desconto_venda: { tipo: "percentual", valor: 10 } });
    expect(payload.pagamentos).toEqual([{ forma: "pix", valor_centavos: 2250 }]);
  });
});

describe("exclusividade offline", () => {
  it("recusa as duas modalidades juntas: nada é salvo, nada entra na fila, estoque intacto", async () => {
    const r = aplicarDescontoItem(base(), null, "cerveja", { tipo: "valor", valor: 1 });
    if (!r.ok) throw new Error("falhou");
    const res = await registrarVendaLocal(dados({ itens: r.valor, descontoVenda: { tipo: "valor", valor: 2 } }));
    expect(res.sucesso).toBe(false);
    expect(res.erro).toMatch(/não podem ser usados na mesma venda/);

    const db = getOfflineDB();
    expect(await db.vendas_locais.count()).toBe(0);
    expect(await db.itens_venda_locais.count()).toBe(0);
    expect(await db.fila_sincronizacao.count()).toBe(0);
    expect((await db.estoque_local.get("cerveja"))?.quantidade_atual).toBe(50);
  });

  it("recusa desconto acima do subtotal, mesmo vindo direto para o serviço", async () => {
    const res = await registrarVendaLocal(dados({ descontoVenda: { tipo: "valor", valor: 30 } }));
    expect(res.sucesso).toBe(false);
    expect(await getOfflineDB().fila_sincronizacao.count()).toBe(0);
  });
});

describe("carrinho e desconto persistem no IndexedDB (fechar e reabrir)", () => {
  it("desconto por produto sobrevive ao recarregar o carrinho", async () => {
    const r = aplicarDescontoItem(base(), null, "cerveja", { tipo: "valor", valor: 1 });
    if (!r.ok) throw new Error("falhou");
    await salvarCarrinhoLocal(r.valor);
    const lido = await carregarCarrinhoLocal();
    expect(lido.find((i) => i.produto_id === "cerveja")?.desconto).toEqual({ tipo: "valor", valor: 1 });
    expect(lido.find((i) => i.produto_id === "coca")?.desconto).toBeNull();
  });

  it("desconto no total sobrevive ao recarregar e some depois de concluir a venda ou cancelar", async () => {
    await salvarCarrinhoLocal(base());
    await salvarDescontoVendaLocal({ tipo: "valor", valor: 5 });
    expect(await carregarDescontoVendaLocal()).toEqual({ tipo: "valor", valor: 5 });

    const res = await registrarVendaLocal(dados({ descontoVenda: { tipo: "valor", valor: 5 } }));
    expect(res.sucesso).toBe(true);
    expect(await carregarDescontoVendaLocal()).toBeNull();

    await salvarDescontoVendaLocal({ tipo: "percentual", valor: 10 });
    await limparCarrinhoLocal();
    expect(await carregarDescontoVendaLocal()).toBeNull();
  });

  it("carrinho antigo (sem o campo desconto) é lido normalmente", async () => {
    await getOfflineDB().carrinho_local.put({ produto_id: "cerveja", nome: "Cerveja", preco_unitario: 5, quantidade: 2, atualizado_em: "" });
    const [item] = await carregarCarrinhoLocal();
    expect(item).toMatchObject({ produto_id: "cerveja", quantidade: 2, desconto: null });
  });

  it("configuração corrompida do desconto no total é ignorada (null), nunca derruba o PDV", async () => {
    await getOfflineDB().configuracoes_local.put({ chave: "carrinho_desconto_venda", valor: "{lixo" });
    expect(await carregarDescontoVendaLocal()).toBeNull();
  });
});

describe("sincronização da fila com desconto", () => {
  it("falha de conexão não perde o desconto: o payload segue idêntico na fila e é reenviado na próxima", async () => {
    const r = aplicarDescontoItem(base(), null, "cerveja", { tipo: "valor", valor: 1 });
    if (!r.ok) throw new Error("falhou");
    const res = await registrarVendaLocal(dados({ itens: r.valor }));
    const antes = (await getOfflineDB().fila_sincronizacao.get(res.vendaId!))!.payload;

    await processarFilaSincronizacao(vi.fn().mockResolvedValue({ sucesso: false, erro: "falha de rede" }));
    const itemFila = (await getOfflineDB().fila_sincronizacao.get(res.vendaId!))!;
    expect(itemFila.status).toBe("erro");
    expect(itemFila.payload).toBe(antes);

    // volta a conexão: reenvia o MESMO id e o MESMO payload (o servidor deduplica pelo id)
    await getOfflineDB().fila_sincronizacao.update(res.vendaId!, { ultima_tentativa_em: null, status: "pendente" });
    const envio = vi.fn().mockResolvedValue({ sucesso: true });
    await processarFilaSincronizacao(envio);
    expect(envio).toHaveBeenCalledTimes(1);
    expect(envio).toHaveBeenCalledWith(res.vendaId, expect.objectContaining({ desconto_modo: "ITEM", total: 22 }));
    expect(JSON.stringify(envio.mock.calls[0][1])).toBe(JSON.stringify(JSON.parse(antes)));
    expect((await getOfflineDB().vendas_locais.get(res.vendaId!))?.status).toBe("sincronizada");
    // a fila não duplica a venda e o estoque local não foi baixado de novo
    expect(await getOfflineDB().fila_sincronizacao.where("tipo").equals("venda").count()).toBe(1);
    expect((await getOfflineDB().estoque_local.get("cerveja"))?.quantidade_atual).toBe(47);
  });

  it("item antigo da fila (sem campos de desconto) continua sendo enviado como estava", async () => {
    const db = getOfflineDB();
    const legado: PayloadVendaFila = { funcionario_id: "func-1", forma_pagamento: "pix", total: 15, itens: [{ produto_id: "cerveja", quantidade: 3, preco_unitario: 5 }] };
    await db.fila_sincronizacao.put({ id: "legado-1", tipo: "venda", payload: JSON.stringify(legado), status: "pendente", tentativas: 0, criado_em: new Date().toISOString(), ultima_tentativa_em: null, erro: null });
    const envio = vi.fn().mockResolvedValue({ sucesso: true });
    await processarFilaSincronizacao(envio);
    expect(envio).toHaveBeenCalledWith("legado-1", legado);
  });
});
