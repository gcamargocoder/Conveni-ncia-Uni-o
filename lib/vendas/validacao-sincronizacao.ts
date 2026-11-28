import { possuiPermissao } from "@/lib/auth/permissoes";
import type { Cargo } from "@/types/funcionario";
import type { FormaPagamento } from "@/types/venda";
import { validarPagamentosVenda, uuidOk, type PagamentoVenda } from "@/lib/caixa/validacao";
import { avaliarHorarioDaVenda } from "@/lib/vendas/horario";
import { calcularVenda, paraCentavos, paraMilesimos, MAX_VALOR_CENTAVOS, type DescontoInformado, type ModoDesconto } from "@/lib/vendas/desconto";

export { paraCentavos, paraMilesimos, MAX_VALOR_CENTAVOS };

/**
 * Regras do servidor para uma venda que chega da fila offline (ou do PDV online).
 * Lógica pura (sem banco): o serviço busca os dados de referência e chama aqui.
 *
 * Princípios:
 *  - Nada que vem do navegador é prova de nada: preço, quantidade, total e
 *    funcionário são conferidos contra o banco.
 *  - O sistema nunca descarta uma venda em silêncio (PRODUCT_RULES.md): quando algo
 *    não confere, a venda fica RETIDA para revisão de um administrador, com os motivos.
 *  - "bloqueante" = o payload não tem como virar uma venda válida (malformado, produto
 *    ou funcionário inexistente). "divergencia" = pode ser legítimo (preço mudou depois
 *    que o aparelho sincronizou, funcionário desativado depois da venda...) e só um
 *    administrador pode aprovar.
 */

export type GravidadeMotivo = "bloqueante" | "divergencia";

export interface MotivoRevisao {
  codigo: string;
  mensagem: string;
  gravidade: GravidadeMotivo;
  /** Posição do item no payload, quando o motivo é de um item. */
  item?: number;
}

export interface ItemRecebido {
  produto_id: string;
  quantidade: number;
  /** Preço ORIGINAL (conferido contra o cadastro). O desconto vem à parte, em `desconto`. */
  preco_unitario: number;
  /** Desconto por produto (por unidade): `{ tipo: "valor" | "percentual", valor }`. */
  desconto?: DescontoInformado | null;
}

export interface VendaRecebida {
  funcionario_id: string;
  /** "misto" = pagamento dividido (detalhado em `pagamentos`). */
  forma_pagamento: FormaPagamento | "misto";
  /** Caixa (terminal) da venda. Obrigatório: venda sem caixa fica retida para o administrador. */
  caixa_id?: string | null;
  pagamentos?: PagamentoVenda[];
  /** Relógio do terminal quando a venda ocorreu. */
  criado_em?: string;
  /** Se a venda foi feita sem conexão (informado pelo aparelho; serve à auditoria, não à autorização). */
  origem?: "online" | "offline";
  /** Total FINAL (já com desconto); o servidor recalcula e compara. */
  total?: number;
  /** Modalidade declarada pelo aparelho (auditoria): o servidor DERIVA a verdadeira e rejeita se divergir. */
  desconto_modo?: ModoDesconto;
  /** Desconto no total da venda (excludente com `itens[].desconto`). */
  desconto_venda?: DescontoInformado | null;
  dispositivo?: string;
  terminal?: string;
  itens: ItemRecebido[];
  cliente_id?: string | null;
}

export const FORMAS_PAGAMENTO: readonly (FormaPagamento | "misto")[] = ["dinheiro", "debito", "credito", "pix", "fiado", "misto"];
export const MAX_ITENS_POR_VENDA = 500;
/** Limites das colunas: quantidade Decimal(10,3), preço/total Decimal(10,2). */
export const MAX_QUANTIDADE = 9_999_999;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function uuidValido(valor: unknown): valor is string {
  return typeof valor === "string" && UUID.test(valor);
}

function bloqueante(codigo: string, mensagem: string, item?: number): MotivoRevisao {
  return { codigo, mensagem, gravidade: "bloqueante", item };
}

function divergencia(codigo: string, mensagem: string, item?: number): MotivoRevisao {
  return { codigo, mensagem, gravidade: "divergencia", item };
}

/** Valida apenas a forma do payload (sem consultar o banco). */
export function validarEstruturaVenda(id: unknown, payload: unknown): MotivoRevisao[] {
  const motivos: MotivoRevisao[] = [];

  if (!uuidValido(id)) motivos.push(bloqueante("id_invalido", "Identificador da venda inválido."));
  if (typeof payload !== "object" || payload === null) {
    motivos.push(bloqueante("payload_invalido", "Venda sem conteúdo válido."));
    return motivos;
  }
  const p = payload as Record<string, unknown>;

  if (!uuidValido(p.funcionario_id)) motivos.push(bloqueante("funcionario_invalido", "Funcionário da venda inválido."));
  if (typeof p.forma_pagamento !== "string" || !FORMAS_PAGAMENTO.includes(p.forma_pagamento as FormaPagamento)) {
    motivos.push(bloqueante("pagamento_invalido", "Forma de pagamento inválida."));
  }
  if (p.cliente_id != null && !uuidValido(p.cliente_id)) {
    motivos.push(bloqueante("cliente_invalido", "Cliente da venda inválido."));
  }
  if (p.caixa_id != null && !uuidOk(p.caixa_id)) motivos.push(bloqueante("caixa_invalido", "Caixa da venda inválido."));
  const temFiado =
    p.forma_pagamento === "fiado" ||
    (Array.isArray(p.pagamentos) && p.pagamentos.some((x) => (x as { forma?: unknown })?.forma === "fiado"));
  if (temFiado && !uuidValido(p.cliente_id)) {
    motivos.push(bloqueante("fiado_sem_cliente", "Venda fiado exige um cliente cadastrado."));
  }

  if (!Array.isArray(p.itens) || p.itens.length === 0) {
    motivos.push(bloqueante("sem_itens", "Venda sem itens."));
    return motivos;
  }
  if (p.itens.length > MAX_ITENS_POR_VENDA) {
    motivos.push(bloqueante("itens_demais", `Venda com mais de ${MAX_ITENS_POR_VENDA} itens.`));
    return motivos;
  }

  p.itens.forEach((bruto, i) => {
    const item = (bruto ?? {}) as Record<string, unknown>;
    if (!uuidValido(item.produto_id)) {
      motivos.push(bloqueante("produto_invalido", "Produto do item inválido.", i));
    }

    const milesimos = paraMilesimos(item.quantidade);
    if (milesimos === null || milesimos <= 0 || (item.quantidade as number) > MAX_QUANTIDADE) {
      motivos.push(
        bloqueante("quantidade_invalida", "Quantidade inválida (deve ser maior que zero, com até 3 casas decimais).", i)
      );
    }

    const centavos = paraCentavos(item.preco_unitario);
    if (centavos === null || centavos < 0 || centavos > MAX_VALOR_CENTAVOS) {
      motivos.push(bloqueante("preco_invalido", "Preço unitário inválido.", i));
    }
  });

  // Descontos e total FINAL: calculados em centavos inteiros pela mesma função do PDV. Qualquer erro (desconto
  // malformado, acima do preço/subtotal, as DUAS modalidades juntas, total zerado) é bloqueante: a venda não é gravada.
  const estruturaItensOk = !motivos.some((m) => m.item !== undefined);
  let totalCentavos = 0;
  if (estruturaItensOk) {
    const calculo = calcularVenda(p.itens as ItemRecebido[], p.desconto_venda as DescontoInformado | null | undefined);
    totalCentavos = calculo.total_centavos;
    for (const e of calculo.erros) {
      motivos.push(bloqueante(e.codigo, e.mensagem, e.item));
    }
    if (p.desconto_modo !== undefined && p.desconto_modo !== null && p.desconto_modo !== calculo.modo) {
      motivos.push(bloqueante("desconto_modo_incoerente", "A modalidade de desconto informada não confere com os descontos da venda."));
    }
  }

  if (p.pagamentos !== undefined && p.pagamentos !== null) {
    // Pagamento dividido: cada forma é validada e a soma tem de bater com o total dos itens.
    const erros = validarPagamentosVenda(p.pagamentos, totalCentavos);
    for (const e of erros) motivos.push(bloqueante("pagamentos_invalidos", e));
    const formas = Array.isArray(p.pagamentos) ? p.pagamentos.length : 0;
    if (formas > 1 && p.forma_pagamento !== "misto") motivos.push(bloqueante("pagamento_incoerente", "Forma de pagamento incoerente com o pagamento dividido."));
    if (formas === 1 && p.forma_pagamento !== ((p.pagamentos as unknown[])[0] as { forma?: unknown })?.forma) {
      motivos.push(bloqueante("pagamento_incoerente", "Forma de pagamento incoerente com o pagamento informado."));
    }
  } else if (p.forma_pagamento === "misto") {
    motivos.push(bloqueante("pagamentos_ausentes", "Pagamento dividido sem o detalhe de cada forma."));
  }

  return motivos;
}

export interface ReferenciaProduto {
  preco_venda: number;
  ativo: boolean;
  deleted: boolean;
}

export interface ReferenciaCaixa {
  status: "aberto" | "fechado";
  terminal_id: string;
  /** Abertura do caixa (relógio do terminal): uma venda não pode ser anterior a ela. */
  aberto_em?: Date;
}

export interface ReferenciaVenda {
  /** undefined = a venda não informou caixa; null = informou um caixa que não existe (ainda) no servidor. */
  caixa?: ReferenciaCaixa | null;
  funcionario: { ativo: boolean; deleted: boolean; cargo: Cargo } | null;
  /** undefined quando a venda não informa cliente. */
  cliente?: { ativo: boolean; deleted: boolean } | null;
  produtos: Map<string, ReferenciaProduto>;
  /** Instante em que o SERVIDOR recebeu a venda (padrão: agora). Base da janela de sincronização de 48 h. */
  agora?: Date;
}

/** Soma em centavos, como o servidor cobraria (assume estrutura já validada). */
export function totalEmCentavos(itens: ItemRecebido[], descontoVenda?: DescontoInformado | null): number {
  return calcularVenda(itens, descontoVenda).total_centavos;
}

/** Confere uma venda de estrutura válida contra os dados confiáveis do banco. */
export function avaliarVendaContraReferencia(venda: VendaRecebida, ref: ReferenciaVenda): MotivoRevisao[] {
  const motivos: MotivoRevisao[] = [];

  if (!ref.funcionario) {
    motivos.push(bloqueante("funcionario_inexistente", "O funcionário informado não existe."));
  } else {
    if (!ref.funcionario.ativo || ref.funcionario.deleted) {
      motivos.push(divergencia("funcionario_inativo", "O funcionário informado está inativo ou foi removido."));
    }
    if (!possuiPermissao(ref.funcionario.cargo, "pdv.vender")) {
      motivos.push(divergencia("funcionario_sem_permissao", "O cargo do funcionário não tem permissão para vender."));
    }
  }

  if (venda.cliente_id != null) {
    if (!ref.cliente) {
      motivos.push(bloqueante("cliente_inexistente", "O cliente informado não existe."));
    } else if (!ref.cliente.ativo || ref.cliente.deleted) {
      motivos.push(divergencia("cliente_inativo", "O cliente informado está inativo ou foi removido."));
    }
  }

  if (!venda.caixa_id) {
    motivos.push(divergencia("sem_caixa", "Venda sem caixa vinculado: não foi feita com caixa aberto."));
  } else if (ref.caixa) {
    if (ref.caixa.status !== "aberto") {
      motivos.push(divergencia("caixa_fechado", "O caixa desta venda já foi fechado no servidor."));
    }
    if (typeof venda.dispositivo === "string" && ref.caixa.terminal_id !== venda.dispositivo) {
      motivos.push(divergencia("caixa_outro_terminal", "A venda diz pertencer a um caixa de outro terminal."));
    }
  }

  // Horário informado pelo aparelho: janela de 48 h, não anterior à abertura do caixa, no máximo 5 min no futuro.
  // Fora disso a venda fica retida (não é gravada, nem com o horário trocado por "agora") até um administrador decidir.
  for (const m of avaliarHorarioDaVenda({ informado: venda.criado_em, agora: ref.agora ?? new Date(), caixaAbertoEm: ref.caixa?.aberto_em ?? null }).motivos) {
    motivos.push(divergencia(m.codigo, m.mensagem));
  }

  venda.itens.forEach((item, i) => {
    const produto = ref.produtos.get(item.produto_id);
    if (!produto) {
      motivos.push(bloqueante("produto_inexistente", "Produto inexistente no servidor.", i));
      return;
    }
    if (!produto.ativo || produto.deleted) {
      motivos.push(divergencia("produto_inativo", "Produto inativo ou removido no servidor.", i));
    }
    const informado = paraCentavos(item.preco_unitario);
    const oficial = paraCentavos(produto.preco_venda);
    if (informado !== oficial) {
      const fmt = (c: number | null) => (c === null ? "?" : (c / 100).toFixed(2).replace(".", ","));
      motivos.push(
        divergencia(
          "preco_divergente",
          `Preço informado R$ ${fmt(informado)} difere do preço cadastrado R$ ${fmt(oficial)}.`,
          i
        )
      );
    }
  });

  if (venda.total !== undefined && paraCentavos(venda.total) !== totalEmCentavos(venda.itens, venda.desconto_venda)) {
    motivos.push(divergencia("total_incoerente", "O total informado não confere com a soma dos itens."));
  }

  return motivos;
}

export function possuiMotivoBloqueante(motivos: MotivoRevisao[]): boolean {
  return motivos.some((m) => m.gravidade === "bloqueante");
}
