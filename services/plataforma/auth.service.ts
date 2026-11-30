import { prisma } from "../prisma/client";
import { bloqueioRestante, devolverTentativa, limparChave, reservarTentativa } from "../auth/limitador.store";
import { criarSessaoPlataforma, limparSessoesPlataformaExpiradas } from "./sessao.service";
import { registrarAuditoriaSegura } from "./auditoria.service";
import { normalizarIp } from "@/lib/auth/ip";
import { emailValido, gastarTempoDeVerificacao, normalizarEmail, SENHA_TAMANHO_MAXIMO, verificarSenha } from "@/lib/auth/senha";
import { hashIdentificador } from "@/lib/auth/token";
import { emailAutorizadoPlataforma } from "@/lib/licenca/config";
import { LIMITE_PLATAFORMA_LOGIN_CONTA, LIMITE_PLATAFORMA_LOGIN_IP } from "@/lib/plataforma/limites";

/**
 * Login da PLATAFORMA. Independente do login operacional: outra tabela (`administradores_plataforma`), outra sessão,
 * outros contadores de tentativas (prefixo `plat:`) e a segunda barreira PLATAFORMA_ADMIN_EMAILS.
 */

export const chaveContaPlataforma = (email: string) => `plat:login:conta:${hashIdentificador(email)}`;
export const chaveIpPlataforma = (ip: string) => `plat:login:ip:${ip}`;

export type ResultadoLoginPlataforma =
  | { ok: true; token: string; expiraAbsolutaEm: Date; administrador: { id: string; nome: string; email: string } }
  | { ok: false; motivo: "credenciais" }
  | { ok: false; motivo: "bloqueado"; esperaMs: number };

export async function autenticarPlataforma(
  entrada: { email: string; senha: string; ip: string; userAgent?: string | null },
  agora = new Date(),
  env: NodeJS.ProcessEnv = process.env
): Promise<ResultadoLoginPlataforma> {
  const email = normalizarEmail(entrada.email);
  const identificador = hashIdentificador(email);
  const contaChave = chaveContaPlataforma(email);
  const ipChave = chaveIpPlataforma(normalizarIp(entrada.ip));
  const contexto = { ip: entrada.ip, userAgent: entrada.userAgent ?? null, identificador };

  // Bloqueio vigente: nem a senha certa passa (idêntico para e-mails inexistentes). Não conta.
  const espera = await bloqueioRestante([contaChave, ipChave], agora);
  if (espera > 0) {
    await registrarAuditoriaSegura({ evento: "LOGIN_BLOQUEADO", ...contexto });
    return { ok: false, motivo: "bloqueado", esperaMs: espera };
  }

  // A tentativa é RESERVADA antes de verificar a senha (contador travado por linha): rajadas simultâneas não passam do limite.
  const reservaConta = await reservarTentativa(contaChave, LIMITE_PLATAFORMA_LOGIN_CONTA, agora);
  const reservaIp = await reservarTentativa(ipChave, LIMITE_PLATAFORMA_LOGIN_IP, agora);
  if (!reservaConta.permitida || !reservaIp.permitida) {
    await registrarAuditoriaSegura({ evento: "LOGIN_BLOQUEADO", ...contexto });
    return { ok: false, motivo: "bloqueado", esperaMs: Math.max(reservaConta.esperaMs, reservaIp.esperaMs) };
  }

  const administrador =
    emailValido(email) && entrada.senha.length <= SENHA_TAMANHO_MAXIMO
      ? await prisma.administradorPlataforma.findUnique({ where: { email } })
      : null;

  // Só verifica a senha de verdade se o administrador existe, está ativo E o e-mail consta em PLATAFORMA_ADMIN_EMAILS;
  // nos demais casos gasta o mesmo tempo de CPU, para o tempo de resposta não revelar o motivo.
  const elegivel = !!administrador && administrador.ativo && emailAutorizadoPlataforma(administrador.email, env);
  let senhaConfere = false;
  if (administrador && elegivel) senhaConfere = await verificarSenha(entrada.senha, administrador.senha_hash);
  else await gastarTempoDeVerificacao(entrada.senha.slice(0, SENHA_TAMANHO_MAXIMO));

  if (!administrador || !elegivel || !senhaConfere) {
    await registrarAuditoriaSegura({ evento: "LOGIN_FALHA", administradorId: administrador?.id ?? null, ...contexto });
    return { ok: false, motivo: "credenciais" }; // mensagem única; a tentativa já está contada
  }

  // Sucesso: zera o contador da conta; a tentativa bem-sucedida é devolvida ao IP (só falhas consomem o limite).
  await limparChave(contaChave);
  await devolverTentativa(ipChave, agora);
  const { token, expiraAbsolutaEm } = await criarSessaoPlataforma(administrador.id, { ip: entrada.ip, userAgent: entrada.userAgent }, agora);
  await prisma.administradorPlataforma.update({ where: { id: administrador.id }, data: { ultimo_login_em: agora } });
  await limparSessoesPlataformaExpiradas(agora).catch(() => undefined);
  await registrarAuditoriaSegura({ evento: "LOGIN_OK", administradorId: administrador.id, ...contexto });

  return { ok: true, token, expiraAbsolutaEm, administrador: { id: administrador.id, nome: administrador.nome, email: administrador.email } };
}
