import type { ConfigLimite } from "@/lib/auth/limitador";

const MINUTO = 60 * 1000;
const HORA = 60 * MINUTO;

/**
 * Limites do login da plataforma. Mesmo mecanismo do login operacional (tabela limites_tentativa), mas com CHAVES
 * próprias (prefixo `plat:`) e limites mais duros: errar o login das lojas não consome estes contadores, nem o inverso.
 */
export const LIMITE_PLATAFORMA_LOGIN_CONTA: ConfigLimite = {
  limite: 5,
  janelaMs: 15 * MINUTO,
  degrausMs: [5 * MINUTO, 15 * MINUTO, HORA, 4 * HORA, 24 * HORA],
  decaimentoMs: 24 * HORA,
};

export const LIMITE_PLATAFORMA_LOGIN_IP: ConfigLimite = {
  limite: 10,
  janelaMs: 15 * MINUTO,
  degrausMs: [15 * MINUTO, HORA, 4 * HORA],
  decaimentoMs: 24 * HORA,
};

/** Senha atual errada na troca de senha, por administrador. */
export const LIMITE_PLATAFORMA_TROCA_SENHA: ConfigLimite = {
  limite: 5,
  janelaMs: HORA,
  degrausMs: [HORA, 4 * HORA],
  decaimentoMs: 24 * HORA,
};
