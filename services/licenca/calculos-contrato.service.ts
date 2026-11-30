import { prisma } from "../prisma/client";
import { ehDataIso } from "@/lib/licenca/cronograma";
import { calcularDescontinuacao, calcularMultaRescisao, type DemonstrativoMulta, type ParcelaContrato, type ResultadoDescontinuacao } from "@/lib/contrato/regras";
import { LicencaErro } from "./erro";
import { iso, registrarHistorico } from "./nucleo";

/**
 * Demonstrativos que a administração SYSGC consulta: multa de rescisão antecipada (20%) e efeitos da descontinuação do sistema
 * (Cláusulas 3 e 14). SÓ CALCULAM e REGISTRAM o cálculo em `licenca_historico` (somente acréscimo): não criam cobrança, não
 * estornam, não alteram contrato nem chamam o Asaas. A conta em si está em lib/contrato/regras.ts (funções puras).
 */

async function contratoAtual(assinaturaId: string) {
  const a = await prisma.assinatura.findUnique({ where: { id: assinaturaId }, include: { organizacao: { select: { id: true, nome: true } }, contratos: { orderBy: { ciclo_numero: "desc" }, take: 1 } } });
  if (!a) throw new LicencaErro("Assinatura não encontrada.", "ASSINATURA_INEXISTENTE");
  const contrato = a.contratos[0];
  if (!contrato) throw new LicencaErro("A assinatura não tem contrato.", "SEM_CONTRATO");
  return { assinatura: a, contrato };
}

export interface MultaCalculada extends DemonstrativoMulta {
  assinaturaId: string;
  contratoId: string;
  organizacao: string;
  inicio: string;
}

export async function calcularMultaDaAssinatura(p: { assinaturaId: string; dataEfetiva: string; adminId: string }): Promise<MultaCalculada> {
  if (!ehDataIso(p.dataEfetiva)) throw new LicencaErro("Informe a data efetiva da rescisão (AAAA-MM-DD).", "DATA_INVALIDA");
  const { assinatura, contrato } = await contratoAtual(p.assinaturaId);
  let d: DemonstrativoMulta;
  try {
    d = calcularMultaRescisao({ valorMensalCentavos: contrato.valor_mensal_centavos, inicio: iso(contrato.inicio), dataEfetiva: p.dataEfetiva });
  } catch (e) {
    throw new LicencaErro((e as Error).message, "DATA_INVALIDA");
  }
  await registrarHistorico(prisma, {
    assinaturaId: assinatura.id,
    organizacaoId: assinatura.organizacao_id,
    tipo: "ACAO",
    origem: "ADMIN",
    acao: "MULTA_CALCULADA",
    usuarioId: p.adminId,
    motivo: `Demonstrativo de multa por rescisão antecipada calculado para ${p.dataEfetiva}: multa de ${d.multaCentavos} centavos (20% de ${d.saldoCentavos}). Apenas calculado e informado; nenhuma cobrança foi criada.`,
    detalhes: { contratoId: contrato.id, dataEfetiva: p.dataEfetiva, saldoCentavos: d.saldoCentavos, multaCentavos: d.multaCentavos, parcelas: d.parcelasRestantes.map((x) => x.numero) },
  });
  return { ...d, assinaturaId: assinatura.id, contratoId: contrato.id, organizacao: assinatura.organizacao.nome, inicio: iso(contrato.inicio) };
}

export interface DescontinuacaoCalculada extends ResultadoDescontinuacao {
  assinaturaId: string;
  contratoId: string;
  organizacao: string;
}

export async function calcularDescontinuacaoDaAssinatura(p: { assinaturaId: string; dataEncerramento: string; adminId: string }): Promise<DescontinuacaoCalculada> {
  if (!ehDataIso(p.dataEncerramento)) throw new LicencaErro("Informe a data efetiva de encerramento (AAAA-MM-DD).", "DATA_INVALIDA");
  const { assinatura, contrato } = await contratoAtual(p.assinaturaId);
  const cobrancas = await prisma.cobranca.findMany({ where: { contrato_id: contrato.id }, orderBy: { numero_parcela: "asc" } });
  const parcelas: ParcelaContrato[] = cobrancas
    .filter((c) => c.status !== "CANCELADA")
    .map((c) => ({ numero: c.numero_parcela, vencimento: iso(c.vencimento), valorCentavos: c.valor_centavos, paga: c.status === "CONFIRMADA" }));
  const r = calcularDescontinuacao({ parcelas, dataEncerramento: p.dataEncerramento });
  await registrarHistorico(prisma, {
    assinaturaId: assinatura.id,
    organizacaoId: assinatura.organizacao_id,
    tipo: "ACAO",
    origem: "ADMIN",
    acao: "DESCONTINUACAO_CALCULADA",
    usuarioId: p.adminId,
    motivo: `Efeitos da descontinuação em ${p.dataEncerramento}: restituir ${r.totalRestituirCentavos} centavos (períodos pagos e não usufruídos); ${r.dispensadas.length} parcela(s) futura(s) dispensada(s); sem multa nem indenização. Apenas calculado; nada foi restituído nem cobrado.`,
    // Registro para a FUTURA execução administrativa (nada é estornado, restituído ou cobrado aqui): mensalidades INTEIRAS a devolver,
    // as dispensadas (sem indenização) e os períodos em curso sinalizados. Nenhum valor proporcional existe.
    detalhes: {
      contratoId: contrato.id,
      dataEncerramento: p.dataEncerramento,
      totalRestituirCentavos: r.totalRestituirCentavos,
      restituir: r.restituir.map((x) => ({ numero: x.numero, vencimento: x.vencimento, valorCentavos: x.valorCentavos })),
      dispensadas: r.dispensadas.map((x) => x.numero),
      emCurso: r.emCurso.map((x) => x.numero),
      multaCentavos: 0,
      indenizacaoCentavos: 0,
      proporcionalPorDia: false,
      execucao: "pendente de execução administrativa manual",
    },
  });
  return { ...r, assinaturaId: assinatura.id, contratoId: contrato.id, organizacao: assinatura.organizacao.nome };
}
