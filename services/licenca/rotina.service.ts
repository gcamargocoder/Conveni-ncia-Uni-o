import { prisma } from "../prisma/client";
import { hojeLocal } from "@/lib/utils/fuso";
import type { AsaasApi } from "./asaas.client";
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
  erros: string[];
}

export async function rotinaDiariaLicenca(opcoes: { agora?: Date; api?: AsaasApi } = {}): Promise<ResultadoRotina> {
  const agora = opcoes.agora ?? new Date();
  const r: ResultadoRotina = { dia: hojeLocal(agora), eventosReprocessados: null, limites: null, interrupcoes: null, assinaturasAvaliadas: null, erros: [] };
  const etapa = async <T>(nome: string, f: () => Promise<T>): Promise<T | null> => {
    try {
      return await f();
    } catch (e) {
      r.erros.push(`${nome}: ${(e as Error).message.slice(0, 200)}`);
      return null;
    }
  };

  r.eventosReprocessados = await etapa("eventos", () => reprocessarEventosComErro({ api: opcoes.api }));
  r.limites = await etapa("limites", () => reverificarLimitesPendentes({ api: opcoes.api, agora }));
  r.interrupcoes = await etapa("interrupções", () => avaliarInterrupcoesAbertas(agora));
  r.assinaturasAvaliadas = await etapa("avaliações", async () => {
    const vigentes = await prisma.assinatura.findMany({ where: { estado: { notIn: ["CANCELADA", "ENCERRADA"] } }, select: { id: true } });
    for (const a of vigentes) await persistirAvaliacao(a.id, "SISTEMA", agora);
    return vigentes.length;
  });
  return r;
}
