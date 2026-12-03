# Pix Automático — análise técnica e bloqueios (2026-12-03)

**Situação: NÃO implementado.** Decisão comercial vigente: cartão de crédito recorrente é a opção principal e o Pix Automático
é a segunda opção. Esta análise explica por que a segunda opção ainda não foi construída e o que falta decidir/comprovar.
Nada aqui foi executado contra a conta de produção do Asaas (nenhum cliente, autorização, cobrança ou pagamento foi criado).

Fonte: documentação oficial do Asaas (docs.asaas.com), páginas "Automatic Pix" (visão geral, implementação, fluxos de webhook,
eventos, retentativas, FAQ), `POST /v3/pix/automatic/authorizations`, `DELETE /v3/pix/automatic/authorizations/{id}` e
"Checkout com assinatura recorrente". Páginas **não lidas** (precisam ser lidas antes de implementar): consulta/listagem de
autorizações e de instruções, motivos de recusa, motivos de cancelamento, "oferta de Pix Automático em assinaturas via API" e
"diferença entre Pix Automático e Assinaturas".

## Como o Pix Automático funciona no Asaas (resumo do que a documentação diz)

1. É um recurso **separado** da assinatura: uma *autorização* (`POST /v3/pix/automatic/authorizations`) exige `customerId`
   (cliente já existente no Asaas), `contractId`, `frequency`, `startDate` e um QR Code imediato (`immediateQrCode`) cujo
   pagamento é a 1ª cobrança **e** a autorização do pagador.
2. A autorização só vira `ACTIVE` depois que o banco do pagador confirma (evento `PIX_AUTOMATIC_RECURRING_AUTHORIZATION_ACTIVATED`).
   `PAYMENT_RECEIVED` da 1ª cobrança **não** garante autorização ativa.
3. As cobranças seguintes: modo `MANUAL` (o sistema cria `POST /v3/payments` com `billingType: PIX` e
   `pixAutomaticAuthorizationId`, **2 a 10 dias úteis antes do vencimento**) ou modo `SUBSCRIPTION` (o Asaas gera por uma assinatura).
4. Falha de débito: o banco pode repetir no mesmo dia; retentativas extras só com `retryPolicy: ALLOW_THREE_IN_SEVEN_DAYS`
   definida **na criação** da autorização (não dá para ativar depois). Esgotadas, a cobrança fica `OVERDUE` e a autorização segue `ACTIVE`.
5. Cancelamento: pelo comerciante `DELETE /v3/pix/automatic/authorizations/{id}`; pelo pagador no app do banco
   (motivo `REQUESTED_BY_PAYER_USER`). Autorização cancelada/recusada não é reutilizável.
6. Eventos próprios (nomes exatos): `PIX_AUTOMATIC_RECURRING_AUTHORIZATION_{CREATED,ACTIVATED,CANCELLED,EXPIRED,REFUSED}`,
   `PIX_AUTOMATIC_RECURRING_PAYMENT_INSTRUCTION_{CREATED,SCHEDULED,REFUSED,CANCELLED}` e
   `PIX_AUTOMATIC_RECURRING_ELIGIBILITY_UPDATED`.

## Bloqueios técnicos (por que não foi construído com segurança)

| # | Bloqueio | Consequência |
|---|---|---|
| 1 | A página de Checkout recorrente documenta **somente** `CREDIT_CARD`; nada indica Pix Automático no `POST /v3/checkouts`. | O desenho atual (Checkout hospedado + contrato ligado ao aceite) não se estende por configuração. Seria um **segundo fluxo** (autorização + QR Code exibido por nós). |
| 2 | A autorização exige `customerId`: o cliente do Asaas precisa existir **antes**. Hoje o Checkout cria o cliente só no pagamento. | Para testar de ponta a ponta seria preciso criar cliente real. Proibido nesta fase; Sandbox não confirmado. |
| 3 | Elegibilidade da conta: PJ aprovada, CNPJ ativo há **pelo menos 6 meses**, sem restrição de Pix (FAQ). Não há endpoint de leitura da elegibilidade (só o evento `…ELIGIBILITY_UPDATED`). | Não é possível provar, hoje, que a conta de produção pode usar o recurso. O titular precisa conferir no painel do Asaas. |
| 4 | Disponibilidade no Sandbox **não documentada**. | Sem Sandbox confirmado, não há como testar sem dinheiro real. |
| 5 | O webhook atual (22 eventos) não inclui os eventos `PIX_AUTOMATIC_*`; o código só conhece `CHECKOUT_/SUBSCRIPTION_/PAYMENT_`. | Seria preciso: novos eventos no código **e** atualização do webhook no Asaas (hoje preservado de propósito). |
| 6 | Criar a instrução de cobrança 2–10 dias úteis antes do vencimento exige rotina própria (Cron) e calendário de dias úteis. | Depende do Cron de produção, ainda não criado de propósito. |
| 7 | O modelo atual (`Contrato`, `Cobranca`, `LicencaCheckout`, conciliação, limite de 12 cobranças do plano ANUAL) assume assinatura do Asaas. | Exige migração (autorização, instruções) e novas regras de conciliação, reembolso e multa. Migração em produção exige backup e revisão próprios. |
| 8 | Regras comerciais: o ANUAL cobra 12 vezes e encerra; o MENSAL é contínuo. Em Pix Automático o encerramento é por `finishDate` da autorização. | Precisa de decisão e teste do comportamento no 12º ciclo. |

## O que seria o trabalho (estimativa de escopo, não feito)

1. Ler as páginas pendentes e confirmar (por escrito, com o suporte do Asaas, se necessário) Sandbox e elegibilidade da conta.
2. Escolher o modo (`SUBSCRIPTION` reduz a rotina própria; `MANUAL` dá controle, mas exige Cron e dias úteis).
3. Migração aditiva (autorização, instruções) + cliente `AsaasApi` (criar/consultar/cancelar autorização).
4. Tela: escolha *Cartão* ou *Pix Automático* **depois** do aceite do contrato (o aceite precisa registrar a forma de pagamento),
   QR Code, estados "aguardando autorização no seu banco", "autorizado", "recusado", "cancelado pelo banco".
5. Webhook: acrescentar os eventos `PIX_AUTOMATIC_*` ao código e à configuração do Asaas, com testes de idempotência.
6. Conciliação, cancelamento, restituição e tolerância de 7 dias para Pix Automático.
7. Testes automatizados com simulador e, se existir, Sandbox; só depois discutir produção.

## Decisões que dependem do proprietário

- Confirmar que a conta Asaas de produção é elegível (item 3) e se o Asaas disponibiliza Sandbox para o recurso (item 4).
- Confirmar se, na abertura comercial, o cartão sozinho é aceitável (é o que o sistema oferece hoje: o Checkout hospedado mostra só cartão).
- Autorizar o escopo acima (migração, novos eventos no webhook, Cron).
