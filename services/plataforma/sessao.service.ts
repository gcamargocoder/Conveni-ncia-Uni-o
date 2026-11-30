import { prisma } from "../prisma/client";
import { gerarToken, hashToken } from "@/lib/auth/token";
import { emailAutorizadoPlataforma } from "@/lib/licenca/config";
import { PLATAFORMA_ABSOLUTA_MS, PLATAFORMA_INATIVIDADE_MS, PLATAFORMA_RENOVAR_APOS_MS } from "@/lib/plataforma/constantes";

/**
 * Sessões da PLATAFORMA. Tabela, token e cookie próprios: nada aqui lê `sessoes` (operacional) e nada do lado
 * operacional lê `sessoes_plataforma`.
 */

export interface SessaoPlataformaAtiva {
  sessaoId: string;
  expiraEm: Date;
  expiraAbsolutaEm: Date;
  administrador: { id: string; email: string; nome: string };
}

export async function criarSessaoPlataforma(
  administradorId: string,
  contexto: { ip?: string | null; userAgent?: string | null },
  agora = new Date()
): Promise<{ token: string; expiraAbsolutaEm: Date }> {
  const token = gerarToken();
  const expiraAbsolutaEm = new Date(agora.getTime() + PLATAFORMA_ABSOLUTA_MS);
  await prisma.sessaoPlataforma.create({
    data: {
      administrador_id: administradorId,
      token_hash: hashToken(token),
      expira_em: new Date(agora.getTime() + PLATAFORMA_INATIVIDADE_MS),
      expira_absoluta_em: expiraAbsolutaEm,
      ultimo_uso_em: agora,
      ip: contexto.ip?.slice(0, 64) ?? null,
      user_agent: contexto.userAgent?.slice(0, 300) ?? null,
    },
  });
  return { token, expiraAbsolutaEm };
}

/**
 * Valida o token do cookie da plataforma contra o banco. `null` para QUALQUER motivo (inexistente, expirada,
 * administrador desativado, e-mail fora de PLATAFORMA_ADMIN_EMAILS ou variável ausente) — quem chama não diferencia.
 * Renova a inatividade (2 h) gravando no máximo a cada 5 min, sempre limitada ao teto absoluto (8 h).
 */
export async function validarSessaoPlataforma(
  token: string | undefined | null,
  agora = new Date(),
  env: NodeJS.ProcessEnv = process.env
): Promise<SessaoPlataformaAtiva | null> {
  if (!token || token.length > 200) return null;

  const sessao = await prisma.sessaoPlataforma.findUnique({
    where: { token_hash: hashToken(token) },
    include: { administrador: { select: { id: true, email: true, nome: true, ativo: true } } },
  });
  if (!sessao) return null;

  const expirada = sessao.expira_em <= agora || sessao.expira_absoluta_em <= agora;
  if (expirada || !sessao.administrador.ativo) {
    await prisma.sessaoPlataforma.deleteMany({ where: { id: sessao.id } });
    return null;
  }
  // Segunda barreira, conferida a CADA validação (não só no login): remover o e-mail da lista tira o acesso na hora.
  if (!emailAutorizadoPlataforma(sessao.administrador.email, env)) return null;

  let expiraEm = sessao.expira_em;
  if (agora.getTime() - sessao.ultimo_uso_em.getTime() > PLATAFORMA_RENOVAR_APOS_MS) {
    expiraEm = new Date(Math.min(agora.getTime() + PLATAFORMA_INATIVIDADE_MS, sessao.expira_absoluta_em.getTime()));
    await prisma.sessaoPlataforma.update({ where: { id: sessao.id }, data: { ultimo_uso_em: agora, expira_em: expiraEm } });
  }

  return {
    sessaoId: sessao.id,
    expiraEm,
    expiraAbsolutaEm: sessao.expira_absoluta_em,
    administrador: { id: sessao.administrador.id, email: sessao.administrador.email, nome: sessao.administrador.nome },
  };
}

export async function revogarSessaoPlataformaPorToken(token: string | undefined | null): Promise<void> {
  if (!token) return;
  await prisma.sessaoPlataforma.deleteMany({ where: { token_hash: hashToken(token) } });
}

export async function revogarSessoesDoAdministrador(administradorId: string): Promise<number> {
  const { count } = await prisma.sessaoPlataforma.deleteMany({ where: { administrador_id: administradorId } });
  return count;
}

export async function limparSessoesPlataformaExpiradas(agora = new Date()): Promise<void> {
  await prisma.sessaoPlataforma.deleteMany({
    where: { OR: [{ expira_absoluta_em: { lt: agora } }, { expira_em: { lt: agora } }] },
  });
}
