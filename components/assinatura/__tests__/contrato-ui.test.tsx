import { describe, it, expect, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import fs from "node:fs";
import path from "node:path";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => {} }), usePathname: () => "/assinatura" }));
vi.mock("next/link", () => ({
  default: ({ href, children, ...r }: { href: string; children: unknown } & Record<string, unknown>) => (
    <a href={href} {...(r as object)}>
      {children as never}
    </a>
  ),
}));
vi.mock("@/components/ui/ToastProvider", () => ({ useToast: () => ({ mostrar: () => {} }) }));
vi.mock("@/components/ui/Modal", () => ({
  Modal: (p: { aberto: boolean; titulo: string; children: unknown }) => (p.aberto ? <section data-modal={p.titulo}>{p.children as never}</section> : null),
}));
vi.mock("@/lib/licenca/actions", () => ({
  atualizarSituacaoPagamentoAction: vi.fn(),
  cancelarCheckoutAction: vi.fn(),
  contratarPlanoAction: vi.fn(),
  marcarNotificacoesLidasAction: vi.fn(),
  renovarContratoAction: vi.fn(),
  retomarIntegracaoAction: vi.fn(),
  simularCancelamentoAction: vi.fn(),
  solicitarCancelamentoAction: vi.fn(),
}));
vi.mock("@/lib/licenca/contrato-actions", () => ({
  aceitarContratoAction: vi.fn(),
  aceitarRenovacaoAction: vi.fn(),
  baixarContratoAceitoAction: vi.fn(),
  baixarPreviaContratoAction: vi.fn(),
  listarContratosAceitosAction: vi.fn(),
  prepararContratoAction: vi.fn(),
  prepararRenovacaoAction: vi.fn(),
}));

import { EtapaContrato, FluxoContrato, podeProsseguir } from "../FluxoContrato";
import { ContratosAceitos } from "../ContratosAceitos";
import { ModalRenovacao } from "../ModalRenovacao";
import { PainelAssinatura } from "../PainelAssinatura";
import { LeituraContrato } from "@/components/contrato/LeituraContrato";
import { contratoDaVersaoVigente, textoCheckboxAceite } from "@/lib/contrato";
import { sha256Hex } from "@/lib/contrato/hash";
import type { PreviaContrato, AceiteResumo } from "@/services/licenca/aceite.service";
import type { PainelAssinatura as Painel } from "@/services/licenca/painel.service";

const montar = (codigo: "ANUAL" | "MENSAL" = "MENSAL", valor = 14900): PreviaContrato => {
  const c = contratoDaVersaoVigente({ plano: { codigo, valorMensalCentavos: valor }, contratante: { nome: "Loja Exemplo Ltda", documento: "11222333000181", email: "loja@exemplo.com" }, dataContratacao: "2026-03-04" });
  return {
    finalidade: "CONTRATACAO",
    versao: c.versao,
    dataVersao: c.dataVersao,
    titulo: c.titulo,
    texto: c.texto,
    sha256: sha256Hex(c.texto),
    checkboxTexto: textoCheckboxAceite(c.versao),
    plano: { codigo, nome: codigo === "ANUAL" ? "Plano A — Anual Fechado" : "Plano B — Anual com Recorrência Contínua", valorMensalCentavos: valor },
    contratante: { nome: "Loja Exemplo Ltda", documento: "11222333000181", email: "loja@exemplo.com" },
    dadosCobranca: { nome: "Loja Exemplo Ltda", documento: "11222333000181", email: "loja@exemplo.com", telefone: "47999990000", cep: "89201001", logradouro: "Rua das Flores", numero: "100", complemento: null, bairro: "Centro", cidade: "Joinville", uf: "SC" },
    dataContratacao: "2026-03-04",
  };
};

const desescapar = (h: string) => h.replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
const noop = () => {};
const etapa = (p: Partial<Parameters<typeof EtapaContrato>[0]> = {}) =>
  renderToStaticMarkup(<EtapaContrato contrato={montar()} aceite={false} pendente={false} onAceite={noop} onBaixar={noop} onVoltar={noop} onProsseguir={noop} {...p} />);

describe("leitura do contrato integral", () => {
  const html = desescapar(etapa());
  const c = montar();

  it("exibe o contrato COMPLETO: todas as linhas do texto, sem resumo nem corte", () => {
    for (const linha of c.texto.split("\n")) if (linha !== "") expect(html, linha.slice(0, 60)).toContain(linha);
    for (let n = 1; n <= 15; n++) expect(html).toContain(`CLÁUSULA ${n} — `);
    expect(html).toContain("Fim do contrato — versão 1.0.0.");
  });

  it("identifica a versão, a data da versão e a impressão digital", () => {
    expect(html).toContain("Versão 1.0.0 · 29/11/2026");
    expect(html).toContain(`SHA-256 ${c.sha256.slice(0, 12)}`);
  });

  it("a área de leitura é rolável, focável pelo teclado e nomeada para leitor de tela", () => {
    expect(html).toContain('role="document"');
    expect(html).toContain('tabindex="0"');
    expect(html).toContain("overflow-y-auto");
    expect(html).toContain('aria-label="Texto integral do contrato, versão 1.0.0"');
  });

  it("mostra claramente qual plano e valor estão sendo contratados", () => {
    expect(html).toContain("Plano B — Anual com Recorrência Contínua — R$ 149,00 / mês");
    expect(desescapar(etapa({ contrato: montar("ANUAL", 9900) }))).toContain("Plano A — Anual Fechado — R$ 99,00 / mês");
  });

  it("oferece o download da versão apresentada antes do aceite", () => {
    expect(html).toContain("Baixar este contrato (PDF)");
  });

  it("é legível no celular: quebra palavras longas e rolagem com altura limitada", () => {
    expect(html).toContain("break-words");
    expect(html).toContain("max-h-[55vh]");
  });

  it("LeituraContrato sozinho renderiza o texto recebido, linha a linha (usado também na renovação e no painel SYSGC)", () => {
    const h = desescapar(renderToStaticMarkup(<LeituraContrato contrato={montar("ANUAL", 9900)} id="x" />));
    expect(h).toContain("Valor da mensalidade: R$ 99,00");
    expect(h).toContain('id="x"');
  });
});

describe("caixa de aceite obrigatória: sem marcar, não prossegue", () => {
  it("a caixa vem DESMARCADA e o botão de prosseguir vem DESABILITADO", () => {
    const h = etapa();
    expect(h).toMatch(/<input[^>]*type="checkbox"[^>]*data-testid="aceite-contrato"/);
    expect(h).not.toMatch(/<input[^>]*type="checkbox"[^>]*checked/);
    expect(/<button[^>]*\sdisabled(=""|\s|>)[^>]*data-testid="botao-prosseguir"|<button[^>]*data-testid="botao-prosseguir"[^>]*\sdisabled(=""|\s|>)/.test(h)).toBe(true);
  });

  it("com a caixa marcada o botão habilita; durante a operação em andamento volta a desabilitar", () => {
    expect(etapa({ aceite: true })).toMatch(/<input[^>]*type="checkbox"[^>]*checked/);
    const tag = (h: string) => h.match(/<button[^>]*data-testid="botao-prosseguir"[^>]*>/)![0];
    const desabilitado = (b: string) => /\sdisabled(=""|\s|>)/.test(b); // o atributo (as classes `disabled:` do Tailwind não contam)
    expect(desabilitado(tag(etapa({ aceite: false })))).toBe(true);
    expect(desabilitado(tag(etapa({ aceite: true })))).toBe(false);
    expect(desabilitado(tag(etapa({ aceite: true, pendente: true })))).toBe(true);
  });

  it("contratação real fechada: contrato segue legível e a caixa existe, mas o botão de prosseguir fica desabilitado, com mensagem", () => {
    const h = etapa({ aceite: true, contratacaoAberta: false });
    expect(h).toContain("contratacao-fechada");
    expect(h).toContain("contratação online ainda não está aberta");
    expect(h).toContain("data-testid=\"aceite-contrato\"");
    const tag = h.match(/<button[^>]*data-testid="botao-prosseguir"[^>]*>/)![0];
    expect(/ disabled(=""| |>)/.test(tag)).toBe(true);
    expect(etapa({ aceite: true })).not.toContain("contratacao-fechada");
  });

  it("podeProsseguir só aceita o booleano true (nenhum valor 'parecido' libera)", () => {
    expect(podeProsseguir(false, false)).toBe(false);
    expect(podeProsseguir(true, false)).toBe(true);
    expect(podeProsseguir(true, true)).toBe(false);
    for (const falso of ["true", 1, "on", {}, null, undefined]) expect(podeProsseguir(falso as unknown as boolean, false)).toBe(false);
  });

  it("o texto da caixa é inequívoco e cita a versão", () => {
    const h = desescapar(etapa());
    expect(h).toContain("Li o contrato integral acima (versão 1.0.0) e aceito todas as suas cláusulas e condições");
  });

  it("o botão deixa claro que o pagamento só vem depois do aceite, e que o cartão não passa por aqui", () => {
    const h = etapa();
    expect(h).toContain("Aceitar o contrato e ir para o pagamento seguro (Asaas)");
    expect(h).toContain("nós não vemos nem guardamos o número do cartão");
  });
});

describe("fluxo de contratação (código-fonte): aceite SEMPRE antes do Checkout", () => {
  const fonte = fs.readFileSync(path.resolve(__dirname, "../FluxoContrato.tsx"), "utf8");

  it("a caixa nasce desmarcada e é redefinida para desmarcada toda vez que o contrato é (re)aberto", () => {
    expect(fonte).toMatch(/useState\(false\)/);
    expect(fonte).toMatch(/setAceite\(false\); \/\/ a caixa começa SEMPRE desmarcada/);
  });

  it("o aceite é registrado no servidor ANTES de pedir o Checkout, e o Checkout só recebe o id do aceite", () => {
    const iAceite = fonte.indexOf("await aceitarContratoAction(");
    const iCheckout = fonte.indexOf("await contratarPlanoAction(");
    expect(iAceite).toBeGreaterThan(0);
    expect(iCheckout).toBeGreaterThan(iAceite);
    expect(fonte).toContain("contratarPlanoAction({ planoCodigo: plano, aceiteId: a.aceiteId })");
    expect(fonte.slice(iAceite, iCheckout)).toMatch(/if \(!a\.sucesso \|\| !a\.aceiteId\) return/); // falhou o aceite: não segue
  });

  it("não há nenhum caminho que chame o Checkout sem passar pelo aceite (nem pela abertura/prévia do contrato)", () => {
    expect((fonte.match(/contratarPlanoAction\(/g) ?? []).length).toBe(1);
    expect(fonte).toMatch(/if \(!plano \|\| !contrato \|\| !aceite\) return;/);
  });

  it("não envia valor, preço nem identificadores ao servidor: só dados digitados, versão, hash e a caixa", () => {
    const dados = fonte.match(/const dados = \(\) => \(\{[^}]*\}\);/)![0];
    expect(dados).toBe('const dados = () => ({ planoCodigo: plano ?? "", ...cobranca, complemento: cobranca.complemento || undefined });');
    const chamada = fonte.match(/aceitarContratoAction\(\{[^}]*\}\)/)![0];
    expect(chamada).toBe("aceitarContratoAction({ ...dados(), versao: contrato.versao, hash: contrato.sha256, aceite: true })");
    expect(fonte).not.toMatch(/organizacaoId|usuarioId|aceiteCondicoes/);
  });
});

describe("FluxoContrato — etapa 1 (planos e dados)", () => {
  const planos: Painel["planos"] = [
    { codigo: "ANUAL", nome: "Plano anual fechado", descricao: "d", valorCentavos: 9900, adesaoCentavos: null, mesesContrato: 12, disponivel: true },
    { codigo: "MENSAL", nome: "Plano anual com recorrência contínua", descricao: "d", valorCentavos: 14900, adesaoCentavos: null, mesesContrato: 12, disponivel: true },
  ];
  const painel = { planos, organizacao: { id: "o", nome: "Loja", temDocumento: false } } as unknown as Painel;

  it("mostra os dois planos e seus valores; ainda não há caixa de aceite nem botão de pagamento", () => {
    const h = renderToStaticMarkup(<FluxoContrato painel={painel} ehAdmin />);
    expect(h).toContain("Plano anual fechado");
    expect(h).toContain("Plano anual com recorrência contínua");
    expect(h).toMatch(/R\$\s99,00/);
    expect(h).not.toContain('type="checkbox"');
    expect(h).not.toContain("ir para o pagamento");
  });

  it("quem não é administrador da loja não consegue escolher plano", () => {
    const h = renderToStaticMarkup(<FluxoContrato painel={painel} ehAdmin={false} />);
    expect(h.match(/<button[^>]*disabled/g)?.length).toBeGreaterThanOrEqual(2);
  });
});

describe("contratos aceitos (cliente): vigente, histórico e download da cópia", () => {
  const lista: AceiteResumo[] = [
    { id: "a2", finalidade: "RENOVACAO", versao: "1.0.0", planoCodigo: "ANUAL", planoNome: "Plano A — Anual Fechado", valorMensalCentavos: 9900, aceiteEm: "2027-02-10T15:00:00.000Z", dataReferencia: "2027-02-10", sha256: "b".repeat(64), contratante: { nome: "Loja", documento: "11222333000181" }, situacao: "EM_CONTRATO", contratoId: "c2", assinaturaId: "s1" },
    { id: "a1", finalidade: "CONTRATACAO", versao: "1.0.0", planoCodigo: "ANUAL", planoNome: "Plano A — Anual Fechado", valorMensalCentavos: 9900, aceiteEm: "2026-03-04T15:00:00.000Z", dataReferencia: "2026-03-04", sha256: "a".repeat(64), contratante: { nome: "Loja", documento: "11222333000181" }, situacao: "EM_CONTRATO", contratoId: "c1", assinaturaId: "s1" },
  ];

  it("lista cada contrato com plano, valor, versão, data, tipo e botão de baixar o PDF; o primeiro é o vigente", () => {
    const h = desescapar(renderToStaticMarkup(<ContratosAceitos contratos={lista} />));
    expect(h.match(/data-testid="contrato-aceito"/g)).toHaveLength(2);
    expect(h.match(/vigente/g)).toHaveLength(1);
    expect(h).toContain("Versão 1.0.0 · aceito em 10/02/2027 · renovação");
    expect(h).toContain("Versão 1.0.0 · aceito em 04/03/2026 · contratação");
    expect(h.match(/Baixar PDF/g)).toHaveLength(2);
    expect(h).toContain("Baixar o contrato aceito, versão 1.0.0, em PDF");
    expect(h).toContain("a".repeat(16));
  });

  it("sem contrato aceito, explica que o contrato é apresentado antes da contratação", () => {
    expect(renderToStaticMarkup(<ContratosAceitos contratos={[]} />)).toContain("Nenhum contrato aceito ainda");
  });
});

describe("tela Assinatura: contratos aceitos ficam disponíveis, inclusive com a assinatura SUSPENSA", () => {
  const base = (extra: Record<string, unknown> = {}): Painel =>
    ({
      licenciamentoAtivo: true,
      asaasConfigurado: true,
      contratacaoAberta: true,
      ambienteAsaas: "sandbox",
      organizacao: { id: "o", nome: "Loja", temDocumento: true },
      planos: [],
      assinatura: { id: "s", planoCodigo: "MENSAL", planoNome: "Plano B", tipo: "MENSAL", recorrente: true, prazoMinimoAte: "2027-03-04", podeCancelar: false, rescisaoAntecipada: true, arrependimentoAte: null, cancelamento: null, valorMensalCentavos: 14900, estado: "SUSPENSA", acesso: "SOMENTE_ASSINATURA", mensagem: "Assinatura suspensa.", avisoNivel: 3, ciclo: 1, inicio: "2026-03-04", fim: null, proximoVencimento: null, parcelasPagas: 0, parcelasPrevistas: null, parcelasPendentes: null, diasAtraso: 20, diasRestantesParaSuspensao: null, suspensaoEm: "2026-03-12", fimTolerancia: "2026-03-11", cortesiaAte: null, cortesiaVigente: false, cobrancaRecusada: false, avisoRenovacao: false, diasParaFim: null, podeRenovar: false, cancelamentoSolicitado: false, cancelamentoEfetivoEm: null, integracaoPendente: false, liberadoManualmente: false },
      cobrancas: [],
      notificacoes: [],
      contratosAceitos: [{ id: "a1", finalidade: "CONTRATACAO", versao: "1.0.0", planoCodigo: "MENSAL", planoNome: "Plano B — Anual com Recorrência Contínua", valorMensalCentavos: 14900, aceiteEm: "2026-03-04T15:00:00.000Z", dataReferencia: "2026-03-04", sha256: "c".repeat(64), contratante: { nome: "Loja", documento: "11222333000181" }, situacao: "EM_CONTRATO", contratoId: "c", assinaturaId: "s" }],
      checkout: null,
      ...extra,
    }) as unknown as Painel;

  it("suspensa: o administrador da loja vê e baixa o contrato aceito", () => {
    const h = renderToStaticMarkup(<PainelAssinatura painel={base()} ehAdmin />);
    expect(h).toContain('data-testid="contratos-aceitos"');
    expect(h).toContain("Baixar PDF");
    expect(h).toContain("Suporte e contato");
  });

  it("o card de contratos é só do administrador da loja (operador não o vê); e nunca aparece o painel da plataforma", () => {
    const h = renderToStaticMarkup(<PainelAssinatura painel={base()} ehAdmin={false} />);
    expect(h).not.toContain('data-testid="contratos-aceitos"');
    expect(h).not.toContain("/plataforma");
  });

  it("o resumo das condições não contradiz o contrato: rescisão antecipada com multa de 20% e descontinuação sem multa", () => {
    const h = desescapar(renderToStaticMarkup(<PainelAssinatura painel={base()} ehAdmin />));
    expect(h).toContain("Rescisão antecipada por sua iniciativa");
    expect(h).toContain("multa de 20% sobre o saldo das mensalidades restantes do período mínimo");
    expect(h).toContain("Se a SYSGC descontinuar o sistema, você fica dispensado das parcelas futuras, sem multa nem indenização");
  });
});

describe("renovação: também exige ler o contrato e marcar a caixa", () => {
  it("o modal fechado não renderiza nada; aberto mostra que o contrato está sendo carregado", () => {
    expect(renderToStaticMarkup(<ModalRenovacao aberto={false} onFechar={noop} onRenovado={noop} />)).toBe("");
    const h = renderToStaticMarkup(<ModalRenovacao aberto onFechar={noop} onRenovado={noop} />);
    expect(h).toContain("Carregando o contrato");
    expect(h).not.toContain('data-testid="aceite-renovacao"'); // a caixa só existe depois de o contrato carregar
  });

  it("o código registra o aceite ANTES de renovar e só renova com o id do aceite", () => {
    const fonte = fs.readFileSync(path.resolve(__dirname, "../ModalRenovacao.tsx"), "utf8");
    expect(fonte.indexOf("await aceitarRenovacaoAction(")).toBeGreaterThan(0);
    expect(fonte.indexOf("await renovarContratoAction(a.aceiteId)")).toBeGreaterThan(fonte.indexOf("await aceitarRenovacaoAction("));
    expect(fonte).toMatch(/setAceite\(false\)/);
    expect(fonte).toMatch(/if \(!contrato \|\| !aceite\) return;/);
    expect(fonte).toContain("disabled={!contrato || !aceite || pendente}");
  });
});
