import * as React from "react";
import { cookies, headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { validarSessaoPlataforma, type SessaoPlataformaAtiva } from "@/services/plataforma/sessao.service";
import { COOKIE_SESSAO } from "@/lib/auth/constantes";
import { ipDoCliente } from "@/lib/auth/ip";
import { COOKIE_PLATAFORMA, EM_PRODUCAO, ROTA_LOGIN_PLATAFORMA } from "./constantes";

/**
 * Camada de autorização da PLATAFORMA para código de servidor (páginas e Server Actions). É INDEPENDENTE de
 * lib/auth/servidor.ts: lê só o cookie da plataforma e só a tabela `sessoes_plataforma`. Uma sessão operacional
 * (PDV/loja) nunca autoriza nada aqui, e uma sessão da plataforma nunca autoriza nada do lado operacional.
 *
 * O middleware faz apenas um filtro grosseiro por presença do cookie; a decisão real (sessão existe, não expirou,
 * administrador ativo, e-mail em PLATAFORMA_ADMIN_EMAILS) é tomada aqui, contra o banco, a cada requisição.
 */

// `cache` memoiza por requisição (layout + página não consultam o banco duas vezes). Fora do runtime de
// Server Components (ex.: testes) vira identidade.
const memoizar: <T extends (...args: never[]) => unknown>(fn: T) => T =
  (React as unknown as { cache?: <T>(fn: T) => T }).cache ?? ((fn) => fn);

export const MENSAGEM_PLATAFORMA_NAO_AUTENTICADA = "Sua sessão da plataforma expirou. Entre novamente para continuar.";

export async function obterIpPlataforma(): Promise<string> {
  const h = await headers();
  return ipDoCliente((nome) => h.get(nome));
}

export async function obterUserAgentPlataforma(): Promise<string | null> {
  return (await headers()).get("user-agent");
}

export const obterSessaoPlataformaAtual = memoizar(async (): Promise<SessaoPlataformaAtiva | null> => {
  const token = (await cookies()).get(COOKIE_PLATAFORMA)?.value;
  return validarSessaoPlataforma(token);
});

/**
 * Para páginas e layouts da plataforma. Sem sessão válida da plataforma:
 *  - quem traz uma sessão de conveniência (cookie operacional) e nenhum cookie da plataforma recebe 404 — a área
 *    não existe para o lado operacional;
 *  - os demais vão para /plataforma/login.
 */
export async function exigirPlataforma(): Promise<SessaoPlataformaAtiva> {
  const sessao = await obterSessaoPlataformaAtual();
  if (sessao) return sessao;
  const jar = await cookies();
  if (jar.get(COOKIE_SESSAO)?.value && !jar.get(COOKIE_PLATAFORMA)?.value) notFound();
  redirect(ROTA_LOGIN_PLATAFORMA);
}

export type ResultadoAcessoPlataforma = { ok: true; sessao: SessaoPlataformaAtiva } | { ok: false; erro: string };

/**
 * Para Server Actions da plataforma: nunca redireciona nem lança — devolve um resultado. TODA Server Action
 * administrativa precisa chamar isto como primeira instrução (um teste automatizado garante). Não há aqui nenhuma
 * regra de licença: a administração central não é bloqueada pela situação de nenhum cliente.
 */
export async function verificarAcessoPlataforma(): Promise<ResultadoAcessoPlataforma> {
  let sessao: SessaoPlataformaAtiva | null = null;
  try {
    sessao = await obterSessaoPlataformaAtual();
  } catch (e) {
    console.error(`[plataforma] erro ao validar sessão: ${(e as Error).name}`);
  }
  if (!sessao) return { ok: false, erro: MENSAGEM_PLATAFORMA_NAO_AUTENTICADA };
  return { ok: true, sessao };
}

export async function definirCookiePlataforma(token: string, expiraEm: Date): Promise<void> {
  (await cookies()).set(COOKIE_PLATAFORMA, token, {
    httpOnly: true,
    secure: EM_PRODUCAO,
    sameSite: "strict",
    path: "/",
    expires: expiraEm,
  });
}

export async function lerTokenDoCookiePlataforma(): Promise<string | undefined> {
  return (await cookies()).get(COOKIE_PLATAFORMA)?.value;
}

export async function limparCookiePlataforma(): Promise<void> {
  (await cookies()).set(COOKIE_PLATAFORMA, "", {
    httpOnly: true,
    secure: EM_PRODUCAO,
    sameSite: "strict",
    path: "/",
    maxAge: 0,
  });
}
