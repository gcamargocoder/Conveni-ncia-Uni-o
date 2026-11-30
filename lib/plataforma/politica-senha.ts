import { validarPoliticaSenha } from "@/lib/auth/politica-senha";

/** Senha da plataforma: mais exigente que a dos usuários das conveniências (mínimo de 14 caracteres). */
export const SENHA_PLATAFORMA_TAMANHO_MINIMO = 14;

export function validarPoliticaSenhaPlataforma(senha: string, email?: string): string[] {
  if (typeof senha !== "string" || senha.length < SENHA_PLATAFORMA_TAMANHO_MINIMO) {
    return [`A senha da plataforma deve ter pelo menos ${SENHA_PLATAFORMA_TAMANHO_MINIMO} caracteres.`];
  }
  return validarPoliticaSenha(senha, email);
}
