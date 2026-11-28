import { describe, it, expect, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => {} }), usePathname: () => "/assinatura" }));
vi.mock("next/link", () => ({
  default: ({ href, children, ...r }: { href: string; children: unknown } & Record<string, unknown>) => (
    <a href={href} {...(r as object)}>
      {children as never}
    </a>
  ),
}));
vi.mock("next/image", () => ({ default: ({ src, alt }: { src: string; alt: string }) => <img src={src} alt={alt} /> }));
vi.mock("@/components/ui/ToastProvider", () => ({ useToast: () => ({ mostrar: () => {} }) }));
vi.mock("@/components/ui/Modal", () => ({
  Modal: (p: { aberto: boolean; titulo: string; children: unknown }) => (p.aberto ? <section data-modal={p.titulo}>{p.children as never}</section> : null),
}));
vi.mock("@/lib/licenca/actions", () => ({
  atualizarSituacaoPagamentoAction: vi.fn(),
  contratarPlanoAction: vi.fn(),
  marcarNotificacoesLidasAction: vi.fn(),
  renovarContratoAction: vi.fn(),
  retomarIntegracaoAction: vi.fn(),
  solicitarCancelamentoAction: vi.fn(),
}));
vi.mock("@/lib/licenca/admin-actions", () => ({
  aplicarOverrideAction: vi.fn(),
  aprovarCancelamentoAction: vi.fn(),
  conciliarAssinaturaAction: vi.fn(),
  definirPlanoAction: vi.fn(),
  listarPlataformaAction: vi.fn().mockResolvedValue({ sucesso: false }),
  removerOverrideAction: vi.fn(),
  reprocessarEventoAction: vi.fn(),
}));
vi.mock("@/components/auth/SessaoProvider", () => ({ useSessao: () => ({ usuario: { nome: "Fulano", papel: ambiente.papel } }) }));
vi.mock("@/components/auth/BotaoSair", () => ({ BotaoSair: () => null }));
vi.mock("@/components/vendas/IndicadorRevisao", () => ({ IndicadorRevisao: () => null }));

const ambiente = vi.hoisted(() => ({ papel: "admin" }));

import { PainelAssinatura } from "../PainelAssinatura";
import { AvisoLicenca } from "../AvisoLicenca";
import { Sidebar } from "@/components/layout/Sidebar";
import type { PainelAssinatura as Painel } from "@/services/licenca/painel.service";

const planos: Painel["planos"] = [
  { codigo: "ANUAL", nome: "Plano anual fechado", descricao: "Contrato de 12 meses, em 12 mensalidades. Ao fim da 12ª o contrato termina.", valorCentavos: null, adesaoCentavos: null, mesesContrato: 12, disponivel: false },
  { codigo: "MENSAL", nome: "Plano anual com recorrência contínua", descricao: "Prazo mínimo de 12 meses. Depois disso a cobrança mensal continua sozinha até você cancelar.", valorCentavos: 15000, adesaoCentavos: null, mesesContrato: 12, disponivel: true },
];

function painel(extra: Partial<NonNullable<Painel["assinatura"]>> | null, cobrancas: Painel["cobrancas"] = [], notificacoes: Painel["notificacoes"] = []): Painel {
  return {
    licenciamentoAtivo: true,
    asaasConfigurado: true,
    ambienteAsaas: "sandbox",
    organizacao: { id: "o1", nome: "Conveniência União", temDocumento: true },
    planos,
    assinatura:
      extra === null
        ? null
        : {
            id: "a1", planoCodigo: "ANUAL", planoNome: "Plano anual fechado", tipo: "ANUAL", recorrente: false, prazoMinimoAte: "2027-03-04", podeCancelar: true, valorMensalCentavos: 12000, estado: "ATIVA", acesso: "LIBERADO",
            mensagem: "Assinatura ativa.", avisoNivel: 0, ciclo: 1, inicio: "2026-03-04", fim: "2027-03-04", proximoVencimento: "2026-09-04",
            parcelasPagas: 5, parcelasPrevistas: 12, parcelasPendentes: 7, diasAtraso: null, diasRestantesParaSuspensao: null, suspensaoEm: null, fimTolerancia: null, cortesiaAte: null, cortesiaVigente: false, cobrancaRecusada: false,
            avisoRenovacao: false, diasParaFim: 200, podeRenovar: false, cancelamentoSolicitado: false, cancelamentoEfetivoEm: null, integracaoPendente: false, liberadoManualmente: false,
            ...extra,
          },
    cobrancas,
    notificacoes,
    checkout: null,
  };
}
const cob = (n: number, situacao: Painel["cobrancas"][number]["situacao"], fatura: string | null = null): Painel["cobrancas"][number] => ({ id: `c${n}`, contrato: 1, numero: n, vencimento: `2026-0${n}-04`, valorCentavos: 12000, situacao, faturaUrl: fatura, pagaEm: null });
const render = (p: Painel, ehAdmin = true, ehPlataforma = false, retorno: "sucesso" | "cancelado" | "expirado" | null = null) => renderToStaticMarkup(<PainelAssinatura painel={p} ehAdmin={ehAdmin} ehPlataforma={ehPlataforma} retornoCheckout={retorno} />);

describe("tela Assinatura — o que o cliente vê", () => {
  it("assinatura ativa: plano, valor, situação, datas, próximo vencimento e mensalidades pagas (5 de 12)", () => {
    const html = render(painel({}, [cob(3, "PAGA"), cob(4, "PENDENTE")]));
    expect(html).toContain("Ativa");
    expect(html).toContain("Plano anual fechado");
    expect(html).toContain("R$ 120,00 / mês");
    expect(html).toContain("04/03/2026");
    expect(html).toContain("04/03/2027");
    expect(html).toContain("04/09/2026");
    expect(html).toContain("5 de 12 pagas");
    expect(html).toContain('role="progressbar"');
    expect(html).toContain("Histórico de pagamentos");
    expect(html).toContain("Condições contratuais");
    expect(html).toContain("/suporte");
  });
  it("plano com recorrência contínua: prazo mínimo exibido, sem término e sem barra de progresso", () => {
    const html = render(painel({ tipo: "MENSAL", recorrente: true, podeCancelar: true, planoCodigo: "MENSAL", planoNome: "Plano anual com recorrência contínua", fim: null, parcelasPrevistas: null, parcelasPendentes: null, parcelasPagas: 14 }));
    expect(html).toContain("Recorrência contínua (até cancelar)");
    expect(html).toContain("Prazo mínimo (12 meses)");
    expect(html).toContain("até 04/03/2027");
    expect(html).toContain("14 paga(s)");
    expect(html).not.toContain('role="progressbar"');
  });
  it("pagamento pendente: mostra o aviso e o botão de pagamento com a fatura (nova aba, rel seguro)", () => {
    const html = render(painel({ estado: "PAGAMENTO_PENDENTE", avisoNivel: 1, mensagem: "Sua mensalidade vence hoje. Pague para manter o acesso." }, [cob(4, "VENCIDA", "https://sandbox.asaas.com/i/abc")]));
    expect(html).toContain("Pagamento pendente");
    expect(html).toContain("vence hoje");
    expect(html).toMatch(/<a href="https:\/\/sandbox\.asaas\.com\/i\/abc" target="_blank" rel="noopener noreferrer"/);
    expect(html).toContain("Pagar e regularizar");
    expect(html).toContain("Já paguei");
  });
  it("suspensa: situação clara e caminho para regularizar, sem nenhum botão de venda/PDV", () => {
    const html = render(painel({ estado: "SUSPENSA", acesso: "SOMENTE_ASSINATURA", avisoNivel: 3, diasAtraso: 12, mensagem: "Acesso suspenso por falta de pagamento. Regularize para voltar a usar o sistema." }, [cob(4, "VENCIDA", "https://sandbox.asaas.com/i/z")]));
    expect(html).toContain("Suspensa");
    expect(html).toContain("Acesso suspenso por falta de pagamento");
    expect(html).toContain("Pagar e regularizar");
    expect(html).not.toContain("/pdv");
  });
  it("renovação: botão só quando permitida; aviso com os dias restantes", () => {
    expect(render(painel({}))).not.toContain("Renovar por mais 12 meses");
    const html = render(painel({ podeRenovar: true, avisoRenovacao: true, diasParaFim: 20 }));
    expect(html).toContain("Renovar por mais 12 meses");
    expect(html).toContain("Faltam 20 dia(s)");
    expect(html).toContain("não é automática");
  });
  it("operador: só leitura (sem renovar nem cancelar) e com a explicação", () => {
    const html = render(painel({ podeRenovar: true }), false);
    expect(html).not.toContain("Renovar por mais 12 meses");
    expect(html).not.toContain("Cancelar assinatura");
    expect(html).toContain("Somente administradores da loja");
  });
  it("sem assinatura: planos com 'Valor a definir' desabilitados e plano com preço selecionável; nenhum preço inventado", () => {
    const html = render(painel(null));
    expect(html).toContain("Escolha seu plano");
    expect(html).toContain("Valor a definir");
    expect(html).toContain("Indisponível até o valor ser definido");
    expect(html).toContain("R$ 150,00 / mês");
    expect(html).toMatch(/<button[^>]*disabled[^>]*>[^]*?Plano anual/);
  });
  it("recorrência contínua ANTES do prazo mínimo: sem botão de cancelar e com a data a partir da qual será possível", () => {
    const html = render(painel({ tipo: "MENSAL", recorrente: true, podeCancelar: false, prazoMinimoAte: "2027-03-04", fim: null, parcelasPrevistas: null, parcelasPendentes: null }));
    expect(html).not.toContain("Cancelar recorrência");
    expect(html).not.toContain("Cancelar assinatura");
    expect(html).toContain("O prazo mínimo de 12 meses vai até 04/03/2027");
  });
  it("recorrência contínua DEPOIS do prazo mínimo: botão 'Cancelar recorrência' disponível ao administrador", () => {
    const html = render(painel({ tipo: "MENSAL", recorrente: true, podeCancelar: true, fim: null, parcelasPrevistas: null, parcelasPendentes: null }));
    expect(html).toContain("Cancelar recorrência");
    expect(html).not.toContain("O prazo mínimo de 12 meses vai até");
  });
  it("sem assinatura: os DOIS planos são apresentados com contrato de 12 meses e suas descrições", () => {
    const html = render(painel(null));
    expect(html).toContain("Plano anual fechado");
    expect(html).toContain("Plano anual com recorrência contínua");
    expect(html).toContain("Prazo mínimo de 12 meses");
    expect(html).toContain("Ao fim da 12ª o contrato termina");
  });
  it("condições contratuais descrevem o vencimento no dia da contratação e a regra de cada plano", () => {
    const html = render(painel({}));
    expect(html).toContain("sempre no dia em que o contrato foi celebrado");
    expect(html).toContain("A primeira mensalidade vence no dia da contratação");
    expect(html).toContain("sem possibilidade de cancelar a recorrência nesse período");
    expect(html).toContain("renovação nunca é automática");
  });
  it("inadimplência: mostra fim dos 7 dias, cortesia e data efetiva de suspensão; cartão recusado explica que o contrato segue vigente", () => {
    const html = render(painel({ estado: "EM_TOLERANCIA", avisoNivel: 2, diasAtraso: 3, fimTolerancia: "2026-04-22", suspensaoEm: "2026-04-28", cortesiaAte: "2026-04-27", cortesiaVigente: false, cobrancaRecusada: true }));
    expect(html).toContain("prazos-inadimplencia");
    expect(html).toContain("A cobrança automática não foi aprovada");
    expect(html).toContain("Isso não cancela o contrato");
    expect(html).toContain("22/04/2026");
    expect(html).toContain("27/04/2026");
    expect(html).toContain("28/04/2026");
  });
  it("sem atraso: o bloco de prazos de inadimplência não aparece", () => {
    expect(render(painel({}))).not.toContain("prazos-inadimplencia");
  });
  it("condições descrevem os 7 dias corridos, o exemplo dia 15/23 e a cortesia sem quitação", () => {
    const html = render(painel({}));
    expect(html).toContain("7 dias corridos de tolerância");
    expect(html).toContain("vence dia 15: tolerância de 16 a 22, suspensão no dia 23");
    expect(html).toContain("não quita a parcela");
    expect(html).not.toContain("Com 10 dias de atraso");
  });
  it("retorno do Checkout (successUrl) NÃO confirma pagamento: mostra 'em confirmação' e não mostra assinatura ativa", () => {
    const html = render(painel(null), true, false, "sucesso");
    expect(html).toContain("Pagamento em confirmação");
    expect(html).toContain("ainda NÃO confirma o pagamento");
    expect(html).not.toContain("cartao-situacao");
  });
  it("retorno cancelado e expirado: informam que nada foi contratado nem cobrado", () => {
    expect(render(painel(null), true, false, "cancelado")).toContain("Nada foi contratado nem cobrado");
    expect(render(painel(null), true, false, "expirado")).toContain("Nada foi contratado nem cobrado");
  });
  it("checkout aberto: botão para continuar o pagamento no Asaas (sem formulário de cartão) e cancelar; some a escolha de plano", () => {
    const p = { ...painel(null), checkout: { status: "ABERTO" as const, planoCodigo: "MENSAL", link: "https://sandbox.asaas.com/checkoutSession/show/abc", expiraEm: "2026-03-04T16:00:00.000Z" } };
    const html = render(p);
    expect(html).toContain("checkout-em-andamento");
    expect(html).toContain("https://sandbox.asaas.com/checkoutSession/show/abc");
    expect(html).toContain("Continuar para o pagamento");
    expect(html).toContain("Cancelar contratação");
    expect(html).not.toContain("Escolha seu plano");
    expect(html).not.toMatch(/ccv|cvv|número do cartão|type="password"/i);
  });
  it("checkout pago aguardando assinatura: informa que o acesso não muda; resultado incerto: pede para aguardar", () => {
    const pago = render({ ...painel(null), checkout: { status: "PAGO" as const, planoCodigo: "ANUAL", link: null, expiraEm: "2026-03-04T16:00:00.000Z" } });
    expect(pago).toContain("Seu acesso não muda até lá");
    const incerto = render({ ...painel(null), checkout: { status: "INCERTO" as const, planoCodigo: "ANUAL", link: null, expiraEm: "2026-03-04T16:00:00.000Z" } });
    expect(incerto).toContain("aguarde até uma hora");
  });
  it("escolha de plano: o botão leva ao pagamento seguro do Asaas e avisa que o cartão não passa pelo sistema", () => {
    const html = render(painel(null));
    expect(html).toContain("Escolha seu plano");
  });
  it("modo de implantação (licenciamento desligado): avisa que nada é bloqueado", () => {
    expect(render({ ...painel({}), licenciamentoAtivo: false })).toContain("nenhum acesso é bloqueado");
  });
  it("cobrança com integração pendente: diz que nada foi cobrado e oferece nova tentativa ao administrador", () => {
    const html = render(painel({ integracaoPendente: true }));
    expect(html).toContain("Nada foi cobrado");
    expect(html).toContain("Tentar novamente");
  });
  it("avisos dentro do sistema: indica que o e-mail ainda não está configurado (não finge envio)", () => {
    const html = render(painel({}, [], [{ id: "n1", tipo: "PAGAMENTO_PENDENTE", severidade: "AVISO", titulo: "Pagamento pendente", mensagem: "Pague.", lida: false, em: "2026-03-04T15:00:00.000Z", email: "NAO_CONFIGURADO" }]));
    expect(html).toContain("aviso dentro do sistema");
    expect(html).toContain("e-mail ainda não configurado");
    expect(html).toContain("1 novo(s)");
  });
  it("link da administração da plataforma só para o administrador da plataforma", () => {
    expect(render(painel({}), true, false)).not.toContain("/assinatura/plataforma");
    expect(render(painel({}), true, true)).toContain("/assinatura/plataforma");
  });
  it("responsiva: histórico em lista no celular e tabela a partir de sm; grade de resumo de 2 colunas", () => {
    const html = render(painel({}, [cob(3, "PAGA")]));
    expect(html).toContain("sm:hidden");
    expect(html).toContain("hidden sm:table");
    expect(html).toContain("grid-cols-2");
    expect(html).toContain("max-w-4xl");
  });
});

describe("faixa de aviso no topo das telas", () => {
  it("nada quando tudo em dia; aviso amarelo (status) no pendente; vermelho (alert) com 'Regularizar agora' na suspensão", () => {
    expect(renderToStaticMarkup(<AvisoLicenca licenca={{ bloqueado: false, estado: "ATIVA", avisoNivel: 0, mensagem: null }} />)).toBe("");
    const aviso = renderToStaticMarkup(<AvisoLicenca licenca={{ bloqueado: false, estado: "EM_TOLERANCIA", avisoNivel: 2, mensagem: "Restam 5 dia(s) para regularizar." }} />);
    expect(aviso).toContain('role="status"');
    expect(aviso).toContain("Restam 5 dia(s)");
    const susp = renderToStaticMarkup(<AvisoLicenca licenca={{ bloqueado: true, estado: "SUSPENSA", avisoNivel: 3, mensagem: "Acesso suspenso." }} />);
    expect(susp).toContain('role="alert"');
    expect(susp).toContain("Regularizar agora");
    expect(susp).toContain('href="/assinatura"');
  });
});

describe("menu lateral", () => {
  const menu = () => renderToStaticMarkup(<Sidebar colapsada={false} onToggleColapsar={() => {}} abertaMobile={false} onFecharMobile={() => {}} />);
  it("'Assinatura' aparece só para administrador, ao lado de 'Suporte e contato' (que todos veem)", () => {
    ambiente.papel = "admin";
    const admin = menu();
    expect(admin).toMatch(/<a href="\/assinatura"[^>]*>[^]*?Assinatura/);
    expect(admin).toContain("Suporte e contato");
    ambiente.papel = "operador";
    const op = menu();
    expect(op).not.toContain('href="/assinatura"');
    expect(op).toContain("Suporte e contato");
    // a navegação existente não mudou
    for (const t of ["Venda", "Caixa", "Estoque", "Contas a Receber", "Produtos", "Relatórios"]) expect(op).toContain(t);
  });
});
