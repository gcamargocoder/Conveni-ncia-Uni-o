# Asaas Sandbox — preparação e roteiro de validação

> **Estado: preparada, NÃO homologada.** Nenhuma chamada autenticada ao Asaas foi feita (não há credenciais Sandbox neste ambiente).
> Tudo que está marcado **[VALIDAR]** é dúvida que a documentação oficial não resolve e que só o Sandbox responde.
> Fonte: docs.asaas.com, lida em 2026-11-28 (URLs na seção 2). Nada aqui é suposição apresentada como fato.

## 1. Variáveis (configurar em `.env.local`, nunca no Git; o `.env.example` já as lista, comentadas)

| Variável | Obrigatória para o Sandbox | Observações |
|---|---|---|
| `ASAAS_AMBIENTE` | não (padrão `sandbox`) | `production` só com valor explícito. **Não usar nesta etapa.** |
| `ASAAS_API_KEY` | sim | Chave **de Sandbox** (começa com `$aact_hmlg_`). A chave de produção (`$aact_prod_`) com ambiente sandbox — e o inverso — é **recusada pelo código** (integração desliga; a chave nunca vai a log). Sob testes (Vitest / `NODE_ENV=test`) `production` também é recusado. |
| `ASAAS_WEBHOOK_TOKEN` | sim, para receber webhooks | 32 a 255 caracteres, sem espaços, **diferente da chave da API** (regras do Asaas; o código recusa token inválido ⇒ webhook responde 503). Gere um valor aleatório (ex.: `openssl rand -base64 36`). O mesmo valor vai no `authToken` do webhook cadastrado no Asaas. |
| `PLATAFORMA_ADMIN_EMAILS` | sim, para usar `/assinatura/plataforma` | e-mail(s) do dono do SaaS (papel `admin`). |
| `LICENCIAMENTO_ATIVO` | **não ligar** | Sem ele o módulo mostra as telas e **nunca bloqueia**. Os testes no Sandbox não precisam do bloqueio ligado para validar cobrança/webhook; para validar a suspensão, use um banco local descartável. |

Conta Sandbox: criar em `sandbox.asaas.com` (independente da conta de produção) e gerar a chave de API **dentro do Sandbox**.
O passo a passo da chave está em `docs.asaas.com/docs/chaves-de-api` (página não lida nesta auditoria).

Verificado localmente (sem revelar valores): nenhuma das 5 variáveis está definida no processo, não há `.env.local` neste worktree, e
`.gitignore` ignora `.env*.local`; só `.env.example` (sem segredos) é versionado.

## 2. Auditoria: o que a documentação confirma × o que o código faz

| Tema | Documentação (fonte) | Código | Situação |
|---|---|---|---|
| Base URL e autenticação | Sandbox `https://api-sandbox.asaas.com/v3`; produção `https://api.asaas.com/v3`; cabeçalho `access_token`; `User-Agent` obrigatório (`/docs/sandbox`, `/docs/autenticação-1`) | `lib/licenca/config.ts`, `asaas.client.ts` (envia `access_token`, `Content-Type`, `User-Agent`) | ✔ conforme |
| Criar cliente | `POST /v3/customers`: obrigatórios `name`, `cpfCnpj`; **permite duplicados** (`/reference/criar-novo-cliente`) | `criarCliente` envia name, cpfCnpj, email, externalReference | ✔ conforme. **Atenção:** em timeout, repetir pode duplicar cliente — a contratação já é retomável por `retomarIntegracao` (verificar no Sandbox que não duplica) **[VALIDAR]** |
| Criar assinatura | `POST /v3/subscriptions`: obrigatórios `customer`, `billingType` (UNDEFINED/BOLETO/CREDIT_CARD/PIX), `value`, `nextDueDate`, `cycle`; opcionais `maxPayments`, `endDate` (`/reference/criar-nova-assinatura`) | envia `UNDEFINED`, `MONTHLY`, `nextDueDate` = dia da contratação, Plano A com `maxPayments:12` **e** `endDate` | ✔ campos existem. Veja os pontos abertos abaixo |
| Primeira cobrança | primeira cobrança em `nextDueDate`; se for o dia atual, "poderá ser processada imediatamente" (`/docs/faq-assinaturas`) | 1ª parcela no dia da contratação | ✔ compatível; **[VALIDAR]** o efeito de `nextDueDate` = hoje |
| Dias 29, 30, 31 | **a documentação não diz** (assinaturas, recorrência, FAQ, guia de cartão, referência) | calendário interno ancorado; divergência do Asaas é **registrada** (`VENCIMENTO_AJUSTADO_PELO_ASAAS`) | **[VALIDAR]** criar assinaturas com `nextDueDate` 29/30/31 e comparar as datas geradas |
| `maxPayments` × `endDate` | `maxPayments` = nº máximo de cobranças; `endDate` = data limite de vencimento; **precedência não documentada** | enviamos os dois, coerentes; o limite de 12 também é imposto no banco e na conciliação | **[VALIDAR]** que o Plano A gera exatamente 12 |
| Cobranças da assinatura | `GET /v3/subscriptions/{id}/payments` devolve só cobranças **já geradas**; resposta com `hasMore`, `totalCount`, `limit`, `offset`; `limit`/`offset` **não constam como parâmetros da página** (`/reference/listar-cobrancas-de-uma-assinatura`) | `listarCobrancasDaAssinatura` pagina com `limit=100&offset=N` até `hasMore=false` (máx. 10 páginas) | **[VALIDAR]** se `limit=100`/`offset` são aceitos (o Asaas costuma ignorar/aceitar; a doc lida não confirma). Se ignorados, o loop para em `hasMore=false` e só perde itens além da 1ª página |
| Cancelar assinatura | `DELETE /v3/subscriptions/{id}`: encerra a recorrência, **remove cobranças pendentes/vencidas**, pagas permanecem; dispara `SUBSCRIPTION_DELETED` (`/reference/remover-assinatura`) | `cancelarAssinatura` | ✔ conforme. Os eventos `PAYMENT_DELETED` resultantes marcam parcelas `CANCELADA` |
| Webhook: autenticação | cabeçalho `asaas-access-token` = `authToken` (32–255, sem espaços, ≠ API key) (`/docs/receba-eventos-do-asaas-no-seu-endpoint-de-webhook`) | `app/api/webhooks/asaas/route.ts`: token comparado em tempo constante **antes** de ler o corpo; sem token configurado ⇒ 503; token errado ⇒ 401 | ✔ conforme (testado) |
| Webhook: entrega | "pelo menos uma vez", mesmo `id` nos reenvios; **só HTTP 200 é sucesso**; 3xx/4xx/5xx/timeout reenviam; **15 falhas consecutivas interrompem a fila**; eventos guardados 14 dias (`/docs/fila-pausada`) | idempotência por `asaas_event_id` UNIQUE; duplicado ⇒ 200; evento desconhecido ⇒ 200 ignorado; fora de ordem por `dateCreated` | ✔ conforme. Cuidado operacional: o endpoint responde 400/401/503 em corpo inválido/token errado/sem configuração — **durante os testes, se o token estiver errado, a fila do Asaas pode interromper após 15 falhas**; reativar pelo painel (Integrações → Webhooks) |
| Eventos de cobrança | lista oficial em `/docs/webhook-para-cobrancas` | tratados: `PAYMENT_CONFIRMED`/`RECEIVED` (só com status de pago), `REFUNDED`, `CHARGEBACK_REQUESTED`, `CREDIT_CARD_CAPTURE_REFUSED`, `REPROVED_BY_RISK_ANALYSIS`, `DELETED`, `RESTORED`, `RECEIVED_IN_CASH_UNDONE`; informativos atualizam a cobrança sem quitar | ✔ |
| Eventos de assinatura | `SUBSCRIPTION_CREATED/UPDATED/INACTIVATED/DELETED…` (`/docs/eventos-para-assinaturas`) | não alteram o licenciamento (ignorados com 200) | ✔ intencional; **[VALIDAR]** se `SUBSCRIPTION_INACTIVATED` deve alertar a plataforma (hoje não) |
| Cartão recusado | evento `PAYMENT_CREDIT_CARD_CAPTURE_REFUSED` ("falha na captura"); **sem campo de motivo**; **nada sobre retentativas automáticas nem inativação da assinatura** | parcela `RECUSADA` (continua devida), contrato e recorrência intactos | **[VALIDAR]** retentativas, status finais e o que o Asaas faz com a assinatura |
| Atualização de cartão | `PUT /v3/subscriptions/{id}/creditCard` (guias) **ou** `POST …/updateCreditCard` (referência) — **páginas divergem**; recebe cartão completo (+ `creditCardHolderInfo`, `remoteIp` do pagador) **ou** `creditCardToken`; não cobra na hora; atualiza cobranças pendentes; **link hospedado: a documentação não diz** | **não implementado** (o cartão passaria pelo nosso servidor) | **DECISÃO + [VALIDAR]** (seção 5) |
| Conciliação | `GET` das cobranças + status (`CONFIRMED`/`RECEIVED`/`RECEIVED_IN_CASH` = pago) | `conciliarAssinatura`, `aplicarPagamento` (valor deve conferir) | ✔; **[VALIDAR]** com cobranças reais do Sandbox |

## 2.1 Checkout hospedado (arquitetura adotada)

Decisão do produto: a contratação usa o **Asaas Checkout hospedado** (cartão de crédito + assinatura recorrente criada pelo Asaas). O cartão é digitado na página do Asaas;
**nada de cartão passa pelo nosso servidor nem é guardado.** Documentação lida em 2026-11-28: `docs/checkout-com-assinatura-recorrente`, `reference/criar-novo-checkout`,
`docs/eventos-para-checkout`, `docs/eventos-para-assinaturas`, `docs/webhook-para-cobrancas`, `reference/cancelar-um-checkout`, `docs/faq-do-asaas-checkout`.

### Fluxo completo

1. **Cliente** (administrador da loja) escolhe o plano, informa nome/CPF-CNPJ/e-mail e aceita as condições → Server Action `contratarPlanoAction`.
2. **Servidor** valida tudo (dados, plano ativo, **preço do banco**, sem assinatura vigente, sem dívida vencida de assinatura anterior), reserva a **intenção** em `licenca_checkouts`
   (status `CRIANDO`; plano, valor e âncora = dia civil `America/Sao_Paulo`; aceite com usuário/IP/data) e só então chama `POST /v3/checkouts`:
   `billingTypes:[CREDIT_CARD]`, `chargeTypes:[RECURRENT]`, `minutesToExpire:60`, `externalReference` = id da intenção, `callback` (sucesso/cancelamento/expiração em `APP_URL/assinatura?checkout=…`),
   um item (nome ≤ 30, descrição ≤ 150, `quantity:1`, `value` = mensalidade), `customerData` (nome, CPF/CNPJ, e-mail) e `subscription:{cycle:MONTHLY, nextDueDate:<âncora>[, endDate]}`.
   **Plano A:** `endDate` = vencimento da 12ª mensalidade. **Plano B:** sem `endDate`.
3. A resposta traz `id` e `link`; o link só é aceito se for **HTTPS num domínio `*.asaas.com`**. A intenção vira `ABERTO` e o navegador é enviado ao Checkout. Cliques repetidos reaproveitam o mesmo link.
4. O cliente paga no Asaas. O Asaas cria a assinatura e gera a 1ª cobrança (vence na âncora) e envia, por webhook: `CHECKOUT_PAID`, `SUBSCRIPTION_CREATED`, `PAYMENT_CREATED` e depois `PAYMENT_CONFIRMED`/`PAYMENT_RECEIVED` (ou `PAYMENT_CREDIT_CARD_CAPTURE_REFUSED`).
5. **Ligação:** a assinatura é ligada à intenção pelo `externalReference` (se vier no evento) ou consultando `GET /v3/subscriptions/{id}` e comparando o campo `checkoutSession` com o id do checkout.
   Valor e ciclo precisam bater com o contratado (senão, nenhum contrato é criado; fica auditado em `ASSINATURA_DIVERGENTE`). Ao ligar, **nascem o contrato (âncora, aceite, valor do servidor), as parcelas** (Plano A: 12;
   Plano B: 1, com projeção a cada pagamento) e `asaas_subscription_id`; a intenção vira `CONCLUIDO`; roda uma conciliação para trazer links e vencimentos reais.
6. **Pagamento:** só evento/conciliação de **cobrança** confirma (status do próprio pagamento + valor). `CHECKOUT_PAID`, a `successUrl`, o cadastro do cartão e a criação do checkout **nunca** liberam acesso.
7. **Abandono:** `CHECKOUT_CANCELED`/`CHECKOUT_EXPIRED` encerram a intenção; sem evento, 30 min depois da expiração a intenção vira `ABANDONADO`. Em nenhum caso há contrato, parcela ou dívida. O cliente também pode cancelar (`POST /v3/checkouts/{id}/cancel`).
8. **Falhas:** `4xx` do Asaas ⇒ `FALHA` (pode tentar de novo); timeout/rede/`5xx` ⇒ `INCERTO` (o checkout pode ter sido criado): **bloqueia nova tentativa até expirar**, e o evento `CHECKOUT_CREATED` (com o `externalReference`) recupera o id se ele chegar. Se o Asaas estiver fora do ar ao ligar uma assinatura, o evento fica em `ERRO` e é **retomado** automaticamente (ao abrir a tela Assinatura com contratação pendente) ou pelo botão Reprocessar da plataforma.

### Eventos necessários no webhook
`CHECKOUT_CREATED`, `CHECKOUT_PAID`, `CHECKOUT_CANCELED`, `CHECKOUT_EXPIRED`, `SUBSCRIPTION_CREATED` (e `SUBSCRIPTION_DELETED`/`INACTIVATED`), `PAYMENT_CREATED`, `PAYMENT_UPDATED`, `PAYMENT_CONFIRMED`, `PAYMENT_RECEIVED`, `PAYMENT_OVERDUE`,
`PAYMENT_CREDIT_CARD_CAPTURE_REFUSED`, `PAYMENT_DELETED`, `PAYMENT_RESTORED`, `PAYMENT_REFUNDED`, `PAYMENT_CHARGEBACK_REQUESTED`, `PAYMENT_RECEIVED_IN_CASH_UNDONE` (demais eventos de cobrança, se habilitados, são aceitos e ignorados com 200).

### Procedimento de validação no Sandbox (depois que existirem as credenciais)
Pré-requisitos da seção 1 + `APP_URL` = URL pública do túnel (para o retorno do Checkout) + webhook cadastrado (seção 5). Banco **local descartável**.

| # | Passo | Resultado esperado |
|---|---|---|
| C1 | Contratar o Plano B pela tela | redireciona a `sandbox.asaas.com`; **sem** contrato/parcela local ainda; tela mostra "contratação em andamento" |
| C2 | Pagar com o cartão de teste de **aprovação** da documentação | eventos `CHECKOUT_PAID` → `SUBSCRIPTION_CREATED` → `PAYMENT_CONFIRMED`; contrato criado; parcela 1 `CONFIRMADA` |
| C3 | Repetir com o Plano A e conferir **quantas cobranças o Asaas gera** (`GET /v3/subscriptions/{id}/payments`; "gerar carnê" antecipa as futuras) | **exatamente 12**, a última vencendo no `endDate` (28 fev/29 fev em bissexto). **Se vier 11, 13 ou outra conta, a regra do `endDate` NÃO está validada** |
| C4 | Contratar nos dias 28, 29, 30 e 31 (ou ajustar o `nextDueDate` de teste) | datas do Asaas × calendário interno; divergência registrada em `VENCIMENTO_AJUSTADO_PELO_ASAAS` |
| C5 | `nextDueDate` = hoje | cobrança gerada/cobrada no mesmo dia; sem erro de validação |
| C6 | Cartão de **recusa** da documentação | `PAYMENT_CREDIT_CARD_CAPTURE_REFUSED` ⇒ parcela `RECUSADA`; contrato intacto; aviso ao cliente/plataforma; 7 dias de tolerância |
| C7 | Fechar a aba do Checkout sem pagar; esperar a expiração (60 min) | `CHECKOUT_EXPIRED` (ou `ABANDONADO` local); nenhum contrato/dívida |
| C8 | Cancelar a contratação pela tela | `POST /checkouts/{id}/cancel` ok; `CHECKOUT_CANCELED` |
| C9 | Reenviar eventos pelo painel de logs do Asaas | 200, sem efeito duplicado |
| C10 | Derrubar o túnel durante um pagamento, depois religar e rodar "Conciliar" | contrato ligado por `checkoutSession` e pagamento recuperado |
| C11 | Validar **`customerData`**: confirmar se cria um cliente novo a cada checkout/duplica CPF | ver limitação 2 |
| C12 | Validar se `imageBase64` é mesmo exigido no item | ver limitação 3 |

### Limitações conhecidas (documentação ambígua ou lacunas — não tratadas como fato)
1. **`maxPayments` não existe no Checkout**; `endDate` é "data limite para vencimento das cobranças" (inclusivo ou não: não documentado). **A contagem de 12 do Plano A não está comprovada** (C3). As proteções internas (trigger no banco, conciliação que cancela o excedente) existem, mas cancelar o excedente significa que o Asaas já cobrou/gerou uma 13ª — por isso o teste C3 é essencial antes de qualquer produção.
2. **Cliente existente:** o texto da documentação fala em `customer` no Checkout, mas o **schema oficial não declara `customer`**. Enviamos só `customerData` (documentado). Pode criar/duplicar clientes no Asaas (a doc não diz se `customerData` cria cadastro nem o que ocorre com CPF repetido). **[VALIDAR]**
3. **`imageBase64`** consta como obrigatório no schema do item, mas o exemplo oficial o omite; não enviamos (não inventamos imagem). Se o Sandbox responder 400 por esse campo, será preciso decidir a imagem.
4. **Não existe endpoint documentado para consultar um Checkout**: o desfecho só chega por webhook. Se os webhooks falharem, a intenção só se resolve por reprocessamento de eventos ou pela expiração local; a tela "Já paguei" não consegue consultar o Checkout.
5. `CHECKOUT_PAID` **não traz o id da assinatura nem da cobrança**; a ligação depende do `externalReference` no evento de assinatura ou do `checkoutSession` consultável via API (campo documentado na assinatura; a página de "recuperar assinatura" não foi lida) **[VALIDAR]**. O payload de `CHECKOUT_PAID/CANCELED/EXPIRED` não está documentado (só o de `CHECKOUT_CREATED`).
6. **Formato de data:** o schema diz `date` (`YYYY-MM-DD`); um exemplo do guia usa timestamp. Enviamos `YYYY-MM-DD` **[VALIDAR]**. O link tem dois formatos na documentação (`show?id=` e `show/{id}`); aceitamos qualquer link HTTPS `*.asaas.com`.
7. A âncora é o **dia em que o checkout é criado**; o checkout vale até 60 min. Pagar depois da meia-noite mantém a âncora do dia da criação (o 1º vencimento fica no dia anterior à confirmação). Efeito prático: 1 dia de atraso aparente, dentro da tolerância de 7 dias.
8. **Troca de cartão:** a referência oficial atual é `POST /v3/subscriptions/{id}/updateCreditCard` (guias antigos citam `PUT …/creditCard`); recebe cartão completo ou `creditCardToken` + `remoteIp` do pagador; **a documentação não oferece link hospedado**; tokenização é liberada no Sandbox e depende de habilitação em produção. **Nada foi implementado**, para não trafegar cartão pelo nosso servidor. Opções a decidir: (a) formulário seguro com tokenização do Asaas; (b) emitir novo Checkout de assinatura e cancelar a anterior (perde histórico no Asaas; exige validação); (c) manter só o link da fatura.
9. O Sandbox pode não reproduzir exatamente a produção (a doc lista limitações; do Checkout, nada específico).

## 3. Pontos que bloqueiam a homologação (precisam de decisão sua)

1. ~~Cobrança automática no cartão~~ **Resolvido na arquitetura** pelo Checkout hospedado (seção 2.1); falta **comprovar no Sandbox** (C1–C12). Histórico da dúvida: o código antigo criava a assinatura com `billingType: UNDEFINED`.
   A documentação lida **não afirma** que `UNDEFINED` deixe o cliente escolher a forma na fatura, **nem** que o cartão escolhido ali fique salvo para as próximas
   cobranças. Cartão automático exige, pela documentação, `billingType: CREDIT_CARD` + dados do cartão (ou `creditCardToken`) + `remoteIp` do pagador **na criação da assinatura**,
   e esses dados atravessam o nosso servidor (sem armazenar). As opções são:
   a. **Cartão via servidor, sem guardar nada**, com tokenização do Asaas (token disponível no Sandbox; em produção depende de habilitação da conta) — exige formulário seguro, HTTPS e revisão de escopo PCI;
   b. **Fatura com escolha do cliente** (`UNDEFINED`): o cliente paga a cada mês pelo link — **não é cobrança automática**;
   c. **Checkout hospedado do Asaas** (o cartão fica no Asaas): antes, validar se serve para assinatura mensal e como limitar a 12 cobranças (a doc lida só mostra `endDate`).
   Enquanto isso não for decidido, **não declarar** "assinatura recorrente com cartão automático" como validada.
2. Dias 29–31, `maxPayments` × `endDate`, `nextDueDate` = hoje, retentativas após recusa: só o Sandbox responde (seção 4).

## 4. Roteiro dos testes no Sandbox (depois que existirem as credenciais)

Pré-condições: banco **local descartável** com as migrations aplicadas, `.env.local` com `ASAAS_API_KEY` (Sandbox), `ASAAS_WEBHOOK_TOKEN` e `PLATAFORMA_ADMIN_EMAILS`; `LICENCIAMENTO_ATIVO` desligado; app em `localhost` (nunca contra o banco do Railway).

| # | Teste | Como | Resultado esperado |
|---|---|---|---|
| 1 | Chave e ambiente | chamada de leitura simples (ex.: criar cliente de teste) | 200 no Sandbox; chave inválida ⇒ 401 `invalid_environment` |
| 2 | Cliente | contratar um plano na tela Assinatura | cliente criado (CPF/CNPJ de teste válido); sem duplicar ao retomar |
| 3 | Assinatura Plano A | contratar no dia 15, 30 e 31 | 12 cobranças; datas do Asaas × calendário interno (divergência fica em `licenca_historico`) |
| 4 | Plano B | contratar | sem `maxPayments`/`endDate`; cobranças geradas mês a mês |
| 5 | Primeira cobrança | `nextDueDate` = hoje | comportamento descrito na seção 2 |
| 6 | Cartão aprovado | cartão de teste da doc (`/docs/testando-pagamento-com-cartão-de-crédito`) | webhook `PAYMENT_CONFIRMED` ⇒ parcela `CONFIRMADA`, desbloqueio |
| 7 | Cartão recusado | cartão de recusa da mesma página | webhook `PAYMENT_CREDIT_CARD_CAPTURE_REFUSED` ⇒ `RECUSADA`, contrato intacto, aviso ao cliente e à plataforma |
| 8 | Atualização de cartão | depende da decisão do item 3.1 | parcela só quita com confirmação do Asaas |
| 9 | Webhook duplicado/atrasado | reenviar o mesmo evento pelo painel (Logs de Webhooks) | 200, sem efeito duplicado |
| 10 | Conciliação | derrubar o túnel, pagar no Sandbox, rodar "Conciliar" | parcela confirmada pela conciliação |
| 11 | Cortesia e suspensão | banco descartável com relógio de teste/datas ajustadas; `LICENCIAMENTO_ATIVO=true` **só localmente** | tolerância de 7 dias, suspensão no 8º dia, cortesia estende, pagamento desbloqueia |
| 12 | Cancelamento | Plano B após 12 meses (simulado em banco descartável) e Plano A por pedido | `DELETE` na assinatura; pagas permanecem |

O Sandbox **não** deve receber cartão real e nada é cobrado de verdade. A doc indica limitações do Sandbox (juros/multa/desconto de boleto e Pix, WhatsApp, chargeback sob pedido ao Asaas).

## 5. Webhook local com o Sandbox

O Asaas precisa de uma URL pública para entregar os eventos. Procedimento proposto (**nada foi instalado nem iniciado**):

1. Suba o app local (`npm run dev` ou `npm run start`).
2. Abra um túnel HTTPS **temporário** só para o tempo do teste, por exemplo `cloudflared tunnel --url http://localhost:3000` (Cloudflare Quick Tunnel, sem conta) ou `ngrok http 3000`.
   O túnel expõe o app inteiro; o único caminho público sem login é `/api/webhooks/asaas` (autenticado por token). Para expor **só** o webhook, coloque na frente um proxy local mínimo que encaminhe apenas `POST /api/webhooks/asaas` (e feche o túnel ao terminar).
   Nunca use o domínio de produção, e não grave o token/URL do túnel no Git.
3. No painel **Sandbox** do Asaas: Integrações → Webhooks → novo webhook: URL `https://<túnel>/api/webhooks/asaas`, `authToken` = o valor de `ASAAS_WEBHOOK_TOKEN`, envio **sequencial**, fila ativa, e-mail de aviso de falha seu. Eventos sugeridos:
   `PAYMENT_CREATED`, `PAYMENT_UPDATED`, `PAYMENT_AUTHORIZED`, `PAYMENT_CONFIRMED`, `PAYMENT_RECEIVED`, `PAYMENT_OVERDUE`, `PAYMENT_CREDIT_CARD_CAPTURE_REFUSED`, `PAYMENT_REPROVED_BY_RISK_ANALYSIS`,
   `PAYMENT_AWAITING_RISK_ANALYSIS`, `PAYMENT_APPROVED_BY_RISK_ANALYSIS`, `PAYMENT_DELETED`, `PAYMENT_RESTORED`, `PAYMENT_REFUNDED`, `PAYMENT_CHARGEBACK_REQUESTED`, `PAYMENT_RECEIVED_IN_CASH_UNDONE`.
   (Também é possível criar por `POST /v3/webhooks`: obrigatórios `name`, `url`, `email`, `interrupted`, `enabled`, `events`, `sendType`.)
4. Reenvios e logs: Menu do usuário → Integrações → Logs de Webhooks. Fila interrompida (15 falhas) se reativa no painel; eventos ficam guardados por 14 dias.
5. Ao terminar: apagar o webhook do Sandbox e encerrar o túnel.
6. A URL do túnel muda a cada execução (túneis gratuitos) — atualizar o webhook no painel quando isso acontecer.

## 6. O que continua protegido por testes automáticos (sem rede)

Webhook sem token ou com token inválido recusado (401/503) · token do webhook inválido (curto, com espaço, igual à chave) · chave de produção em sandbox (e o inverso) recusada ·
produção recusada sob testes · idempotência de eventos · eventos fora de ordem · recusa não quita · pagamento só com status de pago e valor esperado · conciliação ·
Plano A (12 cobranças) e Plano B · cortesia e suspensão após 7 dias. O Asaas é sempre simulado (`FakeAsaas`): nenhuma chamada de rede e nenhuma cobrança.
