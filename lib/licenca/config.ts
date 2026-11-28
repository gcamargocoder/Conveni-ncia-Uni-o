/**
 * Configuração do licenciamento (variáveis de ambiente). Nada aqui tem valor padrão perigoso:
 *  - LICENCIAMENTO_ATIVO   "true" liga o BLOQUEIO. Desligado (padrão) o módulo só mostra a tela Assinatura e NUNCA bloqueia.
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

export interface ConfigAsaas {
  configurado: boolean;
  ambiente: AmbienteAsaas;
  baseUrl: string;
  apiKey: string | null;
}

export function configAsaas(env: NodeJS.ProcessEnv = process.env): ConfigAsaas {
  const ambiente: AmbienteAsaas = env.ASAAS_AMBIENTE === "production" ? "production" : "sandbox";
  const apiKey = env.ASAAS_API_KEY && env.ASAAS_API_KEY.trim().length > 0 ? env.ASAAS_API_KEY.trim() : null;
  return { configurado: apiKey !== null, ambiente, baseUrl: URL_BASE_ASAAS[ambiente], apiKey };
}

export function tokenDoWebhook(env: NodeJS.ProcessEnv = process.env): string | null {
  const t = env.ASAAS_WEBHOOK_TOKEN?.trim();
  return t && t.length >= 32 ? t : null;
}

export function emailsAdminPlataforma(env: NodeJS.ProcessEnv = process.env): string[] {
  return (env.PLATAFORMA_ADMIN_EMAILS ?? "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
}

/** Administrador da PLATAFORMA: papel admin E e-mail na lista explícita. Sem a variável, ninguém. */
export function ehAdminPlataforma(usuario: { papel: string; email: string } | null | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!usuario || usuario.papel !== "admin") return false;
  return emailsAdminPlataforma(env).includes(usuario.email.toLowerCase());
}

/** Janela em que uma conciliação bem-sucedida vale como "verificação recente" antes de suspender por atraso. */
export const VALIDADE_CONCILIACAO_MS = 6 * 60 * 60 * 1000;
/** Intervalo mínimo entre tentativas de conciliação disparadas por requisições (não martela o Asaas fora do ar). */
export const INTERVALO_TENTATIVA_CONCILIACAO_MS = 5 * 60 * 1000;
