import { SYSGC } from "@/lib/sysgc";
import { reaisContrato } from "../formatar";
import type { ClausulaContrato, ContextoContrato, ModeloContrato } from "../tipos";

/**
 * CONTRATO — VERSÃO 1.0.0 (redigida em 2026-11-29).
 *
 * ESTA VERSÃO É IMUTÁVEL. Contratos já aceitos guardam uma cópia do texto, mas a versão publicada aqui também não pode
 * mudar retroativamente (um teste fixa o hash do texto de referência). Qualquer ajuste de redação ou de regra comercial
 * exige uma NOVA versão em outro arquivo (v2.ts...) e a atualização de VERSAO_VIGENTE em ../index.ts.
 *
 * Versão OPERACIONAL em elaboração: ainda sujeita à revisão por advogado especializado em Direito do Consumidor e em
 * proteção de dados antes da publicação comercial. Não é um documento juridicamente certificado.
 *
 * Nada aqui inventa valores, horários de atendimento, SLA, prazos operacionais, canais ou dados cadastrais que o projeto
 * ainda não define: o que falta está escrito como "a definir/confirmar" e listado em PENDENCIAS_REVISAO_JURIDICA.
 */

const COMPROMISSO_MESES = 12;

const cont = (c: ContextoContrato) => (c.plano.codigo === "ANUAL" ? "A" : "B");

function planoTexto(c: ContextoContrato): string[] {
  const v = reaisContrato(c.plano.valorMensalCentavos);
  if (c.plano.codigo === "ANUAL") {
    return [
      `Plano contratado: PLANO A — ANUAL FECHADO, com compromisso inicial de ${COMPROMISSO_MESES} (doze) meses, em ${COMPROMISSO_MESES} (doze) mensalidades de ${v}.`,
      "O contrato se encerra ao completar as 12 (doze) mensalidades, sem renovação automática. Nova contratação depende de manifestação expressa do CONTRATANTE. A SYSGC avisará sobre o encerramento com 30 (trinta) dias de antecedência e também durante o último mês.",
      "O preço mensal é fixo durante os 12 (doze) meses contratados. Alterações de preços praticados para novos clientes não alteram contratos vigentes. Após o encerramento, uma nova contratação segue os preços e as condições comerciais então vigentes.",
    ];
  }
  return [
    `Plano contratado: PLANO B — ANUAL COM RECORRÊNCIA CONTÍNUA, com compromisso inicial mínimo de ${COMPROMISSO_MESES} (doze) meses, em mensalidades de ${v}.`,
    "Depois do período inicial, o contrato continua automaticamente, mês a mês, por prazo indeterminado, até que seja cancelado.",
    "Depois dos primeiros 12 (doze) meses, o CONTRATANTE pode cancelar sem multa, observadas as regras de encerramento e o período já pago. O cancelamento interrompe apenas as cobranças futuras; o acesso segue até o fim do período já pago.",
  ];
}

export const CONTRATO_V1: ModeloContrato = {
  versao: "1.0.0",
  dataVersao: "2026-11-29",
  titulo: "CONTRATO DE LICENCIAMENTO DE USO DE SISTEMA DE GESTÃO PARA CONVENIÊNCIA",
  avisoJuridico:
    "VERSÃO OPERACIONAL EM ELABORAÇÃO. Este documento ainda está sujeito à revisão por advogado especializado em Direito do Consumidor e em proteção de dados antes da publicação comercial, e não deve ser entendido como juridicamente certificado.",
  clausulas: (c): ClausulaContrato[] => [
    {
      numero: 1,
      titulo: "Objeto e identificação",
      itens: [
        "Este contrato regula o licenciamento de uso, pelo CONTRATANTE, do sistema de gestão para conveniência (o \"Sistema\"), que inclui ponto de venda (PDV), controle de estoque, caixa e os demais recursos operacionais disponibilizados no plano contratado.",
        `A responsável pelo Sistema é a ${SYSGC.name} (${SYSGC.tagline}). Contatos oficiais: site ${SYSGC.site.label}; e-mail ${SYSGC.email.label}; telefone e WhatsApp ${SYSGC.phone.label}. Razão social, CNPJ e endereço da ${SYSGC.name}: a confirmar antes da publicação comercial deste contrato.`,
        "A licença concedida é de uso e não transfere ao CONTRATANTE a propriedade do Sistema, conforme a Cláusula 11.",
      ],
    },
    {
      numero: 2,
      titulo: "Contratação, aceite eletrônico e vigência",
      itens: [
        "A contratação ocorre por aceite eletrônico expresso: o CONTRATANTE lê o contrato integral e marca a caixa de confirmação de leitura e aceite. A simples abertura do contrato, o clique em continuar, o redirecionamento do navegador ou o retorno de uma página de pagamento não constituem aceite.",
        "Ao aceitar, o sistema registra no servidor a data e a hora do aceite, a identificação do CONTRATANTE e do usuário que aceitou, a versão do contrato, o plano, o valor, o texto integral aceito e uma impressão digital (hash SHA-256) desse texto.",
        "O CONTRATANTE terá acesso à cópia integral do contrato aceito na área \"Assinatura\" do Sistema, durante toda a vigência e também durante eventual suspensão.",
        "A vigência começa na data da contratação indicada no início deste documento. A primeira mensalidade vence na própria data da contratação.",
        "As mensalidades seguintes são cobradas mensalmente, sempre no mesmo dia de vencimento. Em meses que não tenham esse dia, o vencimento ocorre no último dia do mês, e volta ao dia original no mês seguinte.",
        "As datas de referência deste contrato consideram o dia civil no horário de Brasília (America/Sao_Paulo).",
      ],
    },
    {
      numero: 3,
      titulo: "Planos, preços e cancelamento",
      itens: [
        ...planoTexto(c),
        "Rescisão antecipada por iniciativa do CONTRATANTE, antes de completar o compromisso inicial: multa contratual de 20% (vinte por cento) sobre o saldo das mensalidades restantes do período mínimo inicial.",
        "O saldo é a soma das mensalidades do período mínimo inicial cujo vencimento ocorra depois da data efetiva da rescisão. A multa é de 20% desse saldo, arredondada ao centavo. A SYSGC apresenta o demonstrativo do cálculo, parcela por parcela, de forma que possa ser conferido.",
        "A SYSGC calcula e informa o valor da multa ao CONTRATANTE. O Sistema não cria cobrança automática dessa multa.",
        "O disposto nesta cláusula não afasta o direito de arrependimento previsto na Cláusula 4.",
      ],
    },
    {
      numero: 4,
      titulo: "Direito de arrependimento",
      itens: [
        "Quando a contratação ocorrer fora do estabelecimento comercial, inclusive pela internet, o CONTRATANTE que for consumidor poderá exercer o direito de arrependimento no prazo e nas condições previstos na legislação aplicável, em especial o art. 49 do Código de Defesa do Consumidor (prazo de 7 dias a contar da contratação).",
        "O exercício regular do direito de arrependimento não está sujeito à multa de rescisão antecipada, e os valores pagos serão devolvidos na forma da lei. Nada neste contrato restringe esse direito de modo incompatível com a legislação.",
      ],
    },
    {
      numero: 5,
      titulo: "Reajuste do Plano B",
      itens:
        cont(c) === "B"
          ? [
              "Depois dos primeiros 12 (doze) meses, a mensalidade do Plano B poderá ser reajustada uma vez por ano pelo IPCA/IBGE do período, quando positivo, ou pelo índice oficial que venha a substituí-lo. Índice negativo ou nulo não gera reajuste.",
              "O reajuste depende de aviso prévio ao CONTRATANTE com antecedência mínima de 30 (trinta) dias da data em que o novo valor passará a valer.",
              "Depois do período mínimo inicial, o CONTRATANTE poderá cancelar sem multa antes da aplicação do novo preço.",
            ]
          : [
              "Esta cláusula não se aplica ao Plano A durante os seus 12 (doze) meses de preço fechado. O preço mensal do Plano A permanece o mesmo até o encerramento do contrato.",
              "O reajuste anual pelo IPCA/IBGE existe apenas no Plano B, depois de seus primeiros 12 meses.",
            ],
    },
    {
      numero: 6,
      titulo: "Atraso, cartão e suspensão",
      itens: [
        "Em caso de atraso, o CONTRATANTE tem tolerância de 7 (sete) dias corridos, contados a partir do dia seguinte ao vencimento. Durante esse prazo o Sistema permanece acessível.",
        "Durante a tolerância, a SYSGC enviará avisos de cobrança e de regularização.",
        "Cartão perdido, cancelado, recusado ou expirado não extingue o contrato: é uma falha de pagamento, e a mensalidade segue pendente até a regularização.",
        "Sem pagamento até o fim do sétimo dia de tolerância, a suspensão poderá ocorrer a partir do oitavo dia.",
        "Eventual prorrogação concedida pela administração da SYSGC não representa quitação da dívida.",
      ],
    },
    {
      numero: 7,
      titulo: "Acesso durante a suspensão",
      itens: [
        "Mesmo com o acesso operacional suspenso, o CONTRATANTE poderá acessar a área de assinatura, consultar os valores pendentes, atualizar as informações de pagamento conforme as funcionalidades disponíveis, consultar orientações e suporte, e sair da conta.",
        "Os dados do CONTRATANTE são preservados durante a suspensão.",
        "O uso operacional não será liberado antes da confirmação efetiva do pagamento pelo meio de cobrança ou por conciliação confiável. O redirecionamento do navegador, por si só, não confirma pagamento.",
      ],
    },
    {
      numero: 8,
      titulo: "Responsabilidades e limitações",
      itens: [
        "O CONTRATANTE é responsável: pelas operações realizadas no Sistema; pelos produtos, preços e cadastros que informar; pelos métodos de pagamento que aceitar de seus clientes; pela proteção de suas credenciais e acessos; e por equipamentos, energia, internet e dispositivos usados para acessar o Sistema.",
        "A SYSGC é responsável: pela disponibilidade do Sistema conforme o serviço contratado; por manter segurança razoável; pelo registro dos aceites; pelo controle da situação de pagamento; e pelo suporte e correção de falhas.",
        "Nenhuma cláusula exclui de forma absoluta a responsabilidade da SYSGC. As limitações de responsabilidade aplicam-se apenas na medida permitida pela legislação, em especial pelo Código de Defesa do Consumidor, quando aplicável.",
      ],
    },
    {
      numero: 9,
      titulo: "Suporte, correções e manutenção",
      itens: [
        `A SYSGC disponibiliza suporte para problemas e falhas identificados no Sistema, pelos canais informados na área "Suporte e contato" do próprio Sistema. Horário de atendimento e prazos de resposta: a definir e a informar pela ${SYSGC.name}.`,
        "As correções de defeitos e as atualizações corretivas estão incluídas no serviço contratado. Melhorias e correções incluídas no plano não geram cobrança adicional.",
        "Atualizações e manutenções programadas serão realizadas, preferencialmente, à noite ou fora do horário comercial. Se uma manutenção precisar ocorrer durante o horário comercial, a SYSGC comunicará previamente a data, o horário e o impacto estimado.",
        "Correções emergenciais poderão ser executadas imediatamente quando necessárias à segurança ou à estabilidade do Sistema, com comunicação ao CONTRATANTE assim que possível.",
        "Funcionalidades extras ou serviços especiais poderão ser objeto de contratação separada.",
      ],
    },
    {
      numero: 10,
      titulo: "Proteção de dados pessoais (LGPD)",
      itens: [
        "O CONTRATANTE é o controlador dos dados pessoais de consumidores, empregados e fornecedores inseridos em sua operação, e responde pela legitimidade desses dados e de seu uso.",
        `A ${SYSGC.name} atua como operadora quando trata esses dados em nome do CONTRATANTE, seguindo as instruções dele e a finalidade do serviço. Isso não exclui as responsabilidades próprias da ${SYSGC.name} como controladora nos tratamentos que realizar para finalidades próprias, como cobrança, cadastro e segurança.`,
        "A SYSGC adotará medidas técnicas e organizacionais de segurança adequadas, sem prometer segurança absoluta.",
        "Incidentes de segurança relevantes serão comunicados conforme a legislação e as obrigações aplicáveis.",
      ],
    },
    {
      numero: 11,
      titulo: "Propriedade intelectual",
      itens: [
        `O software, o código-fonte, a arquitetura, a estrutura, a identidade visual, o layout, as funcionalidades e as atualizações do Sistema pertencem à ${SYSGC.name} ou aos respectivos titulares.`,
        "O CONTRATANTE recebe uma licença de uso não exclusiva e intransferível, limitada à vigência e às condições contratadas.",
        "É proibido copiar, revender, sublicenciar, fazer engenharia reversa ou tentar contornar os mecanismos de segurança do Sistema, ressalvadas as exceções previstas em lei.",
        "Em caso de violação grave, a SYSGC poderá adotar medidas proporcionais, na forma da lei e deste contrato.",
      ],
    },
    {
      numero: 12,
      titulo: "Dados do cliente, backups e exportação",
      itens: [
        "Os dados operacionais do CONTRATANTE (como vendas, estoque, clientes e caixa) são distintos da propriedade intelectual da SYSGC, que permanece com ela.",
        "O CONTRATANTE poderá exportar os seus dados em formatos estruturados, como CSV, XLSX ou JSON, conforme a disponibilidade técnica. Prazo operacional de disponibilização da exportação: a definir.",
        "A exportação não inclui código-fonte, arquitetura proprietária, dados de outros clientes nem conteúdo protegido de terceiros.",
        "Os direitos legais de acesso e de exportação dos dados não ficam condicionados à quitação de dívidas.",
        "A retenção e a eliminação dos dados seguem as obrigações legais e regulatórias aplicáveis.",
        "A SYSGC não promete backup ou recuperação de dados que a infraestrutura utilizada não garanta.",
      ],
    },
    {
      numero: 13,
      titulo: "Comunicação",
      itens: [
        "As comunicações sobre cobrança, manutenção, alterações relevantes, avisos contratuais e encerramento serão feitas pelos canais registrados no Sistema ou informados pelas partes, inclusive por aviso dentro do próprio Sistema.",
        "É dever do CONTRATANTE manter atualizados os seus dados de contato.",
      ],
    },
    {
      numero: 14,
      titulo: "Rescisão pela SYSGC",
      itens: [
        "A SYSGC poderá rescindir o contrato nas seguintes hipóteses: (a) inadimplência após o prazo de tolerância e a suspensão; (b) uso abusivo ou ilegal do Sistema; (c) violação grave de propriedade intelectual ou de segurança; (d) descontinuação definitiva do Sistema, nos termos abaixo.",
        "Se a SYSGC decidir encerrar definitivamente ou descontinuar o Sistema, o CONTRATANTE será comunicado com antecedência mínima de 60 (sessenta) dias, sempre que possível, com informação da data prevista de encerramento.",
        "Nessa hipótese de descontinuação: (i) o CONTRATANTE fica dispensado das parcelas futuras; (ii) não haverá multa por rescisão antecipada; (iii) não haverá indenização nem pagamento dos meses restantes do compromisso mínimo; (iv) a SYSGC devolverá integralmente os valores efetivamente pagos que correspondam a períodos posteriores à data efetiva de encerramento e que não possam ser usufruídos; (v) não haverá devolução de valores referentes a períodos já utilizados; (vi) não haverá obrigação de pagar ou compensar parcelas futuras que ainda não tenham sido pagas.",
        "A restituição ocorrerá pelo mesmo meio de pagamento, quando tecnicamente possível, ou por outro meio acordado entre as partes. Prazo operacional de restituição: a definir.",
        "Exemplo: o CONTRATANTE utiliza o Sistema por seis meses e a SYSGC o encerra antes do sétimo mês. O CONTRATANTE não paga as parcelas futuras restantes, não recebe indenização por elas e, se já tiver pago por um período que não poderá usar, recebe a devolução integral desse valor.",
        "O direito de exportação dos dados do CONTRATANTE, previsto na Cláusula 12, é preservado nessa hipótese.",
      ],
    },
    {
      numero: 15,
      titulo: "Disposições gerais e foro",
      itens: [
        "Este contrato, com o plano e o valor indicados no início do documento, constitui o acordo integral entre as partes sobre o seu objeto. Alterações dependem de nova versão do contrato, que só vale para contratações e renovações feitas depois dela e não modifica retroativamente contratos já aceitos.",
        "Se alguma disposição for considerada inválida, as demais continuam em vigor.",
        "Esta versão não regula a cessão do contrato, a sucessão ou venda da empresa nem a alteração de CNPJ do CONTRATANTE ou da SYSGC. Essa matéria está pendente de revisão jurídica e será tratada em versão futura.",
        "Fica eleito o foro da Comarca de Tabapuã, Estado de São Paulo, para dirimir controvérsias deste contrato, ressalvadas as regras legais de competência e o direito do consumidor de propor ação no foro de seu domicílio.",
      ],
    },
  ],
};

/** Pontos que NÃO foram decididos e não podem virar cláusula definitiva sem revisão jurídica/comercial. */
export const PENDENCIAS_REVISAO_JURIDICA: readonly string[] = [
  "Cessão contratual, venda da empresa e mudança de CNPJ (CONTRATANTE ou SYSGC): sem cláusula definitiva nesta versão.",
  "Dados cadastrais da SYSGC (razão social, CNPJ e endereço) ainda não confirmados no projeto.",
  "Horário de atendimento, SLA e canal específico de suporte: não definidos.",
  "Prazo operacional de restituição e prazo operacional de disponibilização da exportação de dados: não definidos.",
  "Valores dos planos: definidos pelo administrador da plataforma; o contrato apenas reproduz o valor vigente no momento do aceite.",
  "Revisão do texto integral por advogado especializado em Direito do Consumidor e proteção de dados antes da publicação comercial.",
  "Rescisão antecipada (Cláusula 3): decidido — vale para os dois planos antes dos 12 meses, com demonstrativo da multa de 20%, pedido PENDENTE e cobrança da multa MANUAL fora do sistema. Falta definir como registrar o recebimento manual da multa (hoje o sistema só calcula e informa).",
  "Descontinuação (Cláusula 14): decidido — restituição INTEGRAL da mensalidade paga por período que não poderá ser disponibilizado, sem proporcional por dia; o período em curso no encerramento conta como utilizado (sinalizado no demonstrativo). Falta definir o prazo operacional e o procedimento da restituição.",
];
