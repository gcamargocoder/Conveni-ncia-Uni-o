# Adesão obrigatória — prazo de 5 dias, cortesia e suspensão por falta de contratação

**Estado: implementado e testado localmente; DESLIGADO por padrão.** Nada disto está em produção. Enquanto `ADESAO_OBRIGATORIA_ATIVA`
estiver ausente, nenhum prazo é contado, nenhum modal aparece e nada é suspenso.

## Como liga (somente com autorização expressa do proprietário)
| Variável | Efeito |
|---|---|
| `ADESAO_OBRIGATORIA_ATIVA=true` | liga a política. Qualquer outro valor (ou ausente) = desligada |
| `CONTRATACAO_REAL_ATIVA=true` | **exigida junto** em produção: não se cobra prazo de quem ainda não pode pagar. No Sandbox basta a primeira |
| `LICENCIAMENTO_ATIVO` | independente: continua controlando só a inadimplência de quem já contratou |

Ordem segura para ligar: (1) revisar/aprovar as pendências comerciais abaixo; (2) backup; (3) `CONTRATACAO_REAL_ATIVA=true`;
(4) `ADESAO_OBRIGATORIA_ATIVA=true` + redeploy manual. O prazo de cada cliente nasce na **primeira apresentação da exigência** depois disso.

## Regras implementadas
- **Prazo**: 5 dias corridos (120 h exatas) gravados em `licenca_adesoes` (`exigida_em`, `prazo_original_ate`), uma linha por organização
  (índice único + `ON CONFLICT DO NOTHING`: acessos simultâneos criam um só prazo). Trigger: início/fim imutáveis, sem DELETE, `CHECK` de 5 dias.
  Logout, outro navegador ou outro usuário nunca reiniciam. Cliente antigo não recebe cobrança retroativa (a contagem começa na apresentação).
- **Durante o prazo**: uso normal; modal "Contratação obrigatória" a cada novo acesso (fechar só esconde nesta carga), faixa fixa no topo,
  planos/contrato/pré-cadastro/contratação disponíveis em Assinatura.
- **Vencido sem contratação confirmada**: `SUSPENSA_FALTA_CONTRATACAO` pelo mesmo guarda (`estadoDaLicenca`) que protege páginas (`exigirSessao`),
  Server Actions (`verificarAcesso`) e a sincronização offline. Preservados: login, Assinatura, pré-cadastro, suporte, sair e todos os dados
  (as vendas offline pendentes ficam no aparelho e são retomadas depois de contratar). Mensagem própria, distinta da inadimplência.
- **Contratação confirmada** = existe cobrança `CONFIRMADA` da organização (só webhook/conciliação confirmam; abrir ou voltar do Checkout não libera).
  Checkout `PAGO` sem contrato ainda = "pagamento em confirmação": não suspende. Depois de contratado vale a política normal (tolerância de 7 dias).
- **Cortesia de adesão inicial** (`licenca_adesao_cortesias`, imutável; distinta de `licenca_cortesias`, de parcela vencida): só superadministrador SYSGC,
  1–365 dias, justificativa ≥ 10, novo limite = max(limite atual, agora) + dias, prazo original preservado, histórico `ADESAO_CORTESIA_CONCEDIDA`.
  Não paga, não cria assinatura, não altera valores. Durante a cortesia não há modal nem suspensão; ao terminar a exigência volta (se o prazo
  original já passou, suspende; se a exigência nem começara, os 5 dias começam na primeira apresentação depois da cortesia).
- **Pré-cadastro** (colunas já existentes de `organizacoes`, nunca outra organização): salvar aos poucos, validação no servidor, CPF/CNPJ duplicado recusado,
  não é aceite nem contratação. O aceite e o Checkout continuam exigindo todos os dados.
- **Painel SYSGC**: card "Adesão dos clientes" com as 11 etapas, prazos original/efetivo, plano, pagamento, cortesias e histórico.

## Decisões aprovadas e pendências (e-mail e itens externos)
1. **Decidido**: prazo de 120 horas corridas (5×24 h) desde a primeira apresentação; o modal informa data/hora exata e que são 120 horas.
2. Cortesia de adesão em cliente cuja exigência ainda não começou **adia o início** (os 5 dias só correm depois dela).
3. **Decidido/testado**: depois de contratado, cancelamento ou estorno posterior NÃO reabre a adesão nem a suspende; vale o licenciamento existente (teste de integração).
4. Aviso por e-mail ao cliente sobre o prazo não existe (só modal/faixa); depende da configuração de e-mail (Resend) ainda pendente.
5. Tolerância de inadimplência, revisão jurídica e ativação comercial continuam como antes.

## Testes
`lib/licenca/__tests__/adesao.test.ts`, `components/assinatura/__tests__/adesao-ui.test.tsx`, `services/licenca/__tests__/adesao.integracao.test.ts`
(banco PostgreSQL de teste, Asaas simulado; nenhuma chamada real).
