import { describe, it, expect } from "vitest";
import { enderecoEmUmaLinha, normalizarCep, normalizarNumero, normalizarTelefone, primeiroErro, validarDadosCobranca, UFS } from "../dados-cobranca";

const ok = { nome: "  Loja   Exemplo  Ltda ", documento: "529.982.247-25", email: " Loja@Exemplo.com ", telefone: "(47) 99999-0000", cep: "89201-001", logradouro: "Rua das Flores", numero: "100", complemento: "", bairro: "Centro", cidade: "Joinville", uf: "sc" };

describe("dados de cobrança: validação (servidor e tela usam a mesma função)", () => {
  it("normaliza e aceita dados completos (pessoa física)", () => {
    const r = validarDadosCobranca(ok);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.dados).toEqual({ nome: "Loja Exemplo Ltda", documento: "52998224725", email: "loja@exemplo.com", telefone: "47999990000", cep: "89201001", logradouro: "Rua das Flores", numero: "100", complemento: null, bairro: "Centro", cidade: "Joinville", uf: "SC" });
  });
  it("aceita pessoa jurídica (CNPJ) com complemento", () => {
    const r = validarDadosCobranca({ ...ok, documento: "11.222.333/0001-81", complemento: "Sala 2" });
    expect(r.ok && r.dados.documento).toBe("11222333000181");
    expect(r.ok && r.dados.complemento).toBe("Sala 2");
  });
  it("cada campo obrigatório vazio gera o seu erro; o complemento é o único opcional", () => {
    for (const campo of ["nome", "documento", "email", "telefone", "cep", "logradouro", "numero", "bairro", "cidade", "uf"] as const) {
      const r = validarDadosCobranca({ ...ok, [campo]: "" });
      expect(r.ok, campo).toBe(false);
      if (!r.ok) expect(r.erros[campo], campo).toBeTruthy();
    }
    expect(validarDadosCobranca({ ...ok, complemento: undefined }).ok).toBe(true);
  });
  it("nunca preenche valores sozinho: entrada nula, indefinida ou de tipo errado é recusada", () => {
    expect(validarDadosCobranca({}).ok).toBe(false);
    expect(validarDadosCobranca({ ...ok, telefone: null, cep: undefined, numero: 123 as never }).ok).toBe(false);
    const r = validarDadosCobranca({});
    if (!r.ok) expect(Object.keys(r.erros).sort()).toEqual(["bairro", "cep", "cidade", "documento", "email", "logradouro", "nome", "numero", "telefone", "uf"]);
  });
  it("CPF/CNPJ inválido, e-mail inválido e UF inexistente", () => {
    expect(validarDadosCobranca({ ...ok, documento: "11111111111" }).ok).toBe(false);
    expect(validarDadosCobranca({ ...ok, documento: "123" }).ok).toBe(false);
    expect(validarDadosCobranca({ ...ok, email: "sem-arroba" }).ok).toBe(false);
    expect(validarDadosCobranca({ ...ok, uf: "XX" }).ok).toBe(false);
    expect(UFS).toHaveLength(27);
  });
  it("caracteres de controle e quebras de linha são limpos (nem U+0000 chega ao banco)", () => {
    const r = validarDadosCobranca({ ...ok, logradouro: "Rua\u0000 das\nFlores\t", bairro: "Cen\u0007tro" });
    expect(r.ok && r.dados.logradouro).toBe("Rua das Flores");
    expect(r.ok && r.dados.bairro).toBe("Cen tro");
  });
  it("tamanhos são limitados", () => {
    const r = validarDadosCobranca({ ...ok, nome: "a".repeat(500), logradouro: "b".repeat(500), complemento: "c".repeat(500) });
    expect(r.ok && r.dados.nome.length).toBe(200);
    expect(r.ok && r.dados.logradouro.length).toBe(120);
    expect(r.ok && r.dados.complemento!.length).toBe(60);
  });
  it("primeiroErro devolve a primeira mensagem na ordem do formulário", () => {
    const r = validarDadosCobranca({ ...ok, cep: "1", telefone: "1" });
    expect(!r.ok && primeiroErro(r.erros)).toMatch(/telefone/i);
  });
});

describe("telefone, CEP e número", () => {
  it("telefone: fixo (10) e celular (11) com DDD; aceita máscara e +55; recusa curto, DDD inválido e celular sem 9", () => {
    expect(normalizarTelefone("(47) 3333-4444")).toBe("4733334444");
    expect(normalizarTelefone("47 99999-0000")).toBe("47999990000");
    expect(normalizarTelefone("+55 47 99999-0000")).toBe("47999990000");
    expect(normalizarTelefone("5547999990000")).toBe("47999990000");
    for (const ruim of ["", "123", "99999-0000", "(47) 9999-00", "(07) 99999-0000", "(47) 89999-0000", "(47) 1333-4444", "abc", "47999990000123"]) expect(normalizarTelefone(ruim), ruim).toBeNull();
  });
  it("CEP: 8 dígitos, com ou sem máscara; recusa o resto", () => {
    expect(normalizarCep("89201-001")).toBe("89201001");
    expect(normalizarCep("89.201-001")).toBe("89201001");
    for (const ruim of ["", "1234", "123456789", "00000000", "abcdefgh", null, undefined]) expect(normalizarCep(ruim), String(ruim)).toBeNull();
  });
  it('número: aceita "S/N" em qualquer grafia, números e letras; recusa vazio e texto absurdo', () => {
    for (const sn of ["S/N", "s/n", "sn", "SN", "sem número", "Sem Numero"]) expect(normalizarNumero(sn), sn).toBe("S/N");
    expect(normalizarNumero("100")).toBe("100");
    expect(normalizarNumero("12a")).toBe("12A");
    expect(normalizarNumero("km 5")).toBe("KM 5");
    for (const ruim of ["", "   ", "!!!", "#"]) expect(normalizarNumero(ruim), ruim).toBeNull();
  });
  it("endereço em uma linha", () => {
    const r = validarDadosCobranca({ ...ok, complemento: "Sala 2" });
    expect(r.ok && enderecoEmUmaLinha(r.dados)).toBe("Rua das Flores, 100 - Sala 2, Centro, Joinville/SC, CEP 89201-001");
  });
});
