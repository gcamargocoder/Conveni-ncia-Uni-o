import { describe, it, expect, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import fs from "node:fs";
import path from "node:path";

vi.mock("@/components/ui/ToastProvider", () => ({ useToast: () => ({ mostrar: () => {} }) }));
vi.mock("@/lib/licenca/contrato-actions", () => ({
  consultarCepAction: vi.fn(),
  aceitarContratoAction: vi.fn(),
  baixarPreviaContratoAction: vi.fn(),
  prepararContratoAction: vi.fn(),
}));
vi.mock("@/lib/licenca/actions", () => ({ contratarPlanoAction: vi.fn() }));

import { COBRANCA_VAZIA, DadosCobrancaForm, errosDaTela } from "../DadosCobrancaForm";

const RAIZ = path.resolve(__dirname, "../../..");
const ler = (rel: string) => fs.readFileSync(path.join(RAIZ, rel), "utf8");

describe("etapa de dados de cobrança (antes do contrato)", () => {
  it("mostra todos os campos exigidos (nome, CPF/CNPJ, e-mail, telefone, CEP, rua, número/S/N, complemento opcional, bairro, cidade, UF) e o botão de CEP", () => {
    const h = renderToStaticMarkup(<DadosCobrancaForm valores={COBRANCA_VAZIA} onChange={() => {}} />);
    for (const rotulo of ["Nome completo ou razão social", "CPF ou CNPJ", "Telefone com DDD", "E-mail", "CEP", "Rua / logradouro", "Número (ou &quot;S/N&quot;)", "Complemento (opcional)", "Bairro", "Cidade", "Estado (UF)"]) {
      expect(h, rotulo).toContain(rotulo);
    }
    expect(h).toContain('data-testid="botao-buscar-cep"');
    expect(h.match(/<option/g)!.length).toBe(28); // "Selecione" + 27 UFs
  });
  it("nunca pede dados de cartão", () => {
    const h = renderToStaticMarkup(<DadosCobrancaForm valores={COBRANCA_VAZIA} onChange={() => {}} />);
    expect(h).toMatch(/Nunca pedimos nem guardamos o número do cartão/);
    const semAviso = h.replace(/<p[^>]*>[^<]*Nunca pedimos[^<]*<\/p>/, "");
    expect(semAviso).not.toMatch(/cart[ãa]o|CVV|CVC|validade/i); // nenhum campo ou rótulo de cartão
    expect(ler("components/assinatura/DadosCobrancaForm.tsx")).not.toMatch(/creditCard|ccv|cardNumber/i);
  });
  it("os erros só aparecem depois da primeira tentativa de avançar; e listam o que falta", () => {
    expect(renderToStaticMarkup(<DadosCobrancaForm valores={COBRANCA_VAZIA} onChange={() => {}} />)).not.toContain("Informe o telefone");
    const h = renderToStaticMarkup(<DadosCobrancaForm valores={COBRANCA_VAZIA} onChange={() => {}} mostrarErros />);
    expect(h).toMatch(/telefone válido com DDD/);
    expect(h).toMatch(/CEP inválido/);
    expect(h).toMatch(/Informe o bairro/);
    expect(Object.keys(errosDaTela(COBRANCA_VAZIA))).toHaveLength(10);
    expect(Object.keys(errosDaTela({ ...COBRANCA_VAZIA, nome: "Loja X", documento: "52998224725", email: "a@b.com", telefone: "47999990000", cep: "89201001", logradouro: "Rua X", numero: "S/N", bairro: "Centro", cidade: "Joinville", uf: "SC" }))).toHaveLength(0);
  });
  it("tudo é editável: preencher pelo CEP não trava os campos (nenhum readOnly/disabled fixo) e a consulta falha sem impedir o manual", () => {
    const f = ler("components/assinatura/DadosCobrancaForm.tsx");
    expect(f).not.toMatch(/readOnly/);
    expect(f).toMatch(/Preencha o endereço manualmente/);
    expect(f).toMatch(/\|\| valores\.logradouro/); // o que o cliente já digitou é mantido quando o CEP não traz o campo
  });
  it("o fluxo só leva ao contrato com todos os dados válidos, e o aceite continua antes do Checkout", () => {
    const f = ler("components/assinatura/FluxoContrato.tsx");
    const iLer = f.indexOf("function lerContrato()");
    expect(iLer).toBeGreaterThan(0);
    expect(f.slice(iLer, f.indexOf("function voltar()"))).toMatch(/errosDaTela\(cobranca\)/);
    expect(f).toMatch(/Preencha todos os dados de cobrança obrigatórios/);
    expect(f.indexOf("await aceitarContratoAction(")).toBeLessThan(f.indexOf("await contratarPlanoAction("));
    expect(f).toContain("data-testid=\"resumo-dados-cobranca\"");
  });
});

describe("aviso da recorrência interrompida na tela Assinatura", () => {
  it("o painel do cliente mostra o prazo, a data de suspensão e como regularizar (sem prometer troca de cartão)", () => {
    const f = ler("components/assinatura/PainelAssinatura.tsx");
    expect(f).toContain('data-testid="recorrencia-interrompida"');
    expect(f).toMatch(/Prazo para regularizar/);
    expect(f).toMatch(/fale com o suporte para reativar a cobrança/);
    expect(f).not.toMatch(/atualizar o cartão aqui|trocar o cartão aqui/i);
  });
});
