import * as React from "react";
import { adesaoObrigatoriaAtiva, licenciamentoAtivo } from "@/lib/licenca/config";
import { MENSAGEM_ADESAO_SUSPENSA, mensagemAdesaoEmPrazo } from "@/lib/licenca/adesao";
import { avaliarOrganizacao, organizacaoAtualOuCriar, organizacaoDaInstalacao } from "@/services/licenca/avaliacao.service";
import { avaliarAdesaoParaAcesso } from "@/services/licenca/adesao.service";

/**
 * Porta única do bloqueio por licença, no SERVIDOR. É chamada por `verificarAcesso` (Server Actions) e por
 * `exigirSessao` (páginas), de modo que nenhuma rota operacional escapa dela. Regras:
 *  - LICENCIAMENTO_ATIVO desligado (padrão) → nunca bloqueia;
 *  - sem assinatura registrada → não bloqueia (implantação ainda não contratou: nunca trancar a loja por ausência de dado);
 *  - ERRO interno ao avaliar → NÃO bloqueia (fail-open) e registra no log: um defeito do módulo de cobrança jamais
 *    pode parar o caixa da loja. O bloqueio só acontece quando a política conclui, com dados, que o acesso é restrito.
 */

const memoizar: <T extends (...args: never[]) => unknown>(fn: T) => T = (React as unknown as { cache?: <T>(fn: T) => T }).cache ?? ((fn) => fn);

export const MENSAGEM_LICENCA_SUSPENSA = "Assinatura suspensa por falta de pagamento. Regularize na tela Assinatura para voltar a operar. Seus dados estão preservados.";

/** Adesão obrigatória (cliente que ainda não contratou): o que a tela precisa para o modal e a faixa. Datas em ISO (serializável). */
export interface AdesaoGuarda {
  situacao: string;
  exibirModal: boolean;
  prazoAte: string | null;
  prazoOriginalAte: string | null;
  prorrogado: boolean;
  diasRestantes: number | null;
}

export interface EstadoGuarda {
  bloqueado: boolean;
  estado: string | null;
  avisoNivel: number;
  mensagem: string | null;
  /** Mensagem devolvida às Server Actions quando bloqueado (falta de contratação ≠ inadimplência). Nulo = mensagem padrão. */
  mensagemAcao?: string | null;
  adesao?: AdesaoGuarda | null;
}

const LIBERADO: EstadoGuarda = { bloqueado: false, estado: null, avisoNivel: 0, mensagem: null };

/**
 * Adesão obrigatória, avaliada ANTES do licenciamento normal. Política desligada (padrão) → não existe. Ligada e sem contratação
 * confirmada: em prazo = aviso/modal e acesso normal; prazo vencido = SUSPENSA_FALTA_CONTRATACAO (só Assinatura e Suporte).
 * Erro interno ao avaliar não bloqueia (mesma regra do restante do guarda).
 */
async function estadoDaAdesao(): Promise<EstadoGuarda | null> {
  if (!adesaoObrigatoriaAtiva()) return null;
  try {
    const org = await organizacaoAtualOuCriar();
    const a = await avaliarAdesaoParaAcesso(org.id);
    const adesao: AdesaoGuarda = { situacao: a.situacao, exibirModal: a.exibirModal, prazoAte: a.prazoEfetivoAte?.toISOString() ?? null, prazoOriginalAte: a.prazoOriginalAte?.toISOString() ?? null, prorrogado: a.prorrogado, diasRestantes: a.diasRestantes };
    if (a.bloqueado) return { bloqueado: true, estado: "SUSPENSA_FALTA_CONTRATACAO", avisoNivel: 3, mensagem: MENSAGEM_ADESAO_SUSPENSA, mensagemAcao: MENSAGEM_ADESAO_SUSPENSA, adesao };
    if (a.exibirModal) return { bloqueado: false, estado: "ADESAO_EM_PRAZO", avisoNivel: 2, mensagem: mensagemAdesaoEmPrazo(a.diasRestantes ?? 0), adesao };
    return { ...LIBERADO, adesao };
  } catch (e) {
    console.error(`[licenca] erro ao avaliar a adesão (acesso mantido): ${(e as Error).name}`);
    return null;
  }
}

export const estadoDaLicenca = memoizar(async (): Promise<EstadoGuarda> => {
  const adesao = await estadoDaAdesao();
  // Bloqueio por falta de contratação e aviso de prazo têm prioridade; contratado/cortesia/inativa seguem para o licenciamento normal.
  if (adesao && (adesao.bloqueado || adesao.estado === "ADESAO_EM_PRAZO")) return adesao;
  if (!licenciamentoAtivo()) return adesao ?? LIBERADO;
  try {
    const org = await organizacaoDaInstalacao();
    if (!org) return adesao ?? LIBERADO;
    const av = await avaliarOrganizacao(org.id);
    if (av.semAssinatura || !av.resultado) return adesao ?? LIBERADO;
    return { bloqueado: av.resultado.acesso !== "LIBERADO", estado: av.resultado.estado, avisoNivel: av.resultado.avisoNivel, mensagem: av.resultado.mensagem, adesao: adesao?.adesao ?? null };
  } catch (e) {
    console.error(`[licenca] erro ao avaliar a licença (acesso mantido): ${(e as Error).name}`);
    return LIBERADO;
  }
});
