import { prisma } from "../prisma/client";
import { bloqueioRestante, limparChave, reservarTentativa } from "../auth/limitador.store";
import { registrarAuditoria } from "./auditoria.service";
import { ErroPlataforma } from "./erro";
import { emailValido, gerarHashSenha, normalizarEmail, verificarSenha } from "@/lib/auth/senha";
import { emailAutorizadoPlataforma } from "@/lib/licenca/config";
import { LIMITE_PLATAFORMA_TROCA_SENHA } from "@/lib/plataforma/limites";
import { validarPoliticaSenhaPlataforma } from "@/lib/plataforma/politica-senha";

/**
 * Ciclo de vida dos administradores da PLATAFORMA: provisionamento, troca de senha, recuperação e desativação.
 * Trocar a senha, recuperá-la e desativar o administrador REVOGAM todas as sessões dele, na mesma transação.
 */

function validarEmailNome(emailBruto: string, nomeBruto: string): { email: string; nome: string } {
  const email = normalizarEmail(emailBruto);
  const nome = nomeBruto.trim();
  if (!emailValido(email)) throw new ErroPlataforma("E-mail inválido.", "EMAIL_INVALIDO");
  if (nome.length < 2) throw new ErroPlataforma("Informe o nome.", "NOME_INVALIDO");
  return { email, nome };
}

function exigirAutorizado(email: string, env: NodeJS.ProcessEnv): void {
  if (!emailAutorizadoPlataforma(email, env)) {
    throw new ErroPlataforma("Este e-mail não consta em PLATAFORMA_ADMIN_EMAILS (ou a variável não está definida).", "EMAIL_NAO_AUTORIZADO");
  }
}

function exigirPolitica(senha: string, email: string): void {
  const erros = validarPoliticaSenhaPlataforma(senha, email);
  if (erros.length > 0) throw new ErroPlataforma(erros.join(" "), "SENHA_FRACA");
}

/**
 * Cria o PRIMEIRO administrador da plataforma. Recusa quando:
 *  - o e-mail não consta em PLATAFORMA_ADMIN_EMAILS;
 *  - já existe um administrador ativo (use a recuperação, que é excepcional);
 *  - o e-mail pertence a um usuário operacional ATIVO de conveniência (as identidades são independentes: nunca reaproveite
 *    a conta de uma loja como administrador da plataforma).
 */
export async function criarAdministradorPlataforma(
  entrada: { email: string; nome: string; senha: string },
  env: NodeJS.ProcessEnv = process.env
): Promise<{ id: string; email: string }> {
  const { email, nome } = validarEmailNome(entrada.email, entrada.nome);
  exigirAutorizado(email, env);
  exigirPolitica(entrada.senha, email);

  if ((await prisma.administradorPlataforma.count({ where: { ativo: true } })) > 0) {
    throw new ErroPlataforma("Já existe um administrador ativo da plataforma. Use a recuperação de senha (excepcional) se o acesso foi perdido.", "ADMIN_JA_EXISTE");
  }
  // Só uma conta operacional ATIVA bloqueia: uma conta desativada (transição deliberada, preservada para vendas e histórico) não autentica mais.
  if (await prisma.usuario.findFirst({ where: { email, ativo: true }, select: { id: true } })) {
    throw new ErroPlataforma("Este e-mail pertence a um usuário operacional ATIVO. A identidade da plataforma precisa ser independente: desative o acesso operacional antes (sem apagar a conta) ou use outro e-mail.", "EMAIL_OPERACIONAL");
  }

  const senha_hash = await gerarHashSenha(entrada.senha);
  try {
    return await prisma.$transaction(async (tx) => {
      const criado = await tx.administradorPlataforma.create({
        data: { email, nome, senha_hash, senha_alterada_em: new Date() },
        select: { id: true, email: true },
      });
      await registrarAuditoria({ evento: "ADMIN_CRIADO", administradorId: criado.id }, tx);
      return criado;
    });
  } catch (e) {
    if ((e as { code?: string }).code === "P2002") throw new ErroPlataforma("Já existe um administrador da plataforma com este e-mail.", "EMAIL_DUPLICADO");
    throw e;
  }
}

/**
 * RECUPERAÇÃO excepcional (acesso perdido): redefine a senha de um administrador JÁ existente, reativa-o e revoga todas
 * as sessões. Exige acesso à infraestrutura (script), como o provisionamento. Não cria administradores.
 */
export async function recuperarAdministradorPlataforma(
  entrada: { email: string; senha: string },
  env: NodeJS.ProcessEnv = process.env
): Promise<{ id: string; sessoesRevogadas: number }> {
  const email = normalizarEmail(entrada.email);
  exigirAutorizado(email, env);
  exigirPolitica(entrada.senha, email);
  const existente = await prisma.administradorPlataforma.findUnique({ where: { email }, select: { id: true } });
  if (!existente) throw new ErroPlataforma("Não existe administrador da plataforma com este e-mail.", "ADMIN_INEXISTENTE");

  const senha_hash = await gerarHashSenha(entrada.senha);
  return prisma.$transaction(async (tx) => {
    await tx.administradorPlataforma.update({ where: { id: existente.id }, data: { senha_hash, ativo: true, senha_alterada_em: new Date() } });
    const { count } = await tx.sessaoPlataforma.deleteMany({ where: { administrador_id: existente.id } });
    await registrarAuditoria({ evento: "SENHA_RECUPERADA", administradorId: existente.id, detalhes: { sessoesRevogadas: count } }, tx);
    return { id: existente.id, sessoesRevogadas: count };
  });
}

export type ResultadoTrocaSenha =
  | { ok: true; sessoesRevogadas: number }
  | { ok: false; motivo: "senha_atual" | "igual" | "politica" | "bloqueado" | "inexistente"; erros?: string[]; esperaMs?: number };

/** Troca a senha do próprio administrador (exige a senha atual). Revoga TODAS as sessões, inclusive a atual. */
export async function trocarSenhaPlataforma(
  entrada: { administradorId: string; senhaAtual: string; novaSenha: string; ip?: string | null; userAgent?: string | null },
  agora = new Date()
): Promise<ResultadoTrocaSenha> {
  const chave = `plat:senha:${entrada.administradorId}`;
  const espera = await bloqueioRestante([chave], agora);
  if (espera > 0) return { ok: false, motivo: "bloqueado", esperaMs: espera };
  const reserva = await reservarTentativa(chave, LIMITE_PLATAFORMA_TROCA_SENHA, agora);
  if (!reserva.permitida) return { ok: false, motivo: "bloqueado", esperaMs: reserva.esperaMs };

  const admin = await prisma.administradorPlataforma.findUnique({ where: { id: entrada.administradorId } });
  if (!admin || !admin.ativo) return { ok: false, motivo: "inexistente" };
  if (!(await verificarSenha(entrada.senhaAtual, admin.senha_hash))) return { ok: false, motivo: "senha_atual" };
  await limparChave(chave);

  const erros = validarPoliticaSenhaPlataforma(entrada.novaSenha, admin.email);
  if (erros.length > 0) return { ok: false, motivo: "politica", erros };
  if (await verificarSenha(entrada.novaSenha, admin.senha_hash)) return { ok: false, motivo: "igual" };

  const senha_hash = await gerarHashSenha(entrada.novaSenha);
  return prisma.$transaction(async (tx) => {
    await tx.administradorPlataforma.update({ where: { id: admin.id }, data: { senha_hash, senha_alterada_em: agora } });
    const { count } = await tx.sessaoPlataforma.deleteMany({ where: { administrador_id: admin.id } });
    await registrarAuditoria(
      { evento: "SENHA_ALTERADA", administradorId: admin.id, ip: entrada.ip, userAgent: entrada.userAgent, detalhes: { sessoesRevogadas: count } },
      tx
    );
    return { ok: true as const, sessoesRevogadas: count };
  });
}

/** Desativa o administrador e revoga TODAS as sessões dele. Não apaga a linha (a auditoria continua apontando para ela). */
export async function desativarAdministradorPlataforma(entrada: { email: string }): Promise<{ id: string; sessoesRevogadas: number }> {
  const email = normalizarEmail(entrada.email);
  const admin = await prisma.administradorPlataforma.findUnique({ where: { email }, select: { id: true } });
  if (!admin) throw new ErroPlataforma("Não existe administrador da plataforma com este e-mail.", "ADMIN_INEXISTENTE");
  return prisma.$transaction(async (tx) => {
    await tx.administradorPlataforma.update({ where: { id: admin.id }, data: { ativo: false } });
    const { count } = await tx.sessaoPlataforma.deleteMany({ where: { administrador_id: admin.id } });
    await registrarAuditoria({ evento: "ADMIN_DESATIVADO", administradorId: admin.id, detalhes: { sessoesRevogadas: count } }, tx);
    return { id: admin.id, sessoesRevogadas: count };
  });
}
