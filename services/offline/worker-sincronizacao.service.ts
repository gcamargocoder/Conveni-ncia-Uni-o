import { getOfflineDB, ItemFilaSincronizacao } from "./db";
import { listarPendentes, atualizarStatus, incrementarTentativas, lerPayload } from "./fila-sincronizacao.service";
import { registrarEventoAuditoriaLocal } from "./auditoria-local.service";
import { obterConfiguracao, definirConfiguracao } from "./configuracao-local.service";
import { registrarLog } from "./logs.service";
import { marcarLicencaSuspensaLocal } from "./licenca-local.service";
import { EVENTO_ATUALIZAR_REVISAO } from "@/lib/vendas/eventos";
import { verificarIntegridadeFila } from "./integridade.service";
import { sincronizarVendaAction, PayloadVendaFila, ResultadoSincronizarVenda } from "@/lib/offline-sync/sincronizar-venda-action";
import { sincronizarOperacaoCaixaAction, type OperacaoCaixa, type ResultadoSincronizarCaixa } from "@/lib/caixa/actions";
import {
  marcarAberturaSincronizada,
  marcarConflitoDoCaixa,
  marcarFechamentoConfirmado,
  marcarOperacaoSincronizada,
  pendenciasDoCaixa,
} from "./caixa-local.service";

export type FuncaoEnvioVenda = (
  id: string,
  payload: PayloadVendaFila
) => Promise<ResultadoSincronizarVenda>;

export type FuncaoEnvioCaixa = (op: OperacaoCaixa) => Promise<ResultadoSincronizarCaixa>;

const DEGRAUS_BACKOFF_MS = [2000, 5000, 10000, 30000, 60000, 300000];
const CHAVE_ULTIMA_SINCRONIZACAO_FILA = "ultima_sincronizacao_fila";

export function calcularAtrasoBackoff(tentativas: number): number {
  if (tentativas <= 0) return 0;
  const indice = Math.min(tentativas - 1, DEGRAUS_BACKOFF_MS.length - 1);
  return DEGRAUS_BACKOFF_MS[indice];
}

export function elegivelParaTentativa(item: ItemFilaSincronizacao, agora = Date.now()): boolean {
  if (item.tentativas === 0 || !item.ultima_tentativa_em) return true;
  const proximaElegivel = new Date(item.ultima_tentativa_em).getTime() + calcularAtrasoBackoff(item.tentativas);
  return agora >= proximaElegivel;
}

export interface ResultadoProcessamentoFila {
  processados: number;
  sucesso: number;
  falha: number;
  conflitosResolvidos: number;
  ignoradosPorBackoff: number;
  /** Vendas que o servidor reteve (revisão do administrador) ou rejeitou: seguem no aparelho, fora do reenvio. */
  retidas: number;
}

/** Um envio que nunca responde (conexão que caiu no meio) não pode prender a venda em "sincronizando". */
export const TEMPO_LIMITE_ENVIO_MS = 30_000;

function comLimiteDeTempo<T>(promessa: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolver, rejeitar) => {
    const timer = setTimeout(() => rejeitar(new Error("Tempo esgotado ao contatar o servidor")), ms);
    promessa.then(
      (v) => { clearTimeout(timer); resolver(v); },
      (e) => { clearTimeout(timer); rejeitar(e); }
    );
  });
}

/** Quanto tempo um envio pode ficar "sincronizando" antes de ser considerado abandonado (aba fechada, navegador encerrado no meio). */
export const LIMITE_ENVIO_ABANDONADO_MS = 60_000;

/**
 * Uma venda marcada "sincronizando" por uma aba que foi fechada/recarregada no meio do envio não
 * entra mais em listarPendentes e nunca seria reenviada. Devolve-a para "pendente". É seguro: o
 * servidor é idempotente pelo id da venda, então um reenvio nunca duplica.
 */
export async function recuperarEnviosAbandonados(agora = Date.now()): Promise<number> {
  const db = getOfflineDB();
  const presos = await db.fila_sincronizacao.where("status").equals("sincronizando").toArray();
  let recuperados = 0;
  for (const item of presos) {
    const referencia = Date.parse(item.ultima_tentativa_em ?? item.criado_em);
    if (Number.isNaN(referencia) || agora - referencia < LIMITE_ENVIO_ABANDONADO_MS) continue;
    await db.fila_sincronizacao.update(item.id, { status: "pendente" });
    await registrarLog("QUEUE", "aviso", `Envio abandonado recolocado na fila (${item.id})`);
    recuperados++;
  }
  return recuperados;
}

export async function processarFilaSincronizacao(
  enviarVenda: FuncaoEnvioVenda = sincronizarVendaAction,
  tempoLimiteEnvioMs: number = TEMPO_LIMITE_ENVIO_MS,
  enviarCaixa: FuncaoEnvioCaixa = sincronizarOperacaoCaixaAction
): Promise<ResultadoProcessamentoFila> {
  const inicioMs = Date.now();

  await recuperarEnviosAbandonados();

  const problemasIntegridade = await verificarIntegridadeFila();
  if (problemasIntegridade.length > 0) {
    await registrarLog(
      "QUEUE",
      "aviso",
      `${problemasIntegridade.length} item(ns) com problema de integridade foram marcados como erro`
    );
  }

  const itens = await listarPendentes();

  await registrarEventoAuditoriaLocal("sync_fila_inicio", {
    detalhes: `${itens.length} item(ns) na fila`,
  });
  await registrarLog("SYNC", "info", `Início do processamento da fila: ${itens.length} item(ns)`);

  let sucesso = 0;
  let falha = 0;
  let conflitosResolvidos = 0;
  let ignorados = 0;
  let retidas = 0;

  for (const item of itens) {
    const ehCaixa = item.tipo.startsWith("caixa_");
    if ((item.tipo !== "venda" && !ehCaixa) || !elegivelParaTentativa(item)) {
      ignorados++;
      continue;
    }

    // A fila é processada em ordem de criação: abertura → vendas/movimentos → fechamento. Se algo anterior
    // do MESMO caixa não foi aceito (erro de rede), o resto aguarda — nunca se fecha antes de enviar o que veio antes.
    if (item.tipo === "caixa_fechamento") {
      const caixaId = (lerPayload<OperacaoCaixa>(item).dados as { caixa_id: string }).caixa_id;
      if ((await pendenciasDoCaixa(caixaId)).aguardando > 0) {
        ignorados++; // o fechamento só segue depois de TODAS as operações anteriores do caixa
        continue;
      }
    }

    const resultado = ehCaixa
      ? await processarItemCaixa(item, enviarCaixa, tempoLimiteEnvioMs)
      : await processarItemVenda(item, enviarVenda, tempoLimiteEnvioMs);
    if (resultado === "aguardando") {
      ignorados++;
      continue;
    }
    if (resultado === "requer_login") {
      // Sessão expirada: nenhuma outra venda passaria agora. As vendas seguem
      // guardadas na fila e são enviadas quando alguém entrar de novo.
      falha++;
      break;
    }
    if (resultado === "retida") retidas++;
    else if (resultado === "sucesso") {
      sucesso++;
      await marcarLicencaSuspensaLocal(false); // o servidor aceitou: a licença está regular
    }
    else if (resultado === "conflito_resolvido") {
      sucesso++;
      conflitosResolvidos++;
    } else falha++;
  }

  if (retidas > 0 && typeof window !== "undefined") {
    // avisa o menu do administrador (nesta aba) para atualizar a contagem de vendas em revisão
    window.dispatchEvent(new Event(EVENTO_ATUALIZAR_REVISAO));
  }
  await definirConfiguracao(CHAVE_ULTIMA_SINCRONIZACAO_FILA, new Date().toISOString());
  const duracaoMs = Date.now() - inicioMs;

  await registrarEventoAuditoriaLocal("sync_fila_fim", {
    duracao_ms: duracaoMs,
    detalhes: `sucesso=${sucesso} falha=${falha} conflitos=${conflitosResolvidos} ignorados=${ignorados} retidas=${retidas}`,
  });
  await registrarLog(
    "SYNC",
    falha > 0 || retidas > 0 ? "aviso" : "info",
    `Fim do processamento: sucesso=${sucesso} falha=${falha} conflitos=${conflitosResolvidos} ignorados=${ignorados} retidas=${retidas}`,
    `duração=${duracaoMs}ms`
  );

  return { processados: sucesso + falha + retidas, sucesso, falha, conflitosResolvidos, ignoradosPorBackoff: ignorados, retidas };
}

async function processarItemVenda(
  item: ItemFilaSincronizacao,
  enviarVenda: FuncaoEnvioVenda,
  tempoLimiteEnvioMs: number
): Promise<"sucesso" | "conflito_resolvido" | "falha" | "requer_login" | "retida" | "aguardando"> {
  await atualizarStatus(item.id, "sincronizando");

  const payload = lerPayload<PayloadVendaFila>(item);
  // Qualquer exceção (rede, resposta inesperada do servidor) vira falha comum:
  // sem isto o item ficaria preso em "sincronizando" e nunca mais seria reenviado.
  let resultado: Awaited<ReturnType<FuncaoEnvioVenda>>;
  try {
    resultado = await comLimiteDeTempo(enviarVenda(item.id, payload), tempoLimiteEnvioMs);
  } catch (e) {
    resultado = { sucesso: false, erro: (e as Error).message || "Falha de comunicação com o servidor" };
  }

  const db = getOfflineDB();

  if (resultado.sucesso) {
    await db.transaction("rw", db.fila_sincronizacao, db.vendas_locais, async () => {
      await db.fila_sincronizacao.update(item.id, {
        status: "sincronizado",
        ultima_tentativa_em: new Date().toISOString(),
        erro: null,
      });
      await db.vendas_locais.update(item.id, { status: "sincronizada" });
    });
    await marcarOperacaoSincronizada(item.id);

    if (resultado.jaExistia) {
      await registrarEventoAuditoriaLocal("sync_item_sucesso", {
        venda_id: item.id,
        funcionario_id: payload.funcionario_id,
        dispositivo: payload.dispositivo,
        detalhes: "conflito resolvido: venda já existia no servidor (idempotência)",
      });
      await registrarLog("SYNC", "aviso", `Conflito resolvido para venda ${item.id}: já existia no servidor`);
      return "conflito_resolvido";
    }

    await registrarEventoAuditoriaLocal("sync_item_sucesso", {
      venda_id: item.id,
      funcionario_id: payload.funcionario_id,
      dispositivo: payload.dispositivo,
    });
    return "sucesso";
  }

  if (resultado.licencaSuspensa) {
    // Licença suspensa: a venda NUNCA é descartada nem marcada como falha. Fica pendente, sem contar tentativa,
    // e é enviada sozinha quando a assinatura for regularizada.
    await atualizarStatus(item.id, "pendente", resultado.erro);
    await marcarLicencaSuspensaLocal(true);
    await registrarLog("SYNC", "aviso", "Sincronização pausada: assinatura suspensa. As vendas pendentes estão preservadas e serão enviadas após a regularização.");
    return "requer_login";
  }

  if (resultado.requerLogin) {
    // Não é falha da venda: não conta tentativa nem aumenta o atraso (backoff).
    await atualizarStatus(item.id, "pendente", resultado.erro);
    await registrarLog("SYNC", "aviso", "Sincronização pausada: sessão expirada. Entre novamente para enviar as vendas pendentes.");
    return "requer_login";
  }

  if (resultado.aguardandoCaixa) {
    // A abertura do caixa (feita offline) ainda não chegou ao servidor: não é falha da venda.
    await atualizarStatus(item.id, "pendente", resultado.erro);
    await registrarLog("SYNC", "aviso", `Venda ${item.id} aguardando a sincronização do caixa`);
    return "aguardando";
  }

  if (resultado.retida) {
    // O servidor NÃO gravou a venda, mas a guardou (revisão) ou a recusou de forma definitiva.
    // Ela fica no aparelho, visível, e sai do reenvio automático — nunca é apagada.
    const status = resultado.retida === "em_revisao" ? "em_revisao" : "rejeitada";
    const detalhe = [resultado.erro, ...(resultado.motivos ?? [])].filter(Boolean).join(" — ");
    await db.transaction("rw", db.fila_sincronizacao, db.vendas_locais, async () => {
      await atualizarStatus(item.id, status, detalhe);
      await db.vendas_locais.update(item.id, { status });
    });
    await registrarEventoAuditoriaLocal("sync_item_erro", {
      venda_id: item.id,
      funcionario_id: payload.funcionario_id,
      dispositivo: payload.dispositivo,
      detalhes: `${status}: ${detalhe}`,
    });
    await registrarLog("SYNC", "aviso", `Venda ${item.id} ${status === "em_revisao" ? "retida para revisão do administrador" : "rejeitada"}`, detalhe);
    return "retida";
  }

  await incrementarTentativas(item.id);
  await atualizarStatus(item.id, "erro", resultado.erro);
  await registrarEventoAuditoriaLocal("sync_item_erro", {
    venda_id: item.id,
    funcionario_id: payload.funcionario_id,
    dispositivo: payload.dispositivo,
    detalhes: resultado.erro,
  });
  await registrarLog("SYNC", "erro", `Falha ao sincronizar venda ${item.id}`, resultado.erro);
  return "falha";
}

async function processarItemCaixa(
  item: ItemFilaSincronizacao,
  enviarCaixa: FuncaoEnvioCaixa,
  tempoLimiteEnvioMs: number
): Promise<"sucesso" | "conflito_resolvido" | "falha" | "requer_login" | "retida" | "aguardando"> {
  await atualizarStatus(item.id, "sincronizando");
  const op = lerPayload<OperacaoCaixa>(item);
  const caixaId = op.tipo === "abertura" ? op.id : (op.dados as { caixa_id: string }).caixa_id;

  let resultado: ResultadoSincronizarCaixa;
  try {
    resultado = await comLimiteDeTempo(enviarCaixa(op), tempoLimiteEnvioMs);
  } catch (e) {
    resultado = { sucesso: false, erro: (e as Error).message || "Falha de comunicação com o servidor" };
  }
  const db = getOfflineDB();

  if (resultado.sucesso) {
    await atualizarStatus(item.id, "sincronizado");
    if (op.tipo === "abertura") await marcarAberturaSincronizada(op.id);
    else if (op.tipo === "fechamento") await marcarFechamentoConfirmado(caixaId, resultado.fechamento);
    else await marcarOperacaoSincronizada(item.id);
    await registrarEventoAuditoriaLocal("sync_item_sucesso", {
      funcionario_id: op.funcionario_id,
      dispositivo: op.dispositivo,
      detalhes: `caixa ${op.tipo}${resultado.jaExistia ? " (já existia no servidor)" : ""}`,
    });
    return resultado.jaExistia ? "conflito_resolvido" : "sucesso";
  }

  if (resultado.licencaSuspensa) {
    await atualizarStatus(item.id, "pendente", resultado.erro);
    await marcarLicencaSuspensaLocal(true);
    await registrarLog("SYNC", "aviso", "Sincronização do caixa pausada: assinatura suspensa (operações preservadas).");
    return "requer_login";
  }

  if (resultado.requerLogin) {
    await atualizarStatus(item.id, "pendente", resultado.erro);
    await registrarLog("SYNC", "aviso", "Sincronização do caixa pausada: sessão expirada.");
    return "requer_login";
  }

  if (resultado.aguardando) {
    await atualizarStatus(item.id, "pendente", resultado.motivo ?? resultado.erro);
    return "aguardando";
  }

  if (resultado.conflito) {
    // O servidor guardou a operação para o administrador. Aqui ela também é preservada, visível, fora do reenvio.
    const motivo = resultado.motivo ?? resultado.erro ?? "conflito";
    await db.transaction("rw", db.fila_sincronizacao, async () => atualizarStatus(item.id, "em_revisao", motivo));
    await marcarConflitoDoCaixa(caixaId, motivo);
    await registrarLog("SYNC", "aviso", `Operação de caixa ${op.tipo} em conflito (${item.id})`, motivo);
    return "retida";
  }

  await incrementarTentativas(item.id);
  await atualizarStatus(item.id, "erro", resultado.erro);
  await registrarLog("SYNC", "erro", `Falha ao sincronizar operação de caixa ${item.id}`, resultado.erro);
  return "falha";
}

export async function obterUltimaSincronizacaoFila(): Promise<string | null> {
  return (await obterConfiguracao(CHAVE_ULTIMA_SINCRONIZACAO_FILA)) ?? null;
}