import { obterConfiguracao, definirConfiguracao } from "./configuracao-local.service";

/**
 * Marcador local "licença suspensa", só para a EXPERIÊNCIA do PDV (parar de aceitar vendas NOVAS neste aparelho).
 * A autoridade é sempre o servidor: ele recusa a sincronização enquanto suspenso. Este marcador:
 *  - NUNCA apaga, altera nem reenvia nada da fila (as vendas pendentes seguem intactas);
 *  - é escrito pelo servidor (layout) e pelo worker quando uma ação volta "licença suspensa";
 *  - é limpo assim que o servidor confirma a regularização (layout) ou uma sincronização dá certo.
 * Falha ao ler/gravar o marcador nunca impede o uso (vira "não suspensa").
 */

export const CHAVE_LICENCA_SUSPENSA = "licenca_suspensa";

export async function licencaSuspensaLocal(): Promise<boolean> {
  try {
    return (await obterConfiguracao(CHAVE_LICENCA_SUSPENSA)) === "1";
  } catch {
    return false;
  }
}

export async function marcarLicencaSuspensaLocal(suspensa: boolean): Promise<void> {
  try {
    const atual = (await obterConfiguracao(CHAVE_LICENCA_SUSPENSA)) === "1";
    if (atual !== suspensa) await definirConfiguracao(CHAVE_LICENCA_SUSPENSA, suspensa ? "1" : "0");
  } catch {
    /* sem IndexedDB (ex.: render no servidor): ignora */
  }
}
