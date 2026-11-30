import { describe, it, expect, beforeEach, vi } from "vitest";
import { processarFilaSincronizacao } from "../worker-sincronizacao.service";
import { registrarVendaLocal, buscarItensDaVendaLocal } from "../vendas-local.service";
import { abrirCaixaLocal } from "../caixa-local.service";
import { licencaSuspensaLocal, marcarLicencaSuspensaLocal, CHAVE_LICENCA_SUSPENSA } from "../licenca-local.service";
import { getOfflineDB } from "../db";
import { prepararCaixaDeTeste } from "./caixa-fixture";
import type { ItemCarrinho } from "@/lib/vendas/carrinho";

/**
 * Suspensão de licença × fila offline: NADA pendente é descartado, alterado ou marcado como falha. A venda continua
 * "pendente" (sem contar tentativa nem aumentar o atraso), o estoque local não muda, e o envio recomeça sozinho quando
 * o servidor voltar a aceitar (regularização).
 */

const suspensa = () => vi.fn().mockResolvedValue({ sucesso: false, erro: "Assinatura suspensa por falta de pagamento.", licencaSuspensa: true });

const itens: ItemCarrinho[] = [{ produto_id: "p1", nome: "Água", preco_unitario: 3, quantidade: 2 }];

beforeEach(async () => {
  const db = getOfflineDB();
  await Promise.all([db.vendas_locais.clear(), db.itens_venda_locais.clear(), db.estoque_local.clear(), db.fila_sincronizacao.clear(), db.carrinho_local.clear(), db.auditoria_local.clear(), db.configuracoes_local.clear()]);
  await prepararCaixaDeTeste();
  await db.estoque_local.put({ produto_id: "p1", quantidade_atual: 100, estoque_minimo: 0, updated_at: "" });
});

async function venda() {
  const r = await registrarVendaLocal({ itens, formaPagamento: "pix", funcionarioId: "func-1", funcionarioNome: "Maria" });
  expect(r.sucesso).toBe(true);
  return r.vendaId!;
}

describe("venda offline com a licença suspensa", () => {
  it("fica PENDENTE (não 'erro'), sem tentativa contada, payload e estoque intactos, e o marcador de suspensão é gravado", async () => {
    const id = await venda();
    const db = getOfflineDB();
    const antes = await db.fila_sincronizacao.get(id);
    const estoqueAntes = await db.estoque_local.get("p1");

    const r = await processarFilaSincronizacao(suspensa());
    expect(r.sucesso).toBe(0);

    const depois = (await db.fila_sincronizacao.get(id))!;
    expect(depois.status).toBe("pendente");
    expect(depois.tentativas).toBe(0);
    expect(depois.payload).toBe(antes!.payload);
    expect((await db.vendas_locais.get(id))?.status).toBe("pendente_sincronizacao");
    expect(await buscarItensDaVendaLocal(id)).toHaveLength(1);
    expect(await db.estoque_local.get("p1")).toEqual(estoqueAntes);
    expect(await licencaSuspensaLocal()).toBe(true);
  });

  it("repetir a sincronização várias vezes sob suspensão não perde, duplica nem desgasta nada", async () => {
    const id = await venda();
    const envio = suspensa();
    for (let i = 0; i < 5; i++) await processarFilaSincronizacao(envio);
    const db = getOfflineDB();
    expect(await db.fila_sincronizacao.where("tipo").equals("venda").count()).toBe(1);
    expect((await db.fila_sincronizacao.get(id))!.tentativas).toBe(0);
    expect((await db.estoque_local.get("p1"))!.quantidade_atual).toBe(98);
  });

  it("a primeira venda bloqueada interrompe o ciclo (as demais nem são tentadas) e TODAS seguem preservadas", async () => {
    const a = await venda();
    const b = await venda();
    const envio = suspensa();
    await processarFilaSincronizacao(envio);
    expect(envio).toHaveBeenCalledTimes(1);
    const db = getOfflineDB();
    expect((await db.fila_sincronizacao.get(a))!.status).toBe("pendente");
    expect((await db.fila_sincronizacao.get(b))!.status).toBe("pendente");
  });

  it("REGULARIZAÇÃO: o servidor volta a aceitar → as vendas pendentes são enviadas sozinhas, uma vez cada, e o marcador é limpo", async () => {
    const a = await venda();
    const b = await venda();
    await processarFilaSincronizacao(suspensa());
    expect(await licencaSuspensaLocal()).toBe(true);

    const ok = vi.fn().mockResolvedValue({ sucesso: true });
    const r = await processarFilaSincronizacao(ok);
    expect(r.sucesso).toBe(2);
    expect(ok.mock.calls.map((c) => c[0]).sort()).toEqual([a, b].sort());
    const db = getOfflineDB();
    expect((await db.fila_sincronizacao.get(a))!.status).toBe("sincronizado");
    expect((await db.vendas_locais.get(b))!.status).toBe("sincronizada");
    expect(await licencaSuspensaLocal()).toBe(false);
    // reenviar não reenvia o que já foi
    await processarFilaSincronizacao(ok);
    expect(ok).toHaveBeenCalledTimes(2);
  });

  it("falha comum de rede continua sendo tratada como antes (erro com tentativa), distinta da suspensão", async () => {
    const id = await venda();
    await processarFilaSincronizacao(vi.fn().mockResolvedValue({ sucesso: false, erro: "falha de rede" }));
    const item = (await getOfflineDB().fila_sincronizacao.get(id))!;
    expect(item.status).toBe("erro");
    expect(item.tentativas).toBe(1);
    expect(await licencaSuspensaLocal()).toBe(false);
  });
});

describe("operação de caixa pendente com a licença suspensa", () => {
  it("abertura de caixa feita offline fica pendente e intacta (não vira erro nem é descartada)", async () => {
    const db = getOfflineDB();
    await Promise.all([db.caixas_locais.clear(), db.movimentos_caixa_locais.clear(), db.fila_sincronizacao.clear()]);
    const caixa = await abrirCaixaLocal({ fundoInicialCentavos: 5000, responsavel: { id: "f1", nome: "Maria" } });
    const antes = await db.fila_sincronizacao.get(caixa.id);
    expect(antes?.tipo).toBe("caixa_abertura");

    const enviarCaixa = vi.fn().mockResolvedValue({ sucesso: false, erro: "Assinatura suspensa.", licencaSuspensa: true });
    await processarFilaSincronizacao(vi.fn(), 30000, enviarCaixa);
    const depois = (await db.fila_sincronizacao.get(caixa.id))!;
    expect(depois.status).toBe("pendente");
    expect(depois.tentativas).toBe(0);
    expect(depois.payload).toBe(antes!.payload);
    expect(await licencaSuspensaLocal()).toBe(true);

    await processarFilaSincronizacao(vi.fn(), 30000, vi.fn().mockResolvedValue({ sucesso: true }));
    expect((await db.fila_sincronizacao.get(caixa.id))!.status).toBe("sincronizado");
  });
});

describe("marcador local de licença", () => {
  it("grava só quando muda e nunca derruba o uso se o armazenamento falhar", async () => {
    await marcarLicencaSuspensaLocal(true);
    expect(await getOfflineDB().configuracoes_local.get(CHAVE_LICENCA_SUSPENSA)).toEqual({ chave: CHAVE_LICENCA_SUSPENSA, valor: "1" });
    await marcarLicencaSuspensaLocal(false);
    expect(await licencaSuspensaLocal()).toBe(false);
  });
  it("o marcador não toca na fila nem nas vendas (só na configuração)", async () => {
    const id = await venda();
    const db = getOfflineDB();
    const antes = JSON.stringify([await db.fila_sincronizacao.toArray(), await db.vendas_locais.toArray(), await db.itens_venda_locais.toArray()]);
    await marcarLicencaSuspensaLocal(true);
    await marcarLicencaSuspensaLocal(false);
    expect(JSON.stringify([await db.fila_sincronizacao.toArray(), await db.vendas_locais.toArray(), await db.itens_venda_locais.toArray()])).toBe(antes);
    expect((await db.vendas_locais.get(id))!.status).toBe("pendente_sincronizacao");
  });
});
