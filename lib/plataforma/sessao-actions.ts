"use server";

import { autenticarPlataforma } from "@/services/plataforma/auth.service";
import { trocarSenhaPlataforma } from "@/services/plataforma/administradores.service";
import { registrarAuditoriaSegura } from "@/services/plataforma/auditoria.service";
import { revogarSessaoPlataformaPorToken, validarSessaoPlataforma } from "@/services/plataforma/sessao.service";
import {
  definirCookiePlataforma,
  lerTokenDoCookiePlataforma,
  limparCookiePlataforma,
  obterIpPlataforma,
  obterUserAgentPlataforma,
  verificarAcessoPlataforma,
} from "@/lib/plataforma/servidor";
import { destinoPlataformaSeguro, ROTA_LOGIN_PLATAFORMA } from "@/lib/plataforma/constantes";
import { formatarEspera } from "@/lib/auth/limitador";
import { normalizarEmail } from "@/lib/auth/senha";

/**
 * Server Actions de autenticação da PLATAFORMA. Login e logout são públicos por natureza (só mexem no cookie da
 * própria plataforma). A troca de senha exige sessão da plataforma. O Next valida Origin/Host em toda Server Action
 * (CSRF) e o cookie é SameSite=Strict.
 */

export interface ResultadoLoginPlataformaAction {
  sucesso: boolean;
  erro?: string;
  destino?: string;
}

const ERRO_CREDENCIAIS = "E-mail ou senha incorretos.";
const ERRO_INTERNO = "Não foi possível concluir a operação agora. Tente novamente.";

export async function loginPlataformaAction(entrada: { email: string; senha: string; next?: string | null }): Promise<ResultadoLoginPlataformaAction> {
  if (typeof entrada?.email !== "string" || typeof entrada?.senha !== "string") return { sucesso: false, erro: ERRO_CREDENCIAIS };
  const email = normalizarEmail(entrada.email);
  if (!email || !entrada.senha) return { sucesso: false, erro: "Informe o e-mail e a senha." };

  let resultado;
  try {
    resultado = await autenticarPlataforma({ email, senha: entrada.senha, ip: await obterIpPlataforma(), userAgent: await obterUserAgentPlataforma() });
  } catch (e) {
    console.error(`[plataforma] erro inesperado no login: ${(e as Error)?.name ?? "desconhecido"}`);
    return { sucesso: false, erro: ERRO_INTERNO };
  }

  if (!resultado.ok) {
    return {
      sucesso: false,
      erro: resultado.motivo === "bloqueado" ? `Muitas tentativas. Tente novamente em ${formatarEspera(resultado.esperaMs)}.` : ERRO_CREDENCIAIS,
    };
  }

  await definirCookiePlataforma(resultado.token, resultado.expiraAbsolutaEm);
  return { sucesso: true, destino: destinoPlataformaSeguro(entrada.next) };
}

export async function logoutPlataformaAction(): Promise<{ sucesso: boolean }> {
  const token = await lerTokenDoCookiePlataforma();
  if (token) {
    const sessao = await validarSessaoPlataforma(token).catch(() => null);
    await revogarSessaoPlataformaPorToken(token);
    if (sessao) await registrarAuditoriaSegura({ evento: "LOGOUT", administradorId: sessao.administrador.id, ip: await obterIpPlataforma() });
  }
  await limparCookiePlataforma();
  return { sucesso: true };
}

export interface ResultadoTrocaSenhaAction {
  sucesso: boolean;
  erro?: string;
  /** Depois de trocar a senha TODAS as sessões foram revogadas: a tela deve ir para o login. */
  destino?: string;
}

export async function trocarSenhaPlataformaAction(entrada: { senhaAtual: string; novaSenha: string; confirmacao: string }): Promise<ResultadoTrocaSenhaAction> {
  const acesso = await verificarAcessoPlataforma();
  if (!acesso.ok) return { sucesso: false, erro: acesso.erro };
  if (typeof entrada?.senhaAtual !== "string" || typeof entrada?.novaSenha !== "string" || typeof entrada?.confirmacao !== "string") {
    return { sucesso: false, erro: "Pedido inválido." };
  }
  if (entrada.novaSenha !== entrada.confirmacao) return { sucesso: false, erro: "A confirmação não é igual à nova senha." };

  try {
    const r = await trocarSenhaPlataforma({
      administradorId: acesso.sessao.administrador.id,
      senhaAtual: entrada.senhaAtual,
      novaSenha: entrada.novaSenha,
      ip: await obterIpPlataforma(),
      userAgent: await obterUserAgentPlataforma(),
    });
    if (!r.ok) {
      if (r.motivo === "bloqueado") return { sucesso: false, erro: `Muitas tentativas. Tente novamente em ${formatarEspera(r.esperaMs ?? 0)}.` };
      if (r.motivo === "senha_atual") return { sucesso: false, erro: "A senha atual está incorreta." };
      if (r.motivo === "igual") return { sucesso: false, erro: "A nova senha deve ser diferente da atual." };
      if (r.motivo === "politica") return { sucesso: false, erro: (r.erros ?? []).join(" ") || "A nova senha não atende à política." };
      return { sucesso: false, erro: ERRO_INTERNO };
    }
  } catch (e) {
    console.error(`[plataforma] erro inesperado na troca de senha: ${(e as Error)?.name ?? "desconhecido"}`);
    return { sucesso: false, erro: ERRO_INTERNO };
  }

  await limparCookiePlataforma();
  return { sucesso: true, destino: ROTA_LOGIN_PLATAFORMA };
}
