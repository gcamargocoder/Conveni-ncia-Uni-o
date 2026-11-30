/** Tipos do contrato eletrônico. Sem dependências: usados no servidor, nos testes e na interface. */

export type CodigoPlanoContrato = "ANUAL" | "MENSAL";

/** Dados que o SERVIDOR injeta no modelo do contrato. Nada aqui vem livremente do navegador. */
export interface ContextoContrato {
  plano: { codigo: CodigoPlanoContrato; valorMensalCentavos: number };
  contratante: { nome: string; documento: string; email: string | null };
  /** Dia civil (America/Sao_Paulo) da contratação = vencimento da 1ª mensalidade. Formato AAAA-MM-DD. */
  dataContratacao: string;
}

export interface ClausulaContrato {
  numero: number;
  titulo: string;
  /** Cada item vira um parágrafo numerado (1.1, 1.2...). */
  itens: string[];
}

/** Modelo versionado do contrato. Uma versão publicada NUNCA é editada: mudança = nova versão em outro arquivo. */
export interface ModeloContrato {
  versao: string;
  /** Data (AAAA-MM-DD) em que ESTA versão foi redigida. */
  dataVersao: string;
  titulo: string;
  avisoJuridico: string;
  clausulas: (ctx: ContextoContrato) => ClausulaContrato[];
}

export interface ContratoMontado {
  versao: string;
  dataVersao: string;
  titulo: string;
  /** Texto integral e exato. É ISTO que é exibido, aceito, gravado, "hasheado" e posto no PDF. */
  texto: string;
  clausulas: ClausulaContrato[];
}
