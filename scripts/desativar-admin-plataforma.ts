/**
 * Desativa um administrador da PLATAFORMA SYSGC e encerra TODAS as sessões dele. Não apaga a linha (a auditoria
 * continua apontando para ela). Uso:
 *
 *   npm run plataforma:desativar -- --email admin@sysgc.com.br
 *
 * Exige acesso ao banco (DATABASE_URL). Reativar só pelo procedimento de recuperação (`plataforma:criar --recuperar`).
 */
import { perguntar } from "./perguntar";
import { prisma } from "../services/prisma/client";
import { desativarAdministradorPlataforma } from "../services/plataforma/administradores.service";
import { emailValido, normalizarEmail } from "../lib/auth/senha";

function argumento(nome: string): string | undefined {
  const i = process.argv.indexOf(`--${nome}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function principal() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL não definida.");
  const u = new URL(url);
  console.log(`Banco de destino: ${u.hostname}:${u.port || "5432"}${u.pathname}`);

  const email = normalizarEmail(argumento("email") ?? (await perguntar("E-mail do administrador a desativar: ")));
  if (!emailValido(email)) throw new Error("E-mail inválido.");
  if (process.stdin.isTTY) {
    const resposta = (await perguntar(`Digite DESATIVAR para desativar ${email}: `)).trim();
    if (resposta !== "DESATIVAR") throw new Error("Cancelado.");
  }
  const r = await desativarAdministradorPlataforma({ email });
  console.log(`Administrador ${email} desativado. ${r.sessoesRevogadas} sessão(ões) encerrada(s).`);
}

principal()
  .catch((e) => {
    console.error(`Erro: ${(e as Error).message}`);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
