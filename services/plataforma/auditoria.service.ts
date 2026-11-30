import { prisma } from "../prisma/client";
import type { Prisma } from "@prisma/client";

export type EventoPlataforma =
  | "LOGIN_OK"
  | "LOGIN_FALHA"
  | "LOGIN_BLOQUEADO"
  | "LOGOUT"
  | "SESSOES_REVOGADAS"
  | "SENHA_ALTERADA"
  | "ADMIN_CRIADO"
  | "ADMIN_DESATIVADO"
  | "SENHA_RECUPERADA"
  | "FINANCEIRO_ACAO";

export interface EntradaAuditoria {
  evento: EventoPlataforma;
  administradorId?: string | null;
  /** SHA-256 truncado do e-mail informado — nunca o e-mail digitado nem a senha. */
  identificador?: string | null;
  ip?: string | null;
  userAgent?: string | null;
  /** Só valores simples e não secretos (contagens, motivos). Nunca senha, token ou hash. */
  detalhes?: Record<string, string | number | boolean | null>;
}

type Cliente = Pick<Prisma.TransactionClient, "auditoriaPlataforma">;

/** Grava um evento (somente acréscimo; o banco recusa UPDATE/DELETE). Pode participar de uma transação. */
export async function registrarAuditoria(e: EntradaAuditoria, tx: Cliente = prisma): Promise<void> {
  await tx.auditoriaPlataforma.create({
    data: {
      evento: e.evento,
      administrador_id: e.administradorId ?? null,
      identificador: e.identificador ?? null,
      ip: e.ip?.slice(0, 64) ?? null,
      user_agent: e.userAgent?.slice(0, 300) ?? null,
      detalhes: e.detalhes ?? undefined,
    },
  });
}

/** Para caminhos de login/logout: falha ao auditar nunca derruba a requisição (só o nome do erro vai ao log). */
export async function registrarAuditoriaSegura(e: EntradaAuditoria): Promise<void> {
  try {
    await registrarAuditoria(e);
  } catch (erro) {
    console.error(`[plataforma] falha ao registrar auditoria (${e.evento}): ${(erro as Error).name}`);
  }
}
