import { MESES_CONTRATO_ANUAL, somarMeses } from "./cronograma";

/** Minutos até o Checkout expirar (a documentação do Asaas aceita de 10 a 1440). */
export const MINUTOS_EXPIRACAO_CHECKOUT = 60;

/** Dados do Checkout para um plano, a partir de valores já decididos no servidor. Função pura. */
export interface EnderecoDoCheckout {
  telefone: string;
  cep: string;
  logradouro: string;
  numero: string;
  complemento?: string | null;
  bairro: string;
}

export function dadosDoCheckout(p: {
  intencaoId: string;
  planoCodigo: "ANUAL" | "MENSAL";
  valorCentavos: number;
  ancora: string;
  minutos: number;
  base: string;
  nome: string;
  documento: string;
  email?: string | null;
  endereco?: EnderecoDoCheckout | null;
  /** Cliente JÁ cadastrado no Asaas a reaproveitar (vai como `customer`, sem `customerData`). Sem isso, o Checkout cria o cliente. */
  clienteAsaasId?: string | null;
  /** Regularização: nº de mensalidades que faltam (Plano A: o `endDate` fecha na última delas, nunca além das 12 do contrato). */
  restantes?: number | null;
}) {
  const anual = p.planoCodigo === "ANUAL";
  const cliente: { customerId?: string; customerData?: { name: string; cpfCnpj: string; email: string | null; phone?: string; address?: string; addressNumber?: string; complement?: string | null; postalCode?: string; province?: string } } = p.clienteAsaasId
    ? { customerId: p.clienteAsaasId }
    : {
        customerData: {
          name: p.nome,
          cpfCnpj: p.documento,
          email: p.email ?? null,
          ...(p.endereco
            ? { phone: p.endereco.telefone, address: p.endereco.logradouro, addressNumber: p.endereco.numero, complement: p.endereco.complemento ?? null, postalCode: p.endereco.cep, province: p.endereco.bairro }
            : {}),
        },
      };
  const mesesAteOFim = p.restantes && p.restantes > 0 ? Math.min(p.restantes, MESES_CONTRATO_ANUAL) : MESES_CONTRATO_ANUAL;
  return {
    // name tem no máximo 30 caracteres e description 150 (limites do schema do Asaas).
    nomeItem: anual ? "Plano anual fechado" : "Plano anual recorrente",
    descricaoItem: anual
      ? "Conveniência União: 12 mensalidades; o contrato termina na 12ª."
      : "Conveniência União: mínimo de 12 meses; depois a cobrança mensal continua até o cancelamento.",
    valor: p.valorCentavos / 100,
    externalReference: p.intencaoId,
    minutosParaExpirar: p.minutos,
    successUrl: `${p.base}/assinatura?checkout=sucesso`,
    cancelUrl: `${p.base}/assinatura?checkout=cancelado`,
    expiredUrl: `${p.base}/assinatura?checkout=expirado`,
    // Formato do `customerData` do Checkout comprovado no Sandbox (o Asaas devolve phoneNumber/cityName derivados do CEP).
    ...cliente,
    // Âncora = dia da contratação = 1º vencimento. Plano A: endDate = vencimento da 12ª mensalidade (o Checkout não tem
    // maxPayments; "endDate" é o limite de VENCIMENTO). Plano B: sem fim.
    subscription: { cycle: "MONTHLY" as const, nextDueDate: p.ancora, ...(anual ? { endDate: somarMeses(p.ancora, mesesAteOFim - 1) } : {}) },
  };
}
