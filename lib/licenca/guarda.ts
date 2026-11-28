import * as React from "react";
import { licenciamentoAtivo } from "@/lib/licenca/config";
import { avaliarOrganizacao, organizacaoDaInstalacao } from "@/services/licenca/avaliacao.service";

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

export interface EstadoGuarda {
  bloqueado: boolean;
  estado: string | null;
  avisoNivel: number;
  mensagem: string | null;
}

const LIBERADO: EstadoGuarda = { bloqueado: false, estado: null, avisoNivel: 0, mensagem: null };

export const estadoDaLicenca = memoizar(async (): Promise<EstadoGuarda> => {
  if (!licenciamentoAtivo()) return LIBERADO;
  try {
    const org = await organizacaoDaInstalacao();
    if (!org) return LIBERADO;
    const av = await avaliarOrganizacao(org.id);
    if (av.semAssinatura || !av.resultado) return LIBERADO;
    return { bloqueado: av.resultado.acesso !== "LIBERADO", estado: av.resultado.estado, avisoNivel: av.resultado.avisoNivel, mensagem: av.resultado.mensagem };
  } catch (e) {
    console.error(`[licenca] erro ao avaliar a licença (acesso mantido): ${(e as Error).name}`);
    return LIBERADO;
  }
});
