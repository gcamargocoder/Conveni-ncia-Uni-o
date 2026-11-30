import type { Prisma } from "@prisma/client";
import { prisma } from "../prisma/client";

/**
 * Separação de identidades, imposta NO SERVIDOR: um e-mail de administrador ATIVO da plataforma (SYSGC) nunca é uma identidade
 * operacional (loja). Mesmo que exista (ou venha a existir) uma linha em `usuarios` com esse e-mail, ela não autentica, não mantém
 * sessão, não recupera senha e não pode ser (re)ativada ou criada. A linha operacional, se existir, é preservada com todo o histórico.
 */
export type ClienteDb = Prisma.TransactionClient | typeof prisma;

export async function emailPertenceAPlataforma(email: string, db: ClienteDb = prisma): Promise<boolean> {
  const e = email.trim().toLowerCase();
  if (!e) return false;
  return (await db.administradorPlataforma.findFirst({ where: { email: e, ativo: true }, select: { id: true } })) !== null;
}

export const MENSAGEM_EMAIL_DA_PLATAFORMA =
  "Este e-mail é de um administrador da plataforma SYSGC e não pode ser usado como acesso operacional de uma conveniência.";
