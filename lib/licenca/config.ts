/**
 * Configuração do licenciamento (variáveis de ambiente). Nada aqui tem valor padrão perigoso:
 *  - LICENCIAMENTO_ATIVO   "true" liga o BLOQUEIO. Desligado (padrão) o módulo só mostra a tela Assinatura e NUNCA bloqueia.
 *  - CONTRATACAO_REAL_ATIVA  "true" ABRE novos checkouts em PRODUÇÃO (cobrança real). Ausente/qualquer outro valor = FECHADO. Só o proprietário liga.
 *  - ADESAO_OBRIGATORIA_ATIVA  "true" liga a adesão obrigatória (5 dias para contratar; suspensão depois). Ausente = desligada e NENHUM prazo é contado.
 *    Exige a contratação real aberta (CONTRATACAO_REAL_ATIVA, ou Sandbox). Independente de LICENCIAMENTO_ATIVO.
 *  - ASAAS_AMBIENTE        "sandbox" (padrão) | "production". Produção só com valor explícito.
 *  - ASAAS_API_KEY         chave da API (segredo; só no servidor).
 *  - ASAAS_WEBHOOK_TOKEN   token que o Asaas envia no cabeçalho asaas-access-token (segredo; 32–255 caracteres).
 *  - PLATAFORMA_ADMIN_EMAILS  e-mails (separados por vírgula) dos administradores da PLATAFORMA (proprietário do SaaS).
 *    Administrador da loja ≠ administrador da plataforma: o primeiro não pode liberar nem suspender a própria assinatura.
 */

export type AmbienteAsaas = "sandbox" | "production";

export const URL_BASE_ASAAS: Record<AmbienteAsaas, string> = {
  sandbox: "https://api-sandbox.asaas.com/v3",
  production: "https://api.asaas.com/v3",
};

export const licenciamentoAtivo = (env: NodeJS.ProcessEnv = process.env): boolean => env.LICENCIAMENTO_ATIVO === "true";

/** Portão independente de LICENCIAMENTO_ATIVO: só o valor exato "true" abre novos checkouts reais (produção). */
export const contratacaoRealAtiva = (env: NodeJS.ProcessEnv = process.env): boolean => env.CONTRATACAO_REAL_ATIVA === "true";

/**
 * Contratação real fechada? Só vale para o Asaas de PRODUÇÃO: no Sandbox (e em testes com API simulada) o checkout segue possível.
 * Fecha por padrão: com a chave de produção ativa e a variável ausente/falsa, nenhum checkout novo é criado.
 */
export function contratacaoRealFechada(env: NodeJS.ProcessEnv = process.env): boolean {
  // Decide pelo AMBIENTE declarado, não por a chave ser aceita: mais estrito (fecha mesmo se a chave for recusada por outro motivo).
  return env.ASAAS_AMBIENTE === "production" && !contratacaoRealAtiva(env);
}

/**
 * Política de ADESÃO OBRIGATÓRIA (prazo de 5 dias para contratar, suspensão depois). FECHADA por padrão: só o valor exato "true" liga,
 * e só vale com a contratação real ABERTA (não se cobra prazo de quem ainda não pode pagar). Enquanto fechada, nenhum prazo é contado.
 */
export const adesaoObrigatoriaAtiva = (env: NodeJS.ProcessEnv = process.env): boolean => env.ADESAO_OBRIGATORIA_ATIVA === "true" && !contratacaoRealFechada(env);

export const MENSAGEM_CONTRATACAO_FECHADA = "A contratação online ainda não está aberta. Você pode ler os planos e o contrato; avisaremos quando a contratação for liberada.";

export interface ConfigAsaas {
  configurado: boolean;
  ambiente: AmbienteAsaas;
  baseUrl: string;
  apiKey: string | null;
  /** Motivo pelo qual uma chave presente foi RECUSADA por segurança (nunca contém a chave). */
  recusada?: string | null;
}

/** Prefixos de chave publicados pela documentação do Asaas (docs.asaas.com/docs/autenticação-1). */
const PREFIXO_CHAVE: Record<AmbienteAsaas, string> = { sandbox: "$aact_hmlg_", production: "$aact_prod_" };

/**
 * Travas contra chamar o ambiente errado por engano (a chave NUNCA vai para log):
 *  - chave de sandbox com ASAAS_AMBIENTE=production (ou a de produção em sandbox) ⇒ integração DESLIGADA;
 *  - execução sob testes (Vitest/NODE_ENV=test) com ASAAS_AMBIENTE=production ⇒ integração DESLIGADA.
 * Chaves sem prefixo conhecido (fixtures de teste) não são julgadas pelo prefixo.
 */
export function configAsaas(env: NodeJS.ProcessEnv = process.env): ConfigAsaas {
  const ambiente: AmbienteAsaas = env.ASAAS_AMBIENTE === "production" ? "production" : "sandbox";
  const apiKey = env.ASAAS_API_KEY && env.ASAAS_API_KEY.trim().length > 0 ? env.ASAAS_API_KEY.trim() : null;
  let recusada: string | null = null;
  if (apiKey) {
    const outro: AmbienteAsaas = ambiente === "production" ? "sandbox" : "production";
    if (apiKey.startsWith(PREFIXO_CHAVE[outro])) recusada = `a chave é de ${outro}, mas ASAAS_AMBIENTE=${ambiente}`;
    else if (ambiente === "production" && (env.VITEST || env.NODE_ENV === "test")) recusada = "produção não pode ser usada em execução de testes";
  }
  const ok = apiKey !== null && recusada === null;
  return { configurado: ok, ambiente, baseUrl: URL_BASE_ASAAS[ambiente], apiKey: ok ? apiKey : null, recusada };
}

export function tokenDoWebhook(env: NodeJS.ProcessEnv = process.env): string | null {
  const t = env.ASAAS_WEBHOOK_TOKEN?.trim();
  if (!t || t.length < 32 || t.length > 255 || /\s/.test(t)) return null;
  // O Asaas proíbe que o authToken seja a chave da API: um token igual à chave é recusado.
  if (env.ASAAS_API_KEY && t === env.ASAAS_API_KEY.trim()) return null;
  return t;
}

export function emailsAdminPlataforma(env: NodeJS.ProcessEnv = process.env): string[] {
  return (env.PLATAFORMA_ADMIN_EMAILS ?? "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
}

/**
 * E-mail autorizado a administrar a PLATAFORMA (SYSGC): precisa constar em PLATAFORMA_ADMIN_EMAILS. Sem a variável
 * (ou vazia), ninguém é autorizado — falha fechada. É a SEGUNDA barreira: a primeira é ser um administrador ativo da
 * plataforma (tabela própria, `administradores_plataforma`) com sessão própria; usuários operacionais das
 * conveniências nunca são administradores da plataforma, qualquer que seja o papel ou o e-mail.
 */
export function emailAutorizadoPlataforma(email: string | null | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  if (typeof email !== "string" || !email.trim()) return false;
  return emailsAdminPlataforma(env).includes(email.trim().toLowerCase());
}

/** Janela em que uma conciliação bem-sucedida vale como "verificação recente" antes de suspender por atraso. */
export const VALIDADE_CONCILIACAO_MS = 6 * 60 * 60 * 1000;
/** Intervalo mínimo entre tentativas de conciliação disparadas por requisições (não martela o Asaas fora do ar). */
export const INTERVALO_TENTATIVA_CONCILIACAO_MS = 5 * 60 * 1000;
