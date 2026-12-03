import { prisma } from "../prisma/client";
import { adesaoObrigatoriaAtiva } from "@/lib/licenca/config";
import { consultarAdesao } from "./adesao.service";
import { preCadastroDaOrganizacao } from "./precadastro.service";
import { rotuloDoPlano } from "@/lib/licenca/contrato";
import { hojeLocal } from "@/lib/utils/fuso";

/** Etapa comercial do cliente, vista pela PLATAFORMA (SYSGC). Só leitura. */
export type EtapaComercial =
  | "PRECADASTRO_PENDENTE"
  | "PRAZO_NAO_INICIADO"
  | "ADESAO_EM_ANDAMENTO"
  | "CONTRATACAO_INICIADA"
  | "PAGAMENTO_AGUARDANDO_CONFIRMACAO"
  | "CORTESIA_INICIAL_ATIVA"
  | "SUSPENSA_FALTA_CONTRATACAO"
  | "CONTRATACAO_CONFIRMADA"
  | "ASSINATURA_REGULAR"
  | "SUSPENSA_INADIMPLENCIA"
  | "CORTESIA_ASSINATURA";

export interface LinhaAdesaoPlataforma {
  organizacaoId: string;
  organizacao: string;
  etapa: EtapaComercial;
  politicaAtiva: boolean;
  preCadastroCompleto: boolean;
  preCadastroFaltando: string[];
  exigidaEm: string | null;
  prazoOriginalAte: string | null;
  prazoEfetivoAte: string | null;
  prorrogado: boolean;
  diasRestantes: number | null;
  plano: string | null;
  estadoAssinatura: string | null;
  situacaoPagamento: string;
  checkoutStatus: string | null;
  cortesias: { id: string; dias: number; justificativa: string; em: string; limiteAnterior: string | null; limiteResultante: string; prazoOriginalAte: string | null }[];
  historico: { em: string; acao: string; motivo: string | null; origem: string }[];
}

const ACOES_ADESAO = ["ADESAO_PRAZO_INICIADO", "ADESAO_CORTESIA_CONCEDIDA", "ADESAO_CONCLUIDA", "PRECADASTRO_SALVO"];

export async function listarAdesoesPlataforma(agora: Date = new Date()): Promise<LinhaAdesaoPlataforma[]> {
  const orgs = await prisma.organizacao.findMany({ orderBy: { created_at: "asc" } });
  const hoje = hojeLocal(agora);
  const ativa = adesaoObrigatoriaAtiva();
  const linhas: LinhaAdesaoPlataforma[] = [];
  for (const o of orgs) {
    const [ad, pre, ass, checkout, cortesias, hist, cortesiaAssinatura] = await Promise.all([
      consultarAdesao(o.id, { agora, ativa }),
      Promise.resolve(preCadastroDaOrganizacao(o)),
      prisma.assinatura.findFirst({ where: { organizacao_id: o.id }, orderBy: { created_at: "desc" }, include: { plano: true, cobrancas: { select: { status: true } } } }),
      prisma.licencaCheckout.findFirst({ where: { organizacao_id: o.id }, orderBy: { created_at: "desc" }, select: { status: true } }),
      prisma.licencaAdesaoCortesia.findMany({ where: { organizacao_id: o.id }, orderBy: { created_at: "desc" } }),
      prisma.licencaHistorico.findMany({ where: { organizacao_id: o.id, acao: { in: ACOES_ADESAO } }, orderBy: { created_at: "desc" }, take: 30 }),
      prisma.licencaCortesia.count({ where: { assinatura: { organizacao_id: o.id }, limite_resultante: { gte: new Date(`${hoje}T00:00:00Z`) } } }),
    ]);
    const pagas = ass?.cobrancas.filter((c) => c.status === "CONFIRMADA").length ?? 0;
    const contratado = ad.situacao === "CONTRATADA" || ad.concluidaEm !== null || pagas > 0;
    let etapa: EtapaComercial;
    if (contratado) {
      if (ass?.estado === "SUSPENSA") etapa = "SUSPENSA_INADIMPLENCIA";
      else if (cortesiaAssinatura > 0 && ass?.estado === "EM_TOLERANCIA") etapa = "CORTESIA_ASSINATURA";
      else if (ass && ["ATIVA", "PROXIMA_DO_VENCIMENTO", "PAGAMENTO_PENDENTE", "EM_TOLERANCIA"].includes(ass.estado)) etapa = "ASSINATURA_REGULAR";
      else etapa = "CONTRATACAO_CONFIRMADA";
    } else if (checkout?.status === "PAGO" || ad.situacao === "PAGAMENTO_EM_CONFIRMACAO") etapa = "PAGAMENTO_AGUARDANDO_CONFIRMACAO";
    else if (ad.situacao === "CORTESIA_INICIAL") etapa = "CORTESIA_INICIAL_ATIVA";
    else if (ad.situacao === "SUSPENSA_FALTA_CONTRATACAO") etapa = "SUSPENSA_FALTA_CONTRATACAO";
    else if (checkout && ["CRIANDO", "ABERTO", "INCERTO"].includes(checkout.status)) etapa = "CONTRATACAO_INICIADA";
    else if (!pre.completo) etapa = "PRECADASTRO_PENDENTE";
    else if (!ad.exigidaEm) etapa = "PRAZO_NAO_INICIADO";
    else etapa = "ADESAO_EM_ANDAMENTO";

    linhas.push({
      organizacaoId: o.id,
      organizacao: o.nome,
      etapa,
      politicaAtiva: ativa,
      preCadastroCompleto: pre.completo,
      preCadastroFaltando: pre.faltando,
      exigidaEm: ad.exigidaEm?.toISOString() ?? null,
      prazoOriginalAte: ad.prazoOriginalAte?.toISOString() ?? null,
      prazoEfetivoAte: ad.prazoEfetivoAte && ad.exigidaEm ? ad.prazoEfetivoAte.toISOString() : ad.cortesiaAte?.toISOString() ?? null,
      prorrogado: ad.prorrogado,
      diasRestantes: ad.exigidaEm || ad.cortesiaAte ? ad.diasRestantes : null,
      plano: ass ? rotuloDoPlano(ass.plano.codigo) : null,
      estadoAssinatura: ass?.estado ?? null,
      situacaoPagamento: pagas > 0 ? `${pagas} parcela(s) paga(s)` : checkout?.status === "PAGO" ? "Pago, aguardando confirmação do Asaas" : "Nenhum pagamento confirmado",
      checkoutStatus: checkout?.status ?? null,
      cortesias: cortesias.map((c) => ({ id: c.id, dias: c.dias, justificativa: c.justificativa, em: c.created_at.toISOString(), limiteAnterior: c.limite_anterior?.toISOString() ?? null, limiteResultante: c.limite_resultante.toISOString(), prazoOriginalAte: c.prazo_original_ate?.toISOString() ?? null })),
      historico: hist.map((h) => ({ em: h.created_at.toISOString(), acao: h.acao ?? "", motivo: h.motivo, origem: h.origem })),
    });
  }
  return linhas;
}
