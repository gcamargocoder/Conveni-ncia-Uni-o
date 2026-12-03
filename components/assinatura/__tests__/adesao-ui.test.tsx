import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

vi.mock("next/navigation", () => ({ usePathname: () => "/pdv" }));
vi.mock("next/link", () => ({ default: ({ href, children }: { href: string; children: React.ReactNode }) => <a href={href}>{children}</a> }));
vi.mock("@/lib/licenca/actions", () => ({ contratarPlanoAction: vi.fn() }));
vi.mock("@/lib/licenca/contrato-actions", () => ({ aceitarContratoAction: vi.fn(), baixarPreviaContratoAction: vi.fn(), prepararContratoAction: vi.fn(), salvarPreCadastroAction: vi.fn(), consultarCepAction: vi.fn() }));
vi.mock("@/lib/plataforma/adesao-actions", () => ({ concederCortesiaAdesaoAction: vi.fn(), listarAdesaoPlataformaAction: vi.fn(async () => ({ sucesso: true, linhas: [] })) }));
vi.mock("@/components/ui/ToastProvider", () => ({ useToast: () => ({ mostrar: vi.fn() }) }));

import { ConteudoAdesao, ModalAdesao } from "../ModalAdesao";
import { StatusAdesao } from "../PainelAssinatura";
import { AvisoLicenca } from "../AvisoLicenca";
import { LinhaAdesao, ROTULO_ETAPA, MENSAGEM_ADESAO_INATIVA } from "@/components/plataforma/AdesaoPlataforma";
import type { LinhaAdesaoPlataforma } from "@/services/licenca/adesao-plataforma.service";

const adesao = { situacao: "EM_PRAZO", exibirModal: true, prazoAte: "2026-03-06T15:00:00.000Z", prazoOriginalAte: "2026-03-06T15:00:00.000Z", prorrogado: false, diasRestantes: 4 };

describe("modal obrigatório de contratação", () => {
  it("diz que a contratação é obrigatória, o prazo restante, a consequência e leva ao pré-cadastro/contratação", () => {
    const html = renderToStaticMarkup(<ModalAdesao adesao={adesao} />);
    expect(html).toContain("Contratação obrigatória");
    expect(html).toContain("4 dias restantes");
    expect(html).toContain("suspenso");
    expect(html).toContain("PDV");
    expect(html).toContain("Fazer o pré-cadastro e contratar");
    expect(html).toContain('href="/assinatura"');
    expect(html).toContain("Lembrar depois");
  });
  it("mostra o prazo original quando há prorrogação", () => {
    const html = renderToStaticMarkup(<ConteudoAdesao adesao={{ ...adesao, prorrogado: true, prazoAte: "2026-03-20T15:00:00.000Z" }} />);
    expect(html).toContain("Prazo original");
    expect(html).toContain("prorrogado pela administração");
  });
  it("não aparece sem exigência (contratado, cortesia, política desligada)", () => {
    expect(renderToStaticMarkup(<ModalAdesao adesao={null} />)).toBe("");
    expect(renderToStaticMarkup(<ModalAdesao adesao={{ ...adesao, exibirModal: false }} />)).toBe("");
  });
  it("a faixa fixa continua mesmo se o modal for fechado: aviso de prazo e de suspensão", () => {
    const aviso = renderToStaticMarkup(<AvisoLicenca licenca={{ bloqueado: false, estado: "ADESAO_EM_PRAZO", avisoNivel: 2, mensagem: "Contratação obrigatória: o prazo para contratar termina em 4 dias.", adesao }} />);
    expect(aviso).toContain("Contratação obrigatória");
    expect(aviso).toContain("Contratar");
    const susp = renderToStaticMarkup(<AvisoLicenca licenca={{ bloqueado: true, estado: "SUSPENSA_FALTA_CONTRATACAO", avisoNivel: 3, mensagem: "Acesso operacional suspenso", adesao }} />);
    expect(susp).toContain("Contratar agora");
  });
});

describe("tela Assinatura: status da adesão e pré-cadastro", () => {
  it("em prazo: mostra data-limite, dias e o que falta no pré-cadastro", () => {
    const html = renderToStaticMarkup(<StatusAdesao adesao={adesao} preCadastro={{ dados: {} as never, completo: false, faltando: ["telefone", "cep"] }} />);
    expect(html).toContain("Contratação obrigatória");
    expect(html).toContain("4 dias restantes");
    expect(html).toContain("falta telefone, CEP");
  });
  it("suspenso: avisa que PDV e operações estão suspensos e que os dados estão preservados", () => {
    const html = renderToStaticMarkup(<StatusAdesao adesao={{ ...adesao, situacao: "SUSPENSA_FALTA_CONTRATACAO", diasRestantes: 0 }} preCadastro={{ dados: {} as never, completo: true, faltando: [] }} />);
    expect(html).toContain("Acesso suspenso: contratação pendente");
    expect(html).toContain("preservados");
    expect(html).toContain("Pré-cadastro completo");
  });
  it("cortesia e pagamento em confirmação têm títulos próprios", () => {
    expect(renderToStaticMarkup(<StatusAdesao adesao={{ ...adesao, situacao: "CORTESIA_INICIAL", prorrogado: true }} preCadastro={null} />)).toContain("prorrogado pela administração");
    expect(renderToStaticMarkup(<StatusAdesao adesao={{ ...adesao, situacao: "PAGAMENTO_EM_CONFIRMACAO" }} preCadastro={null} />)).toContain("Pagamento em confirmação");
  });
});

const linha = (o: Partial<LinhaAdesaoPlataforma> = {}): LinhaAdesaoPlataforma => ({ organizacaoId: "o1", organizacao: "Loja X", etapa: "ADESAO_EM_ANDAMENTO", politicaAtiva: true, preCadastroCompleto: true, preCadastroFaltando: [], exigidaEm: "2026-03-01T15:00:00.000Z", prazoOriginalAte: "2026-03-06T15:00:00.000Z", prazoEfetivoAte: "2026-03-06T15:00:00.000Z", prorrogado: false, diasRestantes: 4, plano: null, estadoAssinatura: null, situacaoPagamento: "Nenhum pagamento confirmado", checkoutStatus: null, cortesias: [], historico: [], ...o });
const tabela = (l: LinhaAdesaoPlataforma, f?: () => void) => renderToStaticMarkup(<table><tbody><LinhaAdesao l={l} onCortesia={f} /></tbody></table>);

describe("painel SYSGC: adesão dos clientes", () => {
  it("os onze estados comerciais têm rótulo", () => {
    expect(Object.keys(ROTULO_ETAPA)).toHaveLength(11);
  });
  it("mostra prazo original, prazo efetivo, dias restantes, plano e pagamento; oferece cortesia de adesão", () => {
    const html = tabela(linha(), () => {});
    expect(html).toContain("Adesão em andamento");
    expect(html).toContain("Prazo original");
    expect(html).toContain("Prazo efetivo");
    expect(html).toContain("Restam: 4 dia(s)");
    expect(html).toContain("Nenhum pagamento confirmado");
    expect(html).toContain("Cortesia de adesão");
  });
  it("prorrogado é sinalizado; cliente já contratado não recebe botão de cortesia de adesão", () => {
    expect(tabela(linha({ prorrogado: true }), () => {})).toContain("(prorrogado)");
    const contratado = tabela(linha({ etapa: "ASSINATURA_REGULAR", plano: "Plano anual", situacaoPagamento: "1 parcela(s) paga(s)" }), () => {});
    expect(contratado).toContain("Assinatura regular");
    expect(contratado).not.toContain("Cortesia de adesão");
  });
  it("política desligada tem aviso próprio", () => {
    expect(MENSAGEM_ADESAO_INATIVA).toMatch(/DESLIGADA/);
  });
});
