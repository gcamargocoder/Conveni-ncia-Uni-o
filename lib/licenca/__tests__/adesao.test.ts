import { describe, expect, it } from "vitest";
import { avaliarAdesao, DIAS_PRAZO_ADESAO, MS_DIA, prazoDaAdesao, somarDias, mensagemAdesaoEmPrazo, MENSAGEM_ADESAO_SUSPENSA } from "../adesao";
import { adesaoObrigatoriaAtiva } from "../config";

const T0 = new Date("2026-03-01T15:00:00Z");
const base = { ativa: true, contratado: false, pagamentoEmConfirmacao: false, prazoOriginalAte: null as Date | null, cortesiaAte: null as Date | null, agora: T0 };
const env = (o: Record<string, string | undefined>) => o as unknown as NodeJS.ProcessEnv;

describe("adesão obrigatória — regra pura", () => {
  it("o prazo é de exatamente 5 dias corridos", () => {
    expect(DIAS_PRAZO_ADESAO).toBe(5);
    expect(prazoDaAdesao(T0).getTime()).toBe(T0.getTime() + 5 * MS_DIA);
    expect(somarDias(T0, 365).getTime()).toBe(T0.getTime() + 365 * MS_DIA);
  });
  it("política desligada ou cliente contratado: sem exigência, sem modal, sem bloqueio", () => {
    expect(avaliarAdesao({ ...base, ativa: false })).toMatchObject({ situacao: "INATIVA", bloqueado: false, exibirModal: false, deveIniciar: false });
    expect(avaliarAdesao({ ...base, contratado: true, prazoOriginalAte: prazoDaAdesao(new Date(T0.getTime() - 30 * MS_DIA)) })).toMatchObject({ situacao: "CONTRATADA", bloqueado: false, exibirModal: false });
  });
  it("não iniciado: manda iniciar agora e mostra 5 dias; ainda não bloqueia", () => {
    const r = avaliarAdesao(base);
    expect(r).toMatchObject({ situacao: "PRAZO_NAO_INICIADO", deveIniciar: true, exibirModal: true, bloqueado: false, diasRestantes: 5 });
  });
  it("em prazo → no vencimento exato → suspenso; dias restantes arredondam para cima", () => {
    const prazo = prazoDaAdesao(T0);
    expect(avaliarAdesao({ ...base, prazoOriginalAte: prazo, agora: new Date(prazo.getTime() - 1) })).toMatchObject({ situacao: "EM_PRAZO", bloqueado: false, exibirModal: true, diasRestantes: 1 });
    expect(avaliarAdesao({ ...base, prazoOriginalAte: prazo, agora: new Date(T0.getTime() + 2 * MS_DIA) })).toMatchObject({ situacao: "EM_PRAZO", diasRestantes: 3 });
    expect(avaliarAdesao({ ...base, prazoOriginalAte: prazo, agora: prazo })).toMatchObject({ situacao: "SUSPENSA_FALTA_CONTRATACAO", bloqueado: true, exibirModal: false, restanteMs: 0, diasRestantes: 0 });
  });
  it("cortesia vigente suspende a obrigação e o modal sem apagar o prazo original; ao expirar volta a valer", () => {
    const prazo = prazoDaAdesao(T0);
    const cortesiaAte = somarDias(prazo, 10);
    const durante = avaliarAdesao({ ...base, prazoOriginalAte: prazo, cortesiaAte, agora: new Date(prazo.getTime() + MS_DIA) });
    expect(durante).toMatchObject({ situacao: "CORTESIA_INICIAL", bloqueado: false, exibirModal: false, prorrogado: true });
    expect(durante.prazoOriginalAte).toEqual(prazo);
    expect(durante.prazoEfetivoAte).toEqual(cortesiaAte);
    expect(avaliarAdesao({ ...base, prazoOriginalAte: prazo, cortesiaAte, agora: cortesiaAte })).toMatchObject({ situacao: "SUSPENSA_FALTA_CONTRATACAO", bloqueado: true });
  });
  it("cortesia antes de começar: depois dela o prazo ainda precisa ser iniciado", () => {
    const cortesiaAte = somarDias(T0, 10);
    expect(avaliarAdesao({ ...base, cortesiaAte })).toMatchObject({ situacao: "CORTESIA_INICIAL", deveIniciar: false, exibirModal: false });
    expect(avaliarAdesao({ ...base, cortesiaAte, agora: cortesiaAte })).toMatchObject({ situacao: "PRAZO_NAO_INICIADO", deveIniciar: true });
  });
  it("pagamento informado e ainda sem contrato: não suspende e não mostra modal (depois do prazo também)", () => {
    const prazo = prazoDaAdesao(T0);
    expect(avaliarAdesao({ ...base, prazoOriginalAte: prazo, pagamentoEmConfirmacao: true, agora: somarDias(prazo, 3) })).toMatchObject({ situacao: "PAGAMENTO_EM_CONFIRMACAO", bloqueado: false, exibirModal: false });
  });
  it("mensagens deixam claras a consequência e o que fazer", () => {
    expect(mensagemAdesaoEmPrazo(3)).toMatch(/3 dias/);
    expect(mensagemAdesaoEmPrazo(1)).toMatch(/hoje ou amanhã/);
    expect(MENSAGEM_ADESAO_SUSPENSA).toMatch(/suspenso/);
    expect(MENSAGEM_ADESAO_SUSPENSA).toMatch(/Assinatura/);
  });
});

describe("ADESAO_OBRIGATORIA_ATIVA: fechada por padrão e só com a contratação real aberta", () => {
  it("ausente, vazio ou diferente de \"true\" → desligada", () => {
    for (const v of [undefined, "", "false", "TRUE", "1", " true"]) expect(adesaoObrigatoriaAtiva(env({ ADESAO_OBRIGATORIA_ATIVA: v }))).toBe(false);
  });
  it("em produção exige também CONTRATACAO_REAL_ATIVA=true; no Sandbox basta a própria variável", () => {
    expect(adesaoObrigatoriaAtiva(env({ ADESAO_OBRIGATORIA_ATIVA: "true", ASAAS_AMBIENTE: "production" }))).toBe(false);
    expect(adesaoObrigatoriaAtiva(env({ ADESAO_OBRIGATORIA_ATIVA: "true", ASAAS_AMBIENTE: "production", CONTRATACAO_REAL_ATIVA: "true" }))).toBe(true);
    expect(adesaoObrigatoriaAtiva(env({ ADESAO_OBRIGATORIA_ATIVA: "true", ASAAS_AMBIENTE: "sandbox" }))).toBe(true);
  });
  it("é independente de LICENCIAMENTO_ATIVO", () => {
    expect(adesaoObrigatoriaAtiva(env({ ADESAO_OBRIGATORIA_ATIVA: "true", LICENCIAMENTO_ATIVO: "false" }))).toBe(true);
    expect(adesaoObrigatoriaAtiva(env({ LICENCIAMENTO_ATIVO: "true" }))).toBe(false);
  });
});
