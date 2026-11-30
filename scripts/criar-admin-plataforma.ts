/**
 * Cria (uma única vez) o primeiro administrador da PLATAFORMA SYSGC.
 *
 * É uma identidade INDEPENDENTE dos usuários das conveniências: outra tabela (administradores_plataforma), outra senha,
 * outra sessão e outro cookie. Não existe cadastro público nem senha padrão; este script é o único caminho e exige
 * acesso ao banco (DATABASE_URL), ou seja, acesso à infraestrutura. Uso:
 *
 *   npm run plataforma:criar -- --email voce@sysgc.com.br --nome "Seu Nome"
 *
 * A senha (mínimo de 14 caracteres) é digitada no terminal, com entrada oculta e confirmação. NÃO existe variável de
 * ambiente nem argumento para a senha, de propósito: sem terminal interativo o script se recusa a rodar.
 *
 * Regras (todas no serviço): o e-mail precisa constar em PLATAFORMA_ADMIN_EMAILS; não pode ser o e-mail de um usuário
 * operacional; e o script recusa se já existir um administrador ativo.
 *
 * RECUPERAÇÃO (excepcional, acesso perdido): `--recuperar` redefine a senha de um administrador JÁ existente, reativa-o
 * e revoga todas as sessões. Não é o procedimento normal — para trocar a senha use a tela "Alterar senha".
 */
import { perguntar } from "./perguntar";
import { prisma } from "../services/prisma/client";
import { criarAdministradorPlataforma, recuperarAdministradorPlataforma } from "../services/plataforma/administradores.service";
import { ErroPlataforma } from "../services/plataforma/erro";
import { emailValido, normalizarEmail } from "../lib/auth/senha";

function argumento(nome: string): string | undefined {
  const i = process.argv.indexOf(`--${nome}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

/** Destino do banco SEM credenciais (para conferir, antes de digitar a senha, onde a conta será criada). */
function destinoDoBanco(): string {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL não definida.");
  const u = new URL(url);
  return `${u.hostname}:${u.port || "5432"}${u.pathname}`;
}

async function principal() {
  const recuperar = process.argv.includes("--recuperar");
  if (!process.stdin.isTTY) {
    throw new Error("Sem terminal interativo: a senha precisa ser digitada com entrada oculta. Rode o comando num terminal.");
  }

  console.log(`Banco de destino: ${destinoDoBanco()}`);
  const email = normalizarEmail(argumento("email") ?? (await perguntar("E-mail do administrador da plataforma: ")));
  if (!emailValido(email)) throw new Error("E-mail inválido.");
  const nome = recuperar ? "" : (argumento("nome") ?? (await perguntar("Nome: "))).trim();

  const senha = await perguntar("Senha (não aparece enquanto digita): ", true);
  const confirmacao = await perguntar("Confirme a senha: ", true);
  if (senha !== confirmacao) throw new Error("As senhas não coincidem.");

  if (recuperar) {
    const r = await recuperarAdministradorPlataforma({ email, senha });
    console.log(`Senha de ${email} redefinida e conta reativada. ${r.sessoesRevogadas} sessão(ões) encerrada(s).`);
  } else {
    await criarAdministradorPlataforma({ email, nome, senha });
    console.log(`Administrador da plataforma ${email} criado. Entre em /plataforma/login.`);
  }
}

principal()
  .catch((e) => {
    console.error(`Erro: ${e instanceof ErroPlataforma || e instanceof Error ? e.message : "falha inesperada."}`);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
