"use client";

import { useState, useEffect, useRef } from "react";
import Link from "next/link";
import { Banknote, Smartphone, CreditCard, Landmark, HandCoins, ShoppingCart, User, X, Search, Split, Lock, BadgePercent } from "lucide-react";
import { Alert } from "@/components/ui/Alert";
import { StatusCaixaBadge } from "@/components/caixa/StatusCaixaBadge";
import { CamposCartao, CARTAO_VAZIO, PagamentoDividido, cartaoParaDados, pagamentosDasLinhas, type CartaoForm, type LinhaPagamento } from "@/components/pdv/PagamentoDividido";
import { useCaixaLocal } from "@/hooks/useCaixaLocal";
import { formatarCentavos } from "@/lib/caixa/calculo";
import {
  aplicarDescontoItem,
  aplicarDescontoVenda,
  calcularVenda,
  moedaCentavos,
  removerDescontoItem,
  removerDescontosDosItens,
  MENSAGEM_BLOQUEIO_ITEM,
  MENSAGEM_BLOQUEIO_VENDA,
  type DescontoInformado,
} from "@/lib/vendas/desconto";
import { DescontoModal } from "@/components/pdv/DescontoModal";
import { validarPagamentosVenda, type PagamentoVenda } from "@/lib/caixa/validacao";
import { statusDoCaixaLocal } from "@/services/offline/caixa-local.service";
import { ProdutoBusca } from "@/components/pdv/ProdutoBusca";
import { CarrinhoView } from "@/components/pdv/CarrinhoView";
import { PinInput } from "@/components/auth/PinInput";
import { ReciboTermico } from "@/components/pdv/ReciboTermico";
import { EstoqueInsuficienteModal, PendenciaEstoque } from "@/components/pdv/EstoqueInsuficienteModal";
import { SelecionarClienteModal } from "@/components/pdv/SelecionarClienteModal";
import { COR_ICONE_PAGAMENTO } from "@/components/ui/cores-modulo";
import { Card } from "@/components/ui/Card";
import { Input } from "@/components/ui/Input";
import { Button } from "@/components/ui/Button";
import { Modal } from "@/components/ui/Modal";
import { useToast } from "@/components/ui/ToastProvider";
import { ItemCarrinho, adicionarItem, removerItem, alterarQuantidade } from "@/lib/vendas/carrinho";
import { registrarVendaLocal } from "@/services/offline/vendas-local.service";
import { processarFilaSincronizacao } from "@/services/offline/worker-sincronizacao.service";
import {
  salvarCarrinhoLocal,
  carregarCarrinhoLocal,
  limparCarrinhoLocal,
  salvarDescontoVendaLocal,
  carregarDescontoVendaLocal,
} from "@/services/offline/carrinho-local.service";
import { obterEstoqueLocalPorProduto } from "@/services/offline/estoque-local.service";
import { registrarEventoAuditoriaLocal } from "@/services/offline/auditoria-local.service";
import { validarPinParaVenda } from "@/services/offline/pin-venda.service";
import { licencaSuspensaLocal } from "@/services/offline/licenca-local.service";
import type { ClienteLocal } from "@/services/offline/db";
import { FormaPagamento, ProdutoParaVenda } from "@/types/venda";
import { VendaCompleta } from "@/services/vendas.service";

const FORMAS: { valor: FormaPagamento; rotulo: string; icone: typeof Banknote; cor: string }[] = [
  { valor: "dinheiro", rotulo: "Dinheiro", icone: Banknote, cor: COR_ICONE_PAGAMENTO.dinheiro },
  { valor: "pix", rotulo: "PIX", icone: Smartphone, cor: COR_ICONE_PAGAMENTO.pix },
  { valor: "debito", rotulo: "Débito", icone: CreditCard, cor: COR_ICONE_PAGAMENTO.debito },
  { valor: "credito", rotulo: "Crédito", icone: Landmark, cor: COR_ICONE_PAGAMENTO.credito },
  { valor: "fiado", rotulo: "Fiado", icone: HandCoins, cor: COR_ICONE_PAGAMENTO.fiado },
];

interface PendenciaEstoqueComProduto extends PendenciaEstoque {
  produtoParaAdicionar?: ProdutoParaVenda;
}

export function PDVClient() {
  const [carrinho, setCarrinho] = useState<ItemCarrinho[]>([]);
  const [formaPagamento, setFormaPagamento] = useState<FormaPagamento>("dinheiro");
  const [clienteSelecionado, setClienteSelecionado] = useState<ClienteLocal | null>(null);
  const [selecionandoCliente, setSelecionandoCliente] = useState(false);
  const [valorRecebido, setValorRecebido] = useState("");
  const [pedindoPin, setPedindoPin] = useState(false);
  const [pedindoCancelamento, setPedindoCancelamento] = useState(false);
  const [pendenciaEstoque, setPendenciaEstoque] = useState<PendenciaEstoqueComProduto | null>(null);
  const [ultimaVendaLocal, setUltimaVendaLocal] = useState<VendaCompleta | null>(null);
  const [dividir, setDividir] = useState(false);
  const [linhas, setLinhas] = useState<LinhaPagamento[]>([]);
  const [cartaoUnico, setCartaoUnico] = useState<CartaoForm>(CARTAO_VAZIO);
  const [descontoVenda, setDescontoVenda] = useState<DescontoInformado | null>(null);
  const [descontoItemId, setDescontoItemId] = useState<string | null>(null);
  const [editandoDescontoVenda, setEditandoDescontoVenda] = useState(false);
  const [confirmandoRemocaoDescontos, setConfirmandoRemocaoDescontos] = useState(false);
  const [licencaSuspensa, setLicencaSuspensa] = useState(false);
  const carregouCarrinhoInicial = useRef(false);
  const { mostrar } = useToast();
  const estadoCaixa = useCaixaLocal();
  const caixaAberto = estadoCaixa.caixa;
  const caixaBloqueado = !caixaAberto || Boolean(caixaAberto.conflito);

  // Descontos: a modalidade ativa é DERIVADA do carrinho (nunca guardada à parte) e tudo é calculado em centavos inteiros.
  const calculo = calcularVenda(carrinho, descontoVenda);
  const modoDesconto = calculo.modo;
  const total = calculo.total_centavos / 100;
  const totalCentavos = calculo.total_centavos;
  const erroDesconto = carrinho.length > 0 ? calculo.erros[0]?.mensagem ?? null : null;
  // Pagamento da venda: uma forma com o total, ou o pagamento dividido (cada forma individualmente).
  const pagamentosVenda: PagamentoVenda[] | null = dividir
    ? pagamentosDasLinhas(linhas)
    : [{ forma: formaPagamento, valor_centavos: totalCentavos, cartao: cartaoParaDados(formaPagamento, cartaoUnico) }];
  const errosPagamento = pagamentosVenda ? validarPagamentosVenda(pagamentosVenda, totalCentavos) : ["Informe o valor de cada forma de pagamento."];
  const pagamentoInvalido = carrinho.length > 0 && errosPagamento.length > 0;
  const descontoInvalido = erroDesconto !== null;
  const temFiado = pagamentosVenda?.some((p) => p.forma === "fiado") ?? false;
  const fiadoSemCliente = temFiado && !clienteSelecionado;
  const valorRecebidoNumero = Number(valorRecebido.replace(",", ".")) || 0;
  const troco = valorRecebidoNumero - total;

  useEffect(() => {
    Promise.all([carregarCarrinhoLocal(), carregarDescontoVendaLocal()]).then(([itens, desconto]) => {
      if (itens.length > 0) {
        setCarrinho(itens);
        setDescontoVenda(desconto);
      }
      carregouCarrinhoInicial.current = true;
    });
  }, []);

  // Licença suspensa (marcador gravado pelo servidor/worker): este aparelho para de aceitar vendas NOVAS.
  // As vendas já pendentes na fila ficam intactas e seguem sozinhas após a regularização.
  useEffect(() => {
    void licencaSuspensaLocal().then(setLicencaSuspensa);
    const timer = window.setInterval(() => void licencaSuspensaLocal().then(setLicencaSuspensa), 15000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!carregouCarrinhoInicial.current) return;
    salvarCarrinhoLocal(carrinho);
  }, [carrinho]);

  useEffect(() => {
    if (!carregouCarrinhoInicial.current) return;
    salvarDescontoVendaLocal(descontoVenda);
  }, [descontoVenda]);

  // Sem itens não existe desconto: nada de desconto residual numa venda vazia.
  useEffect(() => {
    if (carregouCarrinhoInicial.current && carrinho.length === 0 && descontoVenda) setDescontoVenda(null);
  }, [carrinho.length, descontoVenda]);

  function aplicarDescontoDoItem(produtoId: string, desconto: DescontoInformado) {
    const r = aplicarDescontoItem(carrinho, descontoVenda, produtoId, desconto);
    if (!r.ok) {
      mostrar("danger", r.erro);
      return;
    }
    setCarrinho(r.valor);
    setDescontoItemId(null);
    registrarEventoAuditoriaLocal("desconto_aplicado", { detalhes: `produto ${produtoId}: ${desconto.tipo} ${desconto.valor}` });
  }

  function removerDescontoDoItem(produtoId: string) {
    setCarrinho((c) => removerDescontoItem(c, produtoId));
    setDescontoItemId(null);
    registrarEventoAuditoriaLocal("desconto_removido", { detalhes: `produto ${produtoId}` });
  }

  function aplicarDescontoNoTotal(desconto: DescontoInformado) {
    const r = aplicarDescontoVenda(carrinho, desconto);
    if (!r.ok) {
      mostrar("danger", r.erro);
      return;
    }
    setDescontoVenda(r.valor);
    setEditandoDescontoVenda(false);
    registrarEventoAuditoriaLocal("desconto_aplicado", { detalhes: `total: ${desconto.tipo} ${desconto.valor}` });
  }

  function removerTodosOsDescontos() {
    setCarrinho((c) => removerDescontosDosItens(c));
    setDescontoVenda(null);
    setEditandoDescontoVenda(false);
    setConfirmandoRemocaoDescontos(false);
    registrarEventoAuditoriaLocal("desconto_removido", { detalhes: `todos (modalidade ${modoDesconto})` });
  }

  function alternarDivisao() {
    if (!dividir) {
      setLinhas([
        { forma: formaPagamento, valor: "", cartao: CARTAO_VAZIO },
        { forma: "dinheiro", valor: "", cartao: CARTAO_VAZIO },
      ]);
    }
    setDividir(!dividir);
  }

  function aoTrocarFormaPagamento(forma: FormaPagamento) {
    setFormaPagamento(forma);
    if (forma === "fiado" && !clienteSelecionado) {
      setSelecionandoCliente(true);
    }
    if (forma !== "dinheiro") {
      setValorRecebido("");
    }
  }

  function aoSelecionarCliente(cliente: ClienteLocal) {
    setClienteSelecionado(cliente);
    setSelecionandoCliente(false);
  }

  async function finalizarComPin(pin: string) {
    if (await licencaSuspensaLocal()) {
      throw new Error("Assinatura suspensa: novas vendas estão bloqueadas. Regularize na tela Assinatura. As vendas pendentes ficam preservadas.");
    }
    if (fiadoSemCliente) {
      throw new Error("Selecione um cliente cadastrado antes de finalizar uma venda fiado.");
    }

    const auth = await validarPinParaVenda(pin);
    if (!auth.sucesso || !auth.funcionario) {
      throw new Error(auth.erro ?? "PIN inválido.");
    }

    if (calculo.erros.length > 0) throw new Error(calculo.erros[0].mensagem);
    if (!pagamentosVenda || errosPagamento.length > 0) throw new Error(errosPagamento[0] ?? "Pagamento inválido.");
    const resultado = await registrarVendaLocal({
      itens: carrinho,
      descontoVenda,
      formaPagamento: pagamentosVenda.length > 1 ? pagamentosVenda[0].forma : formaPagamento,
      pagamentos: pagamentosVenda,
      funcionarioId: auth.funcionario.id,
      funcionarioNome: auth.funcionario.nome,
      clienteId: clienteSelecionado?.id ?? null,
    });

    if (!resultado.sucesso || !resultado.vendaId) {
      throw new Error(resultado.erro ?? "Erro ao salvar a venda localmente.");
    }

    setUltimaVendaLocal({
      id: resultado.vendaId,
      created_at: new Date().toISOString(),
      total,
      subtotal: calculo.subtotal_centavos / 100,
      desconto: calculo.modo === "NONE" ? null : calculo.desconto_total_centavos / 100,
      desconto_modo: calculo.modo,
      desconto_tipo: calculo.desconto_venda_informado?.tipo ?? null,
      desconto_informado: calculo.desconto_venda_informado?.valor ?? null,
      forma_pagamento: pagamentosVenda.length > 1 ? "misto" : pagamentosVenda[0].forma,
      pagamentos: pagamentosVenda.length > 1 ? pagamentosVenda.map((p) => ({ forma: p.forma, valor: p.valor_centavos / 100 })) : undefined,
      cancelada: false,
      funcionario_nome: auth.funcionario.nome,
      cliente_nome: clienteSelecionado?.nome ?? null,
      cliente_telefone: clienteSelecionado?.telefone ?? null,
      valor_recebido: formaPagamento === "dinheiro" && valorRecebido ? valorRecebidoNumero : null,
      troco: formaPagamento === "dinheiro" && valorRecebido ? troco : null,
      itens: carrinho.map((i, idx) => ({
        produto_nome: i.nome,
        quantidade: i.quantidade,
        // Recibo: preco_unitario = preço cobrado; preco_original/desconto_unitario mostram o desconto do produto.
        preco_unitario: calculo.linhas[idx].preco_final_centavos / 100,
        preco_original: i.preco_unitario,
        desconto_unitario: calculo.linhas[idx].desconto_unitario_centavos / 100,
      })),
    });
    setCarrinho([]);
    setDescontoVenda(null);
    setClienteSelecionado(null);
    setFormaPagamento("dinheiro");
    setValorRecebido("");
    setDividir(false);
    setLinhas([]);
    setCartaoUnico(CARTAO_VAZIO);
    mostrar("success", "Venda salva localmente.");

    processarFilaSincronizacao();
  }

  async function confirmarCancelamento() {
    await limparCarrinhoLocal();
    setCarrinho([]);
    setDescontoVenda(null);
    setClienteSelecionado(null);
    setFormaPagamento("dinheiro");
    setValorRecebido("");
    setPedindoCancelamento(false);
    mostrar("info", "Venda cancelada.");
  }

  async function verificarEAplicarQuantidade(
    produtoId: string,
    nome: string,
    quantidadeDesejada: number,
    produtoParaAdicionar?: ProdutoParaVenda
  ) {
    if (quantidadeDesejada <= 0) {
      setCarrinho((c) => removerItem(c, produtoId));
      return;
    }

    const estoque = await obterEstoqueLocalPorProduto(produtoId);
    const disponivel = estoque?.quantidade_atual ?? 0;

    if (quantidadeDesejada > disponivel) {
      setPendenciaEstoque({
        produtoId,
        nome,
        quantidadeSolicitada: quantidadeDesejada,
        quantidadeDisponivel: disponivel,
        produtoParaAdicionar,
      });
      registrarEventoAuditoriaLocal("estoque_insuficiente_tentativa", {
        detalhes: `${nome}: solicitado ${quantidadeDesejada}, disponível ${disponivel}`,
      });
      return;
    }

    if (produtoParaAdicionar) {
      setCarrinho((c) => adicionarItem(c, produtoParaAdicionar, quantidadeDesejada));
    } else {
      setCarrinho((c) => alterarQuantidade(c, produtoId, quantidadeDesejada));
    }
  }

  async function aoSelecionarProduto(produto: ProdutoParaVenda) {
    const itemExistente = carrinho.find((i) => i.produto_id === produto.produto_id);
    const quantidadeDesejada = (itemExistente?.quantidade ?? 0) + 1;
    await verificarEAplicarQuantidade(
      produto.produto_id,
      produto.nome,
      quantidadeDesejada,
      itemExistente ? undefined : produto
    );
  }

  async function aoAlterarQuantidadeNoCarrinho(produtoId: string, quantidade: number) {
    const item = carrinho.find((i) => i.produto_id === produtoId);
    await verificarEAplicarQuantidade(produtoId, item?.nome ?? "", quantidade);
  }

  function aplicarAjusteDeEstoque() {
    if (!pendenciaEstoque) return;
    const { produtoId, quantidadeDisponivel, produtoParaAdicionar } = pendenciaEstoque;

    if (quantidadeDisponivel <= 0) {
      setCarrinho((c) => removerItem(c, produtoId));
    } else if (produtoParaAdicionar) {
      setCarrinho((c) => adicionarItem(c, produtoParaAdicionar, quantidadeDisponivel));
    } else {
      setCarrinho((c) => alterarQuantidade(c, produtoId, quantidadeDisponivel));
    }

    registrarEventoAuditoriaLocal("estoque_ajuste_automatico", {
      detalhes: `${pendenciaEstoque.nome}: ajustado de ${pendenciaEstoque.quantidadeSolicitada} para ${quantidadeDisponivel}`,
    });
    setPendenciaEstoque(null);
  }

  if (ultimaVendaLocal) {
    return (
      <main className="min-h-screen bg-slate-50 py-8">
        <ReciboTermico venda={ultimaVendaLocal} />
        <div className="text-center mt-6">
          <Button onClick={() => setUltimaVendaLocal(null)}>Nova venda</Button>
        </div>
      </main>
    );
  }

  return (
    <main className="max-w-6xl mx-auto px-6 py-8">
      <header className="mb-6">
        <h1 className="text-2xl font-bold tracking-tight text-slate-900">Venda</h1>
        <p className="text-slate-500 text-sm">Realizar venda</p>
      </header>

      {licencaSuspensa && (
        <Alert variante="danger" titulo="Assinatura suspensa" className="mb-4">
          Novas vendas estão bloqueadas neste aparelho. As vendas já registradas continuam guardadas e serão enviadas depois da regularização.{" "}
          <Link href="/assinatura" className="underline font-semibold">
            Ir para Assinatura
          </Link>
        </Alert>
      )}

      {estadoCaixa.carregando ? null : caixaBloqueado ? (
        <Alert variante="warning" titulo={caixaAberto ? "Caixa em conflito" : "Caixa fechado"} className="mb-4">
          {caixaAberto
            ? "Há um conflito de sincronização neste caixa. Novas vendas ficam bloqueadas até a resolução pelo administrador."
            : "Abra o caixa deste terminal para registrar vendas."}{" "}
          <Link href="/caixa" className="underline font-semibold">
            Ir para o Caixa
          </Link>
        </Alert>
      ) : (
        <div className="mb-4 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-xl border border-slate-200 bg-white px-4 py-2 text-sm text-slate-600">
          <StatusCaixaBadge status={statusDoCaixaLocal(caixaAberto)} />
          <span>Dinheiro esperado: {formatarCentavos(estadoCaixa.resumo?.dinheiro.saldo_esperado_centavos ?? 0)}</span>
          {!caixaAberto.abertura_sincronizada && <span className="text-warning-700">abertura aguardando sincronização</span>}
          {estadoCaixa.pendencias.aguardando > 0 && <span className="text-warning-700">{estadoCaixa.pendencias.aguardando} operação(ões) a enviar</span>}
          <Link href="/caixa" className="ml-auto inline-flex items-center gap-1 text-brand-700 font-semibold">
            <Lock className="w-3.5 h-3.5" /> Caixa
          </Link>
        </div>
      )}

      <Card className="mb-4">
        <p className="text-xs font-medium text-slate-500 mb-2">
          Cliente na nota {formaPagamento === "fiado" ? "(obrigatório para fiado)" : "(opcional)"}
        </p>

        {clienteSelecionado ? (
          <div className="flex items-center justify-between gap-2 rounded-xl border border-slate-200 px-3 py-2">
            <div className="flex items-center gap-2 min-w-0">
              <User className="w-4 h-4 text-fuchsia-500 shrink-0" />
              <div className="min-w-0">
                <p className="text-sm font-medium text-slate-800 truncate">{clienteSelecionado.nome}</p>
                {clienteSelecionado.telefone && <p className="text-xs text-slate-500">{clienteSelecionado.telefone}</p>}
              </div>
            </div>
            <button
              onClick={() => setClienteSelecionado(null)}
              aria-label="Remover cliente selecionado"
              className="text-slate-400 hover:text-slate-600 shrink-0"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        ) : (
          <Button variante="secondary" tamanho="sm" onClick={() => setSelecionandoCliente(true)}>
            <Search className="w-3.5 h-3.5 text-brand-600" />
            Buscar ou cadastrar cliente
          </Button>
        )}
      </Card>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        <div className="lg:col-span-2 flex flex-col gap-4">
          <Card>
            <ProdutoBusca onSelecionar={aoSelecionarProduto} />
          </Card>

          <Card semPadding className="p-2">
            <CarrinhoView
              itens={carrinho}
              onAlterarQuantidade={aoAlterarQuantidadeNoCarrinho}
              onRemover={(id) => setCarrinho((c) => removerItem(c, id))}
              modoDesconto={modoDesconto}
              onDesconto={setDescontoItemId}
            />
          </Card>
        </div>

        <div className="lg:sticky lg:top-4 lg:self-start">
          <Card className="flex flex-col gap-5">
            <div className="flex items-center gap-2">
              <ShoppingCart className="w-4 h-4 text-teal-500" />
              <h2 className="text-sm font-semibold text-slate-700">Resumo da venda</h2>
            </div>

            <div className="flex flex-col gap-2 border-y border-slate-100 py-4">
              {modoDesconto !== "NONE" && (
                <>
                  <div className="flex items-baseline justify-between text-sm">
                    <span className="text-slate-500">Subtotal original</span>
                    <span className="tabular-nums text-slate-700">{moedaCentavos(calculo.subtotal_centavos)}</span>
                  </div>
                  <div className="flex items-baseline justify-between text-sm text-success-700">
                    <span>{modoDesconto === "ITEM" ? "Descontos nos produtos" : "Desconto no total"}</span>
                    <span className="tabular-nums font-semibold">− {moedaCentavos(calculo.desconto_total_centavos)}</span>
                  </div>
                </>
              )}
              <div className="flex items-baseline justify-between">
                <span className="text-slate-500 text-sm">Total</span>
                <span className="text-3xl font-bold text-slate-900 tabular-nums">R$ {total.toFixed(2)}</span>
              </div>
            </div>

            <div className="flex flex-col gap-2" data-testid="area-desconto">
              <div className="flex items-center justify-between gap-2">
                <p className="text-xs font-medium text-slate-500">Desconto</p>
                <span
                  className={`text-[11px] font-semibold rounded-full px-2 py-0.5 ${
                    modoDesconto === "NONE" ? "bg-slate-100 text-slate-500" : "bg-success-50 text-success-700"
                  }`}
                >
                  {modoDesconto === "NONE" ? "Sem desconto" : modoDesconto === "ITEM" ? "Por produto" : "No total"}
                </span>
              </div>
              <Button
                variante="secondary"
                tamanho="sm"
                disabled={carrinho.length === 0 || modoDesconto === "ITEM"}
                onClick={() => setEditandoDescontoVenda(true)}
              >
                <BadgePercent className="w-3.5 h-3.5 text-brand-600" />
                {modoDesconto === "SALE" ? "Editar desconto no total" : "Desconto no total"}
              </Button>
              {modoDesconto === "ITEM" && <p className="text-xs text-slate-500">{MENSAGEM_BLOQUEIO_ITEM}</p>}
              {modoDesconto === "SALE" && <p className="text-xs text-slate-500">{MENSAGEM_BLOQUEIO_VENDA}</p>}
              {modoDesconto === "NONE" && carrinho.length > 0 && (
                <p className="text-xs text-slate-500">Desconto em um produto: use o botão &quot;Desc.&quot; na linha do item. Os dois tipos não podem ser combinados.</p>
              )}
              {modoDesconto !== "NONE" && (
                <button className="self-start text-xs font-semibold text-danger-600 underline" onClick={() => setConfirmandoRemocaoDescontos(true)}>
                  Remover {modoDesconto === "ITEM" ? "descontos dos produtos" : "desconto no total"}
                </button>
              )}
              {erroDesconto && (
                <Alert variante="danger" titulo="Corrija o desconto antes de finalizar">
                  {erroDesconto}
                </Alert>
              )}
            </div>

            <div>
              <div className="flex items-center justify-between mb-2">
                <p className="text-xs font-medium text-slate-500">Forma de pagamento</p>
                <button className="inline-flex items-center gap-1 text-xs font-semibold text-brand-700" onClick={alternarDivisao}>
                  <Split className="w-3.5 h-3.5" />
                  {dividir ? "Pagamento único" : "Dividir pagamento"}
                </button>
              </div>
              {dividir ? (
                <PagamentoDividido linhas={linhas} onChange={setLinhas} totalCentavos={totalCentavos} />
              ) : (
              <div className="grid grid-cols-2 gap-2">
                {FORMAS.map((f) => {
                  const Icone = f.icone;
                  const ativo = formaPagamento === f.valor;
                  return (
                    <button
                      key={f.valor}
                      onClick={() => aoTrocarFormaPagamento(f.valor)}
                      className={`group w-full flex flex-col items-center justify-center gap-1.5 h-16 rounded-xl border text-sm font-medium transition-all duration-300 hover:-translate-y-0.5 hover:shadow-lg hover:ring-2 hover:ring-brand-200 ${
                        ativo
                          ? "bg-brand-700 text-white border-brand-700"
                          : "bg-white text-slate-600 border-slate-200 hover:border-brand-600"
                      }`}
                    >
                      <Icone className={`w-4 h-4 transition-transform duration-300 group-hover:scale-110 ${ativo ? "text-white" : f.cor}`} />
                      {f.rotulo}
                    </button>
                  );
                })}
              </div>
              )}
              {!dividir && <div className="mt-2"><CamposCartao forma={formaPagamento} valor={cartaoUnico} onChange={setCartaoUnico} /></div>}
            </div>

            {!dividir && formaPagamento === "dinheiro" && (
              <div className="flex flex-col gap-1.5">
                <Input
                  rotulo="Valor recebido em dinheiro (opcional)"
                  type="number"
                  step="0.01"
                  placeholder="0,00"
                  value={valorRecebido}
                  onChange={(e) => setValorRecebido(e.target.value)}
                />
                {valorRecebido && (
                  <div
                    className={`flex justify-between items-baseline px-1 ${
                      troco < 0 ? "text-danger-600" : "text-slate-900"
                    }`}
                  >
                    <span className="text-sm font-medium">{troco < 0 ? "Falta:" : "Troco:"}</span>
                    <span className="text-xl font-bold tabular-nums">R$ {Math.abs(troco).toFixed(2)}</span>
                  </div>
                )}
              </div>
            )}

            <Button
              tamanho="lg"
              larguraTotal
              disabled={carrinho.length === 0 || fiadoSemCliente || caixaBloqueado || pagamentoInvalido || descontoInvalido || licencaSuspensa}
              onClick={() => setPedindoPin(true)}
            >
              Finalizar venda
            </Button>

            {carrinho.length > 0 && (
              <Button variante="ghost" tamanho="sm" onClick={() => setPedindoCancelamento(true)}>
                Cancelar venda
              </Button>
            )}
          </Card>
        </div>
      </div>

      <Modal aberto={pedindoPin} titulo="Confirmar venda" onFechar={() => setPedindoPin(false)}>
        <p className="mb-4">Digite o PIN do operador para concluir a venda:</p>
        <PinInput modo="confirmacao" onPinCompleto={finalizarComPin} onSucesso={() => setPedindoPin(false)} />
      </Modal>

      <Modal
        aberto={pedindoCancelamento}
        titulo="Cancelar venda"
        onFechar={() => setPedindoCancelamento(false)}
        rodape={
          <>
            <Button variante="secondary" tamanho="sm" onClick={() => setPedindoCancelamento(false)}>
              Voltar
            </Button>
            <Button variante="danger" tamanho="sm" onClick={confirmarCancelamento}>
              Cancelar venda
            </Button>
          </>
        }
      >
        Os itens do carrinho serão perdidos. Esta ação não pode ser desfeita.
      </Modal>

      {descontoItemId &&
        (() => {
          const idx = carrinho.findIndex((i) => i.produto_id === descontoItemId);
          const item = carrinho[idx];
          if (!item) return null;
          return (
            <DescontoModal
              key={descontoItemId}
              titulo="Desconto no produto"
              escopo="item"
              nomeProduto={item.nome}
              baseCentavos={calculo.linhas[idx].preco_original_centavos}
              quantidade={item.quantidade}
              inicial={item.desconto ?? null}
              onAplicar={(d) => aplicarDescontoDoItem(descontoItemId, d)}
              onRemover={() => removerDescontoDoItem(descontoItemId)}
              onFechar={() => setDescontoItemId(null)}
            />
          );
        })()}

      {editandoDescontoVenda && (
        <DescontoModal
          titulo="Desconto no total da venda"
          escopo="venda"
          baseCentavos={calculo.subtotal_centavos}
          inicial={descontoVenda}
          onAplicar={aplicarDescontoNoTotal}
          onRemover={() => {
            setDescontoVenda(null);
            setEditandoDescontoVenda(false);
            registrarEventoAuditoriaLocal("desconto_removido", { detalhes: "total" });
          }}
          onFechar={() => setEditandoDescontoVenda(false)}
        />
      )}

      <Modal
        aberto={confirmandoRemocaoDescontos}
        titulo="Remover descontos?"
        onFechar={() => setConfirmandoRemocaoDescontos(false)}
        rodape={
          <>
            <Button variante="secondary" tamanho="sm" onClick={() => setConfirmandoRemocaoDescontos(false)}>
              Manter descontos
            </Button>
            <Button variante="danger" tamanho="sm" onClick={removerTodosOsDescontos}>
              Remover descontos
            </Button>
          </>
        }
      >
        {modoDesconto === "ITEM"
          ? "Os descontos de todos os produtos serão removidos e os preços originais voltam. Só depois disso é possível usar o desconto no total."
          : "O desconto no total será removido e o total volta ao subtotal original. Só depois disso é possível dar desconto em um produto."}
      </Modal>

      <EstoqueInsuficienteModal
        pendencia={pendenciaEstoque}
        onAjustar={aplicarAjusteDeEstoque}
        onCancelar={() => setPendenciaEstoque(null)}
      />

      <SelecionarClienteModal
        aberto={selecionandoCliente}
        onFechar={() => setSelecionandoCliente(false)}
        onSelecionar={aoSelecionarCliente}
      />
    </main>
  );
}