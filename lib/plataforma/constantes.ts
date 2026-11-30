/**
 * Constantes da identidade da PLATAFORMA (SYSGC), seguras para o runtime Edge (usadas pelo middleware):
 * não importam nada de Node, Prisma ou next/headers. Nada aqui é compartilhado com a sessão operacional das
 * conveniências (lib/auth/constantes.ts) — cookie, prazos e rotas são próprios.
 */

export const EM_PRODUCAO = process.env.NODE_ENV === "production";

/**
 * Cookie EXCLUSIVO da plataforma. Em produção o prefixo `__Host-` obriga o navegador a só aceitá-lo se for Secure,
 * Path=/ e sem Domain (um subdomínio não consegue sobrescrevê-lo). Em desenvolvimento (http) o prefixo não pode ser usado.
 * O nome é diferente do cookie operacional de propósito: um não autoriza o outro em nenhuma hipótese.
 */
export const COOKIE_PLATAFORMA = EM_PRODUCAO ? "__Host-plataforma" : "plataforma";

const MINUTO = 60 * 1000;
const HORA = 60 * MINUTO;

/** Inatividade máxima da sessão administrativa. */
export const PLATAFORMA_INATIVIDADE_MS = 2 * HORA;
/** Teto absoluto: mesmo com uso contínuo, é preciso entrar de novo após este prazo. */
export const PLATAFORMA_ABSOLUTA_MS = 8 * HORA;
/** A renovação da inatividade só grava no banco se o último uso for mais antigo que isto. */
export const PLATAFORMA_RENOVAR_APOS_MS = 5 * MINUTO;

export const ROTA_PAINEL_PLATAFORMA = "/plataforma";
export const ROTA_LOGIN_PLATAFORMA = "/plataforma/login";

/** Página (ou subcaminho) da área da plataforma. */
export function rotaDaPlataforma(pathname: string): boolean {
  return pathname === ROTA_PAINEL_PLATAFORMA || pathname.startsWith(`${ROTA_PAINEL_PLATAFORMA}/`);
}

/** Endpoints de API da plataforma (hoje nenhum; qualquer um que surja já nasce protegido pelo middleware). */
export function rotaApiDaPlataforma(pathname: string): boolean {
  return pathname === "/api/plataforma" || pathname.startsWith("/api/plataforma/");
}

/** A única rota da plataforma que não exige sessão. */
export function rotaPublicaDaPlataforma(pathname: string): boolean {
  return pathname === ROTA_LOGIN_PLATAFORMA || pathname === `${ROTA_LOGIN_PLATAFORMA}/`;
}

/**
 * Impede open redirect e salto para fora da plataforma: só aceita caminhos da própria área (`/plataforma...`),
 * nunca o login, "//outro.com", "/\outro.com" ou URLs absolutas. Qualquer outra coisa → o painel.
 */
export function destinoPlataformaSeguro(destino: string | null | undefined): string {
  if (!destino || typeof destino !== "string") return ROTA_PAINEL_PLATAFORMA;
  if (!destino.startsWith("/") || destino.startsWith("//") || destino.includes("\\")) return ROTA_PAINEL_PLATAFORMA;
  if (/[\u0000-\u001f]/.test(destino)) return ROTA_PAINEL_PLATAFORMA;
  const caminho = destino.split("?")[0].split("#")[0];
  if (!rotaDaPlataforma(caminho) || rotaPublicaDaPlataforma(caminho)) return ROTA_PAINEL_PLATAFORMA;
  return destino;
}
