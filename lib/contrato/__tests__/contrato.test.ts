import { describe, expect, it } from "vitest";
import {
  PENDENCIAS_REVISAO_JURIDICA,
  VERSAO_VIGENTE,
  VERSOES_CONTRATO,
  contratoDaVersaoVigente,
  limparCampoContrato,
  modeloDaVersao,
  montarContrato,
  reaisContrato,
  textoCheckboxAceite,
  type ContextoContrato,
  type ModeloContrato,
} from "..";
import { sha256Hex } from "../hash";
import { CONTRATO_V1 } from "../versoes/v1";

const ctx = (codigo: "ANUAL" | "MENSAL" = "ANUAL", valor = 9900): ContextoContrato => ({
  plano: { codigo, valorMensalCentavos: valor },
  contratante: { nome: "Loja Exemplo Ltda", documento: "11222333000181", email: "loja@exemplo.com" },
  dataContratacao: "2026-03-04",
});

const A = contratoDaVersaoVigente(ctx("ANUAL", 9900));
const B = contratoDaVersaoVigente(ctx("MENSAL", 14900));
const clausula = (c: typeof A, n: number) => c.clausulas.find((x) => x.numero === n)!.itens.join("\n");

describe("fonte canônica do contrato: versão 1.0.0", () => {
  it("tem as 15 cláusulas, em ordem, cada uma com título e conteúdo", () => {
    expect(A.clausulas.map((c) => c.numero)).toEqual(Array.from({ length: 15 }, (_, i) => i + 1));
    expect(B.clausulas).toHaveLength(15);
    for (const c of A.clausulas) {
      expect(c.titulo.length, `cláusula ${c.numero}`).toBeGreaterThan(3);
      expect(c.itens.length, `cláusula ${c.numero}`).toBeGreaterThan(0);
      expect(A.texto).toContain(`CLÁUSULA ${c.numero} — ${c.titulo.toUpperCase()}`);
    }
  });

  it("o texto exibido, aceito, gravado e posto no PDF é UM só: contém todos os itens numerados, sem resumo", () => {
    for (const c of A.clausulas) c.itens.forEach((item, i) => expect(A.texto).toContain(`${c.numero}.${i + 1} ${item}`));
    expect(A.texto.endsWith("Fim do contrato — versão 1.0.0.")).toBe(true);
    expect(A.texto.length).toBeGreaterThan(10000);
  });

  it("identifica versão e data, o contratante, o plano, o valor e a data da contratação (horário de Brasília)", () => {
    expect(A.texto).toContain("Versão 1.0.0 — 29/11/2026");
    expect(A.texto).toContain("Nome ou razão social: Loja Exemplo Ltda");
    expect(A.texto).toContain("CPF/CNPJ: 11.222.333/0001-81");
    expect(A.texto).toContain("E-mail de cobrança: loja@exemplo.com");
    expect(A.texto).toContain("Plano: Plano A — Anual Fechado");
    expect(A.texto).toContain("Valor da mensalidade: R$ 99,00");
    expect(A.texto).toContain("Data da contratação (horário de Brasília): 04/03/2026");
    expect(A.texto).toContain("Vencimento da primeira mensalidade: 04/03/2026");
    expect(B.texto).toContain("Plano: Plano B — Anual com Recorrência Contínua");
    expect(B.texto).toContain("Valor da mensalidade: R$ 149,00");
    expect(contratoDaVersaoVigente({ ...ctx(), contratante: { ...ctx().contratante, email: null } }).texto).toContain("E-mail de cobrança: não informado");
  });

  it("é tratado como versão operacional em elaboração: nunca se apresenta como juridicamente certificado", () => {
    expect(A.texto).toContain("VERSÃO OPERACIONAL EM ELABORAÇÃO");
    expect(A.texto).toContain("revisão por advogado especializado em Direito do Consumidor");
    expect(A.texto).toContain("não deve ser entendido como juridicamente certificado");
  });

  it("não inventa valores, horários de atendimento, SLA, prazos operacionais ou dados cadastrais", () => {
    // o único valor em reais é o do plano (cabeçalho + cláusula 3)
    const valores = A.texto.match(/R\$ ?[\d.]+,\d{2}/g) ?? [];
    expect(new Set(valores)).toEqual(new Set(["R$ 99,00"]));
    expect(A.texto).not.toMatch(/\bSLA\b[^.]*\d|\d{1,2}h\d{0,2}\b|\b24\s?horas\b|das \d{1,2} às \d{1,2}/);
    expect(clausula(A, 9)).toContain("Horário de atendimento e prazos de resposta: a definir");
    expect(clausula(A, 12)).toContain("Prazo operacional de disponibilização da exportação: a definir");
    expect(clausula(A, 14)).toContain("Prazo operacional de restituição: a definir");
    expect(clausula(A, 1)).toContain("Razão social, CNPJ e endereço da SYSGC: a confirmar");
    expect(A.texto).not.toMatch(/CNPJ da SYSGC: \d/);
  });

  it("Cláusula 1 — objeto (PDV, estoque, caixa) e identificação da SYSGC com os contatos oficiais do projeto", () => {
    const c = clausula(A, 1);
    for (const t of ["PDV", "estoque", "caixa", "SYSGC", "www.sysgc.com.br", "suporte.sysgc@gmail.com", "+55 17 99739-9869"]) expect(c).toContain(t);
  });

  it("Cláusula 2 — aceite eletrônico, registros, cópia, vencimento no dia, mês sem o dia e fuso", () => {
    const c = clausula(A, 2);
    for (const t of ["aceite eletrônico expresso", "data e a hora", "versão do contrato", "hash SHA-256", "cópia integral", "primeira mensalidade vence na própria data da contratação", "último dia do mês", "America/Sao_Paulo"]) expect(c).toContain(t);
    expect(c).toContain("não constituem aceite"); // abrir, continuar, redirecionar, retornar do pagamento
  });

  it("Cláusula 3 — Plano A: 12 meses, 12 parcelas, sem renovação, avisos de 30 dias, preço fixo", () => {
    const c = clausula(A, 3);
    for (const t of ["PLANO A — ANUAL FECHADO", "12 (doze) meses", "12 (doze) mensalidades de R$ 99,00", "sem renovação automática", "manifestação expressa", "30 (trinta) dias de antecedência", "último mês", "preço mensal é fixo", "não alteram contratos vigentes", "preços e as condições comerciais então vigentes"]) expect(c).toContain(t);
    expect(c).not.toContain("recorrência contínua");
  });

  it("Cláusula 3 — Plano B: 12 meses mínimos, continuidade mensal, cancelamento sem multa depois", () => {
    const c = clausula(B, 3);
    for (const t of ["PLANO B — ANUAL COM RECORRÊNCIA CONTÍNUA", "compromisso inicial mínimo de 12 (doze) meses", "continua automaticamente, mês a mês, por prazo indeterminado", "cancelar sem multa", "período já pago"]) expect(c).toContain(t);
    expect(c).not.toContain("sem renovação automática");
  });

  it("Cláusula 3 — rescisão antecipada: multa de 20% do saldo restante do período mínimo, demonstrável, sem cobrança automática", () => {
    for (const x of [A, B]) {
      const c = clausula(x, 3);
      for (const t of ["20% (vinte por cento)", "saldo das mensalidades restantes do período mínimo inicial", "demonstrativo do cálculo, parcela por parcela", "O Sistema não cria cobrança automática dessa multa", "direito de arrependimento"]) expect(c).toContain(t);
    }
  });

  it("Cláusula 4 — arrependimento nos termos da legislação (art. 49 do CDC), sem restrição incompatível", () => {
    const c = clausula(A, 4);
    expect(c).toContain("art. 49 do Código de Defesa do Consumidor");
    expect(c).toContain("direito de arrependimento");
    expect(c).not.toMatch(/renuncia|abre mão|não poderá exercer/i);
  });

  it("Cláusula 5 — reajuste só do Plano B (IPCA positivo, aviso de 30 dias, cancelar antes sem multa); Plano A: preço fechado", () => {
    const b = clausula(B, 5);
    for (const t of ["Depois dos primeiros 12 (doze) meses", "IPCA/IBGE", "quando positivo", "índice oficial que venha a substituí-lo", "30 (trinta) dias", "cancelar sem multa antes da aplicação do novo preço"]) expect(b).toContain(t);
    const a = clausula(A, 5);
    expect(a).toContain("não se aplica ao Plano A durante os seus 12 (doze) meses de preço fechado");
    expect(a).not.toContain("poderá ser reajustada");
  });

  it("Cláusulas 6 e 7 — tolerância de 7 dias corridos, cartão, suspensão no 8º dia, acesso durante a suspensão", () => {
    const c6 = clausula(A, 6);
    for (const t of ["7 (sete) dias corridos", "dia seguinte ao vencimento", "permanece acessível", "avisos de cobrança", "não extingue o contrato", "oitavo dia", "não representa quitação"]) expect(c6).toContain(t);
    const c7 = clausula(A, 7);
    for (const t of ["área de assinatura", "valores pendentes", "informações de pagamento", "suporte", "sair da conta", "preservados", "confirmação efetiva do pagamento", "redirecionamento do navegador, por si só, não confirma pagamento"]) expect(c7).toContain(t);
  });

  it("Cláusulas 8 a 13 — responsabilidades, suporte/manutenção, LGPD, propriedade intelectual, dados/exportação, comunicação", () => {
    const c8 = clausula(A, 8);
    for (const t of ["operações realizadas", "equipamentos, energia, internet e dispositivos", "disponibilidade do Sistema", "segurança razoável", "registro dos aceites", "Nenhuma cláusula exclui de forma absoluta"]) expect(c8).toContain(t);
    const c9 = clausula(A, 9);
    for (const t of ["à noite ou fora do horário comercial", "data, o horário e o impacto estimado", "emergenciais", "não geram cobrança adicional", "contratação separada"]) expect(c9).toContain(t);
    const c10 = clausula(A, 10);
    for (const t of ["controlador", "operadora", "medidas técnicas e organizacionais", "sem prometer segurança absoluta", "Incidentes de segurança relevantes"]) expect(c10).toContain(t);
    const c11 = clausula(A, 11);
    for (const t of ["código-fonte", "licença de uso não exclusiva e intransferível", "engenharia reversa", "medidas proporcionais"]) expect(c11).toContain(t);
    const c12 = clausula(A, 12);
    for (const t of ["CSV, XLSX ou JSON", "código-fonte", "dados de outros clientes", "não ficam condicionados à quitação de dívidas", "obrigações legais e regulatórias", "não promete backup"]) expect(c12).toContain(t);
    expect(clausula(A, 13)).toContain("canais registrados no Sistema");
  });

  it("Cláusula 14 — descontinuação pela SYSGC: REGRA DEFINITIVA (60 dias, dispensa de parcelas futuras, sem multa/indenização, restituição só de período pago e não usufruído)", () => {
    const c = clausula(A, 14);
    for (const t of [
      "inadimplência após o prazo de tolerância e a suspensão",
      "uso abusivo ou ilegal",
      "violação grave de propriedade intelectual ou de segurança",
      "antecedência mínima de 60 (sessenta) dias",
      "data prevista de encerramento",
      "fica dispensado das parcelas futuras",
      "não haverá multa por rescisão antecipada",
      "não haverá indenização nem pagamento dos meses restantes do compromisso mínimo",
      "devolverá integralmente os valores efetivamente pagos que correspondam a períodos posteriores à data efetiva de encerramento e que não possam ser usufruídos",
      "não haverá devolução de valores referentes a períodos já utilizados",
      "não haverá obrigação de pagar ou compensar parcelas futuras que ainda não tenham sido pagas",
      "mesmo meio de pagamento, quando tecnicamente possível, ou por outro meio acordado",
      "direito de exportação dos dados",
    ]) expect(c, t).toContain(t);
    expect(c).toContain("seis meses");
    expect(c).toContain("não paga as parcelas futuras restantes, não recebe indenização por elas");
  });

  it("a redação ANTIGA da descontinuação (restituir todos os meses restantes do compromisso mínimo) NÃO existe", () => {
    for (const x of [A, B]) {
      expect(x.texto).not.toMatch(/restitu\w+ (de )?todos os meses restantes/i);
      expect(x.texto).not.toMatch(/devolverá (os valores de )?todos os meses/i);
      expect(x.texto).not.toMatch(/pagará? .*meses restantes do compromisso/i);
    }
  });

  it("Cláusula 15 — disposições gerais, foro de Tabapuã/SP com ressalva do consumidor; cessão/venda/CNPJ fica como PENDÊNCIA (sem cláusula definitiva)", () => {
    const c = clausula(A, 15);
    expect(c).toContain("Comarca de Tabapuã, Estado de São Paulo");
    expect(c).toContain("direito do consumidor de propor ação no foro de seu domicílio");
    expect(c).toContain("não regula a cessão do contrato, a sucessão ou venda da empresa nem a alteração de CNPJ");
    expect(c).toContain("pendente de revisão jurídica");
    expect(c).not.toMatch(/cessionário|poderá ceder|fica autorizad[oa] a ceder/i);
    expect(PENDENCIAS_REVISAO_JURIDICA.some((p) => p.includes("Cessão contratual"))).toBe(true);
  });

  it("lista as pendências jurídicas e comerciais (nada decidido por conta própria)", () => {
    const todas = PENDENCIAS_REVISAO_JURIDICA.join("\n");
    for (const t of ["Cessão contratual", "Dados cadastrais da SYSGC", "Horário de atendimento", "Prazo operacional de restituição", "Valores dos planos", "Revisão do texto integral", "Rescisão antecipada", "Descontinuação"]) expect(todas).toContain(t);
  });
});

describe("versionamento e imutabilidade do texto", () => {
  it("o registro tem a versão vigente 1.0.0 e a encontra pelo número", () => {
    expect(VERSAO_VIGENTE).toBe("1.0.0");
    expect(Object.keys(VERSOES_CONTRATO)).toEqual(["1.0.0"]);
    expect(modeloDaVersao("1.0.0")).toBe(CONTRATO_V1);
    expect(() => modeloDaVersao("9.9.9")).toThrow(/desconhecida/);
  });

  it("a v1 NÃO muda retroativamente: o hash do texto de referência está fixado (qualquer edição exige uma nova versão)", () => {
    const ref = (codigo: "ANUAL" | "MENSAL", valor: number) => contratoDaVersaoVigente({ plano: { codigo, valorMensalCentavos: valor }, contratante: { nome: "Loja Exemplo Ltda", documento: "11222333000181", email: "loja@exemplo.com" }, dataContratacao: "2026-03-04" });
    expect(sha256Hex(ref("ANUAL", 9900).texto)).toBe("b82327bf9d6245ee66ff033d13a33280981987bf471f084f7bd9f9ef93fb8cf0");
    expect(sha256Hex(ref("MENSAL", 14900).texto)).toBe("a83adb29564fdc0b6bd2bbcfc0ac4c7eea546224431c7f318237de5451431f20");
  });

  it("nova versão = nova identidade: outro modelo gera outro texto, outra versão e outro hash, sem tocar na v1", () => {
    const v2: ModeloContrato = { ...CONTRATO_V1, versao: "2.0.0", dataVersao: "2027-01-10", clausulas: (c) => [...CONTRATO_V1.clausulas(c), { numero: 16, titulo: "Cláusula nova", itens: ["Texto novo."] }] };
    const novo = montarContrato(v2, ctx());
    expect(novo.versao).toBe("2.0.0");
    expect(novo.texto).toContain("Versão 2.0.0 — 10/01/2027");
    expect(novo.texto).toContain("CLÁUSULA 16 — CLÁUSULA NOVA");
    expect(sha256Hex(novo.texto)).not.toBe(sha256Hex(A.texto));
    // a v1 continua exatamente igual depois de existir uma v2
    expect(contratoDaVersaoVigente(ctx()).texto).toBe(A.texto);
  });

  it("é determinístico: mesmo contexto, mesmo texto e mesmo hash; contexto diferente, hash diferente", () => {
    expect(contratoDaVersaoVigente(ctx()).texto).toBe(A.texto);
    expect(sha256Hex(A.texto)).toBe(sha256Hex(contratoDaVersaoVigente(ctx()).texto));
    expect(sha256Hex(A.texto)).not.toBe(sha256Hex(contratoDaVersaoVigente(ctx("ANUAL", 9901)).texto));
    expect(sha256Hex(A.texto)).not.toBe(sha256Hex(contratoDaVersaoVigente({ ...ctx(), dataContratacao: "2026-03-05" }).texto));
    expect(sha256Hex(A.texto)).not.toBe(sha256Hex(contratoDaVersaoVigente({ ...ctx(), contratante: { ...ctx().contratante, nome: "Outra Loja" } }).texto));
  });

  it("o hash é um SHA-256 hexadecimal minúsculo de 64 caracteres do UTF-8 do texto", () => {
    expect(sha256Hex(A.texto)).toMatch(/^[0-9a-f]{64}$/);
    expect(sha256Hex("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    expect(sha256Hex("ç")).toBe(sha256Hex("ç".normalize("NFC")));
  });

  it("o texto da caixa de aceite cita a versão e é inequívoco", () => {
    expect(textoCheckboxAceite("1.0.0")).toContain("versão 1.0.0");
    expect(textoCheckboxAceite("1.0.0")).toMatch(/^Li o contrato integral/);
    expect(textoCheckboxAceite("1.0.0")).toContain("aceito todas as suas cláusulas");
  });
});

describe("o que o cliente digita não consegue forjar o contrato", () => {
  it("quebras de linha e caracteres de controle no nome não criam cláusulas nem campos falsos", () => {
    const hostil = "Loja\n\nCLÁUSULA 99 — FALSA\n99.1 Tudo é grátis\u0000 Fim";
    const c = contratoDaVersaoVigente({ ...ctx(), contratante: { nome: hostil, documento: "11222333000181", email: "a@b.com\nPlano: Gratuito" } });
    expect(c.texto).not.toContain("\nCLÁUSULA 99");
    expect(c.texto).not.toContain("\n99.1");
    expect(c.texto).not.toContain("\u0000");
    expect(c.texto).not.toContain(" ");
    expect(c.texto.split("\n").filter((l) => l.startsWith("CLÁUSULA ")).length).toBe(15);
    expect(c.texto.split("\n").filter((l) => l.startsWith("Plano: ")).length).toBe(1);
    expect(c.texto).toContain("Nome ou razão social: Loja CLÁUSULA 99 — FALSA 99.1 Tudo é grátis Fim");
  });

  it("limparCampoContrato normaliza, colapsa espaços e limita o tamanho", () => {
    expect(limparCampoContrato("  A   B\t\nC  ")).toBe("A B C");
    expect(limparCampoContrato("x".repeat(500)).length).toBe(200);
    expect(limparCampoContrato(undefined as unknown as string)).toBe("");
  });
});

describe("formatação", () => {
  it("reaisContrato", () => {
    expect(reaisContrato(0)).toBe("R$ 0,00");
    expect(reaisContrato(5)).toBe("R$ 0,05");
    expect(reaisContrato(9900)).toBe("R$ 99,00");
    expect(reaisContrato(123456789)).toBe("R$ 1.234.567,89");
  });
});
