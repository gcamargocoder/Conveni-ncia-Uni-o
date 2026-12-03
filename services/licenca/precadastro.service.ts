import { prisma } from "../prisma/client";
import { somenteDigitos } from "@/lib/licenca/documento";
import { limparTexto, normalizarCep, normalizarNumero, normalizarTelefone, validarDadosCobranca, type CampoCobranca, type DadosCobrancaEntrada } from "@/lib/licenca/dados-cobranca";
import { LicencaErro } from "./erro";
import { registrarHistorico } from "./nucleo";

/**
 * PRÉ-CADASTRO da organização (dados do contratante e de cobrança). Reaproveita as colunas que a organização já tem — nunca cria outra
 * organização — e pode ser salvo aos poucos ("salvar e continuar depois"). Não é contratação, não é aceite e não é pagamento: serve
 * para preencher a tela e para conferir que nada obrigatório falta antes do contrato. Tudo é validado no servidor.
 */

const CAMPOS: CampoCobranca[] = ["nome", "documento", "email", "telefone", "cep", "logradouro", "numero", "complemento", "bairro", "cidade", "uf"];
const OBRIGATORIOS = CAMPOS.filter((c) => c !== "complemento");

export interface PreCadastro {
  nome: string;
  documento: string;
  email: string;
  telefone: string;
  cep: string;
  logradouro: string;
  numero: string;
  complemento: string;
  bairro: string;
  cidade: string;
  uf: string;
}

export interface SituacaoPreCadastro {
  dados: PreCadastro;
  completo: boolean;
  faltando: CampoCobranca[];
}

type OrgDados = { nome: string; documento: string | null; email_cobranca: string | null; telefone: string | null; cep: string | null; logradouro: string | null; numero: string | null; complemento: string | null; bairro: string | null; cidade: string | null; uf: string | null };

export function preCadastroDaOrganizacao(o: OrgDados): SituacaoPreCadastro {
  const dados: PreCadastro = {
    nome: o.nome ?? "",
    documento: o.documento ?? "",
    email: o.email_cobranca ?? "",
    telefone: o.telefone ?? "",
    cep: o.cep ?? "",
    logradouro: o.logradouro ?? "",
    numero: o.numero ?? "",
    complemento: o.complemento ?? "",
    bairro: o.bairro ?? "",
    cidade: o.cidade ?? "",
    uf: o.uf ?? "",
  };
  const v = validarDadosCobranca(dados);
  const faltando = v.ok ? [] : OBRIGATORIOS.filter((c) => c in v.erros);
  return { dados, completo: v.ok, faltando };
}

export async function obterPreCadastro(organizacaoId: string): Promise<SituacaoPreCadastro> {
  const o = await prisma.organizacao.findUnique({ where: { id: organizacaoId } });
  if (!o) throw new LicencaErro("Organização não encontrada.", "ORGANIZACAO_INEXISTENTE");
  return preCadastroDaOrganizacao(o);
}

/**
 * Salva os campos INFORMADOS (vazios não apagam o que já existe). Campo informado e inválido recusa a gravação inteira, com a mensagem do
 * campo. Documento já usado por OUTRA organização é recusado (sem duplicar cadastro).
 */
export async function salvarPreCadastro(p: { organizacaoId: string; entrada: DadosCobrancaEntrada; usuarioId: string | null }): Promise<SituacaoPreCadastro> {
  const entrada = (p.entrada ?? {}) as Record<string, unknown>;
  const informados = CAMPOS.filter((c) => String(entrada[c] ?? "").trim() !== "");
  if (informados.length === 0) throw new LicencaErro("Preencha ao menos um campo para salvar.", "PRECADASTRO_VAZIO");
  const v = validarDadosCobranca(entrada as DadosCobrancaEntrada);
  const erros = v.ok ? {} : v.erros;
  const invalido = informados.find((c) => c in erros);
  if (invalido) throw new LicencaErro((erros as Record<string, string>)[invalido], "PRECADASTRO_INVALIDO");
  // valores já normalizados pelo validador (só dígitos em documento/telefone/CEP etc.) — com os vazios completados só para validar
  const norm = v.ok ? v.dados : null;
  const parcial = (c: CampoCobranca): string | null | undefined => {
    if (!informados.includes(c)) return undefined;
    if (norm) return norm[c] as string | null;
    return normalizarIsolado(c, String(entrada[c]));
  };

  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(90210001)`;
    const org = await tx.organizacao.findUnique({ where: { id: p.organizacaoId } });
    if (!org) throw new LicencaErro("Organização não encontrada.", "ORGANIZACAO_INEXISTENTE");
    const doc = parcial("documento");
    if (doc) {
      const outra = await tx.organizacao.findFirst({ where: { documento: doc, id: { not: org.id } }, select: { id: true } });
      if (outra) throw new LicencaErro("Já existe um cadastro com este CPF/CNPJ. Fale com o suporte para regularizar.", "DOCUMENTO_DUPLICADO");
    }
    const data: Record<string, string | null> = {};
    const mapa: Record<string, string> = { nome: "nome", documento: "documento", email: "email_cobranca", telefone: "telefone", cep: "cep", logradouro: "logradouro", numero: "numero", complemento: "complemento", bairro: "bairro", cidade: "cidade", uf: "uf" };
    for (const c of informados) {
      const val = parcial(c);
      if (val !== undefined) data[mapa[c]] = val;
    }
    const atualizada = await tx.organizacao.update({ where: { id: org.id }, data });
    const s = preCadastroDaOrganizacao(atualizada);
    await registrarHistorico(tx, { organizacaoId: org.id, tipo: "ACAO", origem: "CLIENTE", acao: "PRECADASTRO_SALVO", usuarioId: p.usuarioId, motivo: s.completo ? "Pré-cadastro completo." : "Pré-cadastro salvo (incompleto).", detalhes: { campos: informados, completo: s.completo, faltando: s.faltando } });
    return s;
  });
}

/** Normalização de um campo isolado quando o conjunto ainda está incompleto (o validador só devolve dados quando TUDO é válido). */
function normalizarIsolado(c: CampoCobranca, v: string): string | null {
  switch (c) {
    case "documento":
      return somenteDigitos(v);
    case "telefone":
      return normalizarTelefone(v);
    case "cep":
      return normalizarCep(v);
    case "numero":
      return normalizarNumero(v);
    case "email":
      return limparTexto(v, 254).toLowerCase();
    case "uf":
      return limparTexto(v, 2).toUpperCase();
    default:
      return limparTexto(v, 200);
  }
}
