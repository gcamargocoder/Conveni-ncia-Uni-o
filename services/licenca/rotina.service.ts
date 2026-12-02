import { prisma } from "../prisma/client";
import { hojeLocal } from "@/lib/utils/fuso";
import { criarAsaasApi, type AsaasApi } from "./asaas.client";
import { configAsaas } from "@/lib/licenca/config";
import { logLicenca } from "@/lib/licenca/log";
import { encerrarCheckoutsAbandonados, sinalizarPagosSemContrato } from "./checkout.service";
import { avaliarInterrupcoesAbertas, type ResultadoRotinaRegularizacao } from "./regularizacao.service";
import { reverificarLimitesPendentes } from "./limite-asaas.service";
import { persistirAvaliacao } from "./nucleo";
import { reprocessarEventosComErro } from "./webhook.service";

/**
 * ROTINA DIÁRIA do licenciamento. Roda FORA do navegador (script `npm run licenca:rotina`, agendado por cron do servidor), então a
 * suspensão por falta de regularização, os avisos diários e as demais avaliações NÃO dependem de o cliente abrir a aplicação.
 * É idempotente e pode rodar várias vezes no mesmo dia: avisos têm chave por dia/estado, o histórico só nasce na mudança de estado e
 * eventos/limites só são refeitos se ainda pendentes. Cada etapa é isolada: a falha de uma não impede as outras.
 */

export interface ResultadoRotina {
  dia: string;
  eventosReprocessados: number | null;
  limites: { verificados: number; confirmados: number; naoConfirmados: number } | null;
  interrupcoes: ResultadoRotinaRegularizacao | null;
  assinaturasAvaliadas: number | null;
  /** Intenções de Checkout resolvidas nesta execução (expiradas sem webhook + pagas sem contrato que viraram pendência). */
  checkoutsResolvidos: number | null;
  /** Pendências de conciliação ainda a tratar pela SYSGC. */
  pendencias: { abertas: number; maisAntigaDias: number } | null;
  /** Avisos que pedem atenção humana mas não são falha da rotina (ex.: pendência parada há dias). */
  alertas: string[];
  /** Falhas da rotina ou problemas operacionais críticos (fila do Asaas interrompida, eventos que esgotaram as tentativas): saída com código 1. */
  erros: string[];
}

/** Pendência aberta há mais que isso gera alerta nas execuções da rotina. */
export const DIAS_ALERTA_PENDENCIA = 3;

export async function rotinaDiariaLicenca(opcoes: { agora?: Date; api?: AsaasApi } = {}): Promise<ResultadoRotina> {
  const agora = opcoes.agora ?? new Date();
  const r: ResultadoRotina = { dia: hojeLocal(agora), eventosReprocessados: null, limites: null, interrupcoes: null, assinaturasAvaliadas: null, checkoutsResolvidos: null, pendencias: null, alertas: [], erros: [] };
  const etapa = async <T>(nome: string, f: () => Promise<T>): Promise<T | null> => {
    try {
      return await f();
    } catch (e) {
      r.erros.push(`${nome}: ${(e as Error).message.slice(0, 200)}`);
      return null;
    }
  };

  r.eventosReprocessados = await etapa("eventos", () => reprocessarEventosComErro({ api: opcoes.api, agora }));
  // Checkouts: expira os vencidos (sem depender do CHECKOUT_EXPIRED) e abre a pendência dos CHECKOUT_PAID que ficaram sem assinatura/cobrança.
  r.checkoutsResolvidos = await etapa("checkouts", async () => {
    const orgs = await prisma.licencaCheckout.findMany({ where: { status: { in: ["CRIANDO", "ABERTO", "INCERTO"] } }, select: { organizacao_id: true }, distinct: ["organizacao_id"] });
    let n = 0;
    for (const o of orgs) n += await encerrarCheckoutsAbandonados(prisma, o.organizacao_id, agora);
    return n + (await sinalizarPagosSemContrato(prisma, null, agora));
  });
  r.limites = await etapa("limites", () => reverificarLimitesPendentes({ api: opcoes.api, agora }));
  r.interrupcoes = await etapa("interrupções", () => avaliarInterrupcoesAbertas(agora));
  r.assinaturasAvaliadas = await etapa("avaliações", async () => {
    const vigentes = await prisma.assinatura.findMany({ where: { estado: { notIn: ["CANCELADA", "ENCERRADA"] } }, select: { id: true } });
    for (const a of vigentes) await persistirAvaliacao(a.id, "SISTEMA", agora);
    return vigentes.length;
  });
  // Monitoramento: pendências paradas, eventos que esgotaram as tentativas e fila de webhook do Asaas interrompida.
  r.pendencias = await etapa("pendências", async () => {
    const abertas = await prisma.pendenciaConciliacao.findMany({ where: { situacao: { in: ["ABERTA", "EM_ANALISE"] } }, select: { id: true, created_at: true, tipo: true } });
    const antiga = abertas.reduce((m, p) => Math.max(m, Math.floor((agora.getTime() - p.created_at.getTime()) / 86_400_000)), 0);
    if (abertas.length > 0 && antiga >= DIAS_ALERTA_PENDENCIA) r.alertas.push(`${abertas.length} pendência(s) de conciliação em aberto; a mais antiga há ${antiga} dia(s)`);
    return { abertas: abertas.length, maisAntigaDias: antiga };
  });
  await etapa("eventos esgotados", async () => {
    const n = await prisma.eventoAsaas.count({ where: { status: "ERRO", tentativas: { gte: 20 } } });
    if (n > 0) r.erros.push(`CRÍTICO: ${n} evento(s) do Asaas esgotaram as tentativas de processamento e exigem análise`);
  });
  await etapa("webhook do Asaas", async () => {
    const api = opcoes.api ?? (configAsaas().configurado ? criarAsaasApi() : null);
    if (!api?.listarWebhooks) return;
    const hooks = await api.listarWebhooks();
    const parados = hooks.filter((h) => h.interrupted || !h.enabled);
    if (parados.length > 0) r.erros.push(`CRÍTICO: ${parados.length} webhook(s) do Asaas interrompido(s) ou desabilitado(s); reative após corrigir o endpoint (os eventos ficam guardados por 14 dias)`);
  });
  logLicenca(r.erros.length > 0 ? "error" : r.alertas.length > 0 ? "warn" : "info", "rotina_diaria", { dia: r.dia, total: r.assinaturasAvaliadas, resultado: r.erros.length > 0 ? "COM_ERROS" : "OK" });
  return r;
}
