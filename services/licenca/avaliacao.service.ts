import { prisma } from "../prisma/client";
import { configAsaas, INTERVALO_TENTATIVA_CONCILIACAO_MS } from "@/lib/licenca/config";
import { criarAsaasApi, type AsaasApi } from "./asaas.client";
import { conciliarAssinatura } from "./conciliacao.service";
import { carregarContexto, persistirAvaliacao, type AvaliacaoLicenca } from "./nucleo";
import { hojeLocal } from "@/lib/utils/fuso";

/**
 * Organização da instalação. O sistema hoje é de um único cliente (uma loja por implantação), mas todo o módulo é
 * escopado por `organizacao_id`: cada consulta filtra por ela, e o administrador da plataforma enxerga todas.
 */
export async function organizacaoDaInstalacao() {
  return prisma.organizacao.findFirst({ orderBy: { created_at: "asc" } });
}

export async function organizacaoAtualOuCriar(nomePadrao = "Conveniência União") {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(90210001)`;
    return (await tx.organizacao.findFirst({ orderBy: { created_at: "asc" } })) ?? (await tx.organizacao.create({ data: { nome: nomePadrao } }));
  });
}

export interface OpcoesAvaliacao {
  agora?: Date;
  api?: AsaasApi;
  /** false = nunca chama o Asaas (testes e consultas de leitura). */
  conciliar?: boolean;
}

/**
 * Avalia a licença da organização: aplica a política, persiste mudanças (histórico, notificações) e, quando a
 * política ia suspender mas não há verificação recente com o Asaas, tenta conciliar ANTES de suspender (com intervalo
 * mínimo entre tentativas). Se não conseguir verificar, a suspensão é adiada: falha de comunicação ≠ inadimplência.
 */
export async function avaliarOrganizacao(organizacaoId: string, opcoes: OpcoesAvaliacao = {}): Promise<AvaliacaoLicenca> {
  const agora = opcoes.agora ?? new Date();
  const ctx = await carregarContexto(prisma, organizacaoId);
  if (!ctx) return { semAssinatura: true, resultado: null, contexto: null, contrato: null, hoje: hojeLocal(agora) };

  let av = await persistirAvaliacao(ctx.assinatura.id, "SISTEMA", agora);
  if (av.resultado?.suspensaoAdiadaPorVerificacao && opcoes.conciliar !== false && configAsaas().configurado) {
    const ultima = av.contexto?.assinatura.conciliacao_tentada_em;
    if (!ultima || agora.getTime() - ultima.getTime() >= INTERVALO_TENTATIVA_CONCILIACAO_MS) {
      try {
        await conciliarAssinatura(ctx.assinatura.id, opcoes.api ?? criarAsaasApi(), agora);
      } catch {
        /* a conciliação já trata e registra; aqui nunca pode derrubar a requisição */
      }
      av = await persistirAvaliacao(ctx.assinatura.id, "SISTEMA", agora);
    }
  }
  return av;
}
