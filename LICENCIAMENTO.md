# Assinatura, pagamentos e licenciamento (Asaas)

Módulo **isolado** das operações da conveniência: nada em vendas, estoque, caixa, recebíveis, PINs ou IndexedDB lê ou escreve
dados de licenciamento. O único ponto de contato é a **porta de entrada** (`verificarAcesso` para Server Actions,
`exigirSessao` para páginas), que consulta a licença e, se ela estiver suspensa, recusa a operação **sem apagar nada**.

> **Estado desta entrega: tudo LOCAL, não publicado.** O bloqueio vem **DESLIGADO** (`LICENCIAMENTO_ATIVO` ausente) e os dois
> planos nascem **sem preço**. Publicar não muda o comportamento atual da loja até alguém ligar o bloqueio e definir os valores.

## Visão geral

| Peça | Onde |
|---|---|
| Regras puras (tolerância, estados, cronograma, notificações, eventos do Asaas, CPF/CNPJ) | `lib/licenca/*` |
| Banco (migration aditiva `20260109000000_assinatura_licenciamento`) | `prisma/` |
| Serviços (contratação, renovação, cancelamento, webhook, conciliação, avaliação persistida, admin, painel) | `services/licenca/*` |
| Cliente HTTP do Asaas (somente backend) | `services/licenca/asaas.client.ts` |
| Bloqueio no servidor | `lib/licenca/guarda.ts` + `lib/auth/servidor.ts` |
| Webhook | `app/api/webhooks/asaas/route.ts` (**único** `route.ts` do sistema) |
| Telas | `/assinatura` (cliente), `/assinatura/plataforma` (proprietário do SaaS), faixa de aviso no topo |
| Fila offline sob suspensão | `services/offline/worker-sincronizacao.service.ts`, `licenca-local.service.ts` |

## Planos (os DOIS têm contrato inicial de 12 meses)

| | Plano A — **Anual fechado** (código interno `ANUAL`) | Plano B — **Anual com recorrência contínua** (código interno `MENSAL`) |
|---|---|---|
| Prazo | 12 meses, 12 parcelas mensais | mínimo de 12 meses; depois a recorrência **continua sozinha**, mês a mês, até o cliente cancelar |
| Após a 12ª parcela | o contrato **termina**; **nenhuma** cobrança nova é criada; continuar exige **aceite expresso de um novo contrato** (nunca renova sozinho) | segue cobrando (a recorrência **não** termina no 12º mês) |
| Asaas | assinatura com `maxPayments: 12` **e** `endDate` = vencimento da 12ª | assinatura **sem** `maxPayments`/`endDate` |
| Cancelamento | o cliente só **registra o pedido**; a plataforma decide (nenhuma multa/saldo é calculada) | **só depois de cumprir os 12 meses** (ver abaixo) |

Os códigos internos (`ANUAL`/`MENSAL`) foram mantidos de propósito: renomeá-los exigiria migration (os `CHECK` do banco os fixam). Os nomes comerciais
ficam em `lib/licenca/contrato.ts` (`ROTULO_PLANO`); `planos.nome` no banco não é usado na interface. **Não houve migration nesta etapa.**

- **Contratação pelo Asaas Checkout hospedado** (cartão de crédito, cobrança recorrente criada pelo Asaas): o cliente escolhe o plano na tela Assinatura, aceita as
  condições e é levado ao Checkout do Asaas, onde digita o cartão. **Nenhum dado de cartão passa pelo nosso servidor nem é guardado.** Fluxo completo, eventos e limitações
  em [`SANDBOX_ASAAS.md`](SANDBOX_ASAAS.md) (seção "Checkout hospedado"). Resumo do que foi implementado:
  - `POST /v3/checkouts` com `billingTypes: [CREDIT_CARD]`, `chargeTypes: [RECURRENT]`, `subscription: { cycle: MONTHLY, nextDueDate: <âncora> }`;
    **Plano A** acrescenta `endDate` = vencimento da 12ª mensalidade; **Plano B** não tem `endDate` (nenhum encerramento automático).
  - O Checkout **não tem `maxPayments`**: o limite de 12 do Plano A também é imposto **no banco** (trigger recusa a 13ª parcela) e na conciliação (se o Asaas listar mais de 12,
    a assinatura remota é cancelada). **A regra do `endDate` não está validada até ser comprovada no Sandbox.**
  - A **intenção** de contratar fica em `licenca_checkouts` (plano, valor e âncora decididos no servidor). **Contrato e cobranças só nascem quando o Asaas cria a assinatura**
    (`SUBSCRIPTION_CREATED` ou o 1º evento de cobrança), ligada ao checkout pelo `externalReference` ou pelo `checkoutSession` da assinatura. Checkout cancelado, expirado ou
    abandonado **não deixa contrato, parcela nem dívida**. Criar o checkout, voltar pela `successUrl` e `CHECKOUT_PAID` **não são pagamento**: só os eventos de **cobrança**
    (`CONFIRMED`/`RECEIVED`, valor conferido) ou a conciliação quitam parcela e liberam acesso.
  - Uma tentativa por organização (índice parcial no banco + trava); cliques repetidos devolvem o mesmo link; timeout deixa o resultado **INCERTO** e bloqueia nova tentativa até a expiração.
- A criação direta de assinatura (`integrarContrato`, `billingType: UNDEFINED`) **continua no código** (renovação do Plano A e retomada) mas **não é mais usada na contratação pela tela**.
- **Preços**: não existem no projeto nem na documentação comercial. `planos.valor_centavos = NULL` ⇒ plano **indisponível** para contratação
  ("valor a definir"). Quem define é o administrador da plataforma, com justificativa e auditoria. Contratos já feitos guardam **snapshot** do valor.
- **Taxa de implantação/adesão**: existe apenas o campo `planos.adesao_centavos` (separado da mensalidade, nunca somado). **Não há cobrança de adesão nesta versão.**

### Vencimentos: o dia da contratação é a âncora

- A **âncora** é a data em que o contrato é celebrado: o dia civil de `America/Sao_Paulo` (nunca o dia em UTC), gravada em `contratos.inicio` e usada em todo
  o cálculo. **A 1ª parcela vence NESSE dia** (a regra anterior "hoje + 3 dias" foi removida; não existe mais vencimento escolhido pelo cliente).
- Cada vencimento é calculado **a partir da âncora**, nunca do vencimento anterior: parcela *n* vence em `âncora + (n−1) meses`; em mês sem o dia da âncora
  vence no **último dia do mês** e o mês seguinte **volta ao dia original** (31/01 → 28/02 → 31/03 → 30/04; em ano bissexto 29/02). Âncora 29/02 em ano comum → 28/02.
- Plano A: as 12 parcelas são geradas na contratação. Plano B: gera-se a 1ª; a cada pagamento confirmado projeta-se a próxima **a partir da âncora**.
- O **prazo mínimo** do Plano B também deriva da âncora (`âncora + 12 meses`); nada é gravado a mais.
- **Renovação do Plano A:** antes do fim, o novo contrato começa no fim do atual (o dia de vencimento segue o mesmo); com o contrato já terminado, é uma nova contratação
  celebrada **hoje** (âncora e 1ª parcela hoje). *(decisão registrada; confirmar comercialmente)*
- **Asaas:** enviamos `nextDueDate` = âncora e `cycle: MONTHLY`. A documentação **não descreve** o que o Asaas faz nos dias 29–31 (nem se o dia original é retomado) e
  só deixa implícito que `nextDueDate` igual a hoje é aceito (FAQ de cartão); não impõe validação para o mesmo dia. **Limitação:** o vencimento que o Asaas informar para uma
  cobrança prevalece (é o que o cliente paga), mas **qualquer divergência em relação ao calendário interno é registrada** (`VENCIMENTO_AJUSTADO_PELO_ASAAS` em `licenca_historico`)
  e a âncora interna nunca muda. Recomenda-se validar o comportamento dos dias 29–31 no **sandbox** antes de ativar.

### Cancelamento do Plano B (recorrência contínua)

- **Antes de completar os 12 meses** (`hoje < âncora + 12 meses`): o servidor **recusa** (`PRAZO_MINIMO`) — pela tela e por **chamada direta** à Server Action; nada é gravado.
  A interface apenas espelha: mostra a data a partir da qual o cancelamento fica disponível e não exibe o botão.
- **Do dia em que o prazo termina em diante**: o administrador da loja pode cancelar. Isso **interrompe as cobranças futuras** (as a vencer a partir do fim do período já pago ficam
  `CANCELADA`) e repassa o cancelamento ao Asaas. **Nada é apagado**: contratos, parcelas, pagamentos confirmados e histórico permanecem intactos (testado: as linhas das parcelas pagas ficam idênticas).
  Parcelas **vencidas e não pagas continuam sendo dívida** e bloqueiam nova contratação. O acesso segue até o fim do período já pago.
- **Nenhuma multa, saldo devedor ou penalidade** é calculada (depende de definição contratual/jurídica). O Asaas **não oferece** prazo mínimo nem bloqueio de cancelamento (a doc não prevê);
  por isso a garantia é **interna**.
- Cancelamento antecipado por exceção (negociação comercial) **não tem fluxo** para o Plano B nesta versão.

## Estados e tolerância (calculados no servidor, dia civil `America/Sao_Paulo`)

Estados: `AGUARDANDO_PAGAMENTO`, `ATIVA`, `PROXIMA_DO_VENCIMENTO`, `PAGAMENTO_PENDENTE`, `EM_TOLERANCIA`, `SUSPENSA`, `CANCELADA`, `ENCERRADA`.

### Regra de inadimplência: 7 dias corridos (substitui a antiga 5/10 dias)

| Atraso da 1ª cobrança em aberto | Estado | Acesso | Aviso |
|---|---|---|---|
| dia do vencimento (dia 0) | `PAGAMENTO_PENDENTE` | liberado | "vence hoje" (a parcela vence normalmente) |
| dias 1 a 7 após o vencimento | `EM_TOLERANCIA` | liberado | "restam N dia(s)", com a data exata da suspensão |
| a partir do 8º dia | `SUSPENSA` | só login, Assinatura, cobranças, Suporte e Sair | suspensão |

**Exemplo:** vencimento dia 15 → dia 15 vence normalmente · dias **16, 17, 18, 19, 20, 21 e 22**: tolerância (sistema liberado) · **dia 23: suspensão**,
se não houver pagamento confirmado nem prazo de cortesia vigente. São dias **corridos** (sábado, domingo e feriado contam), em datas civis de
`America/Sao_Paulo` (o 22º às 22h de São Paulo ainda é tolerância, mesmo já sendo dia 23 em UTC). Vale igualmente para o Plano A e o Plano B.
A tolerância é uma constante comercial (`DIAS_TOLERANCIA = 7` em `lib/licenca/politica.ts`), **igual para os dois planos**: as colunas antigas
`planos.dias_aviso_atraso` / `dias_suspensao` (5/10) ficaram na tabela só por compatibilidade, **não são mais lidas** e não aparecem na administração.

- O atraso é **derivado das datas** das cobranças registradas (não de um evento "overdue" do Asaas, que pode se perder).
- Pagamento confirmado (webhook ou conciliação) regulariza e libera **automaticamente**, antes ou depois do bloqueio. Só o status de pagamento
  efetuado do **próprio Asaas** (`CONFIRMED`/`RECEIVED`/`RECEIVED_IN_CASH`, com o valor esperado) quita: retorno do navegador, cadastro/atualização de
  cartão, tentativa de cobrança, promessa de pagamento e cortesia **nunca** quitam nem desbloqueiam por pagamento.
- A suspensão exige **todas** estas condições: existe parcela vencida e não paga · os 7 dias terminaram · não há cortesia vigente · o Asaas não confirmou
  pagamento · uma conciliação recente (quando há integração) não encontrou pagamento confirmado.

### Falha de cartão (cancelado, perdido, recusado, expirado, cobrança automática que falhou)

É **falha de pagamento, não cancelamento do contrato**. O webhook `PAYMENT_CREDIT_CARD_CAPTURE_REFUSED` marca a **parcela** como `RECUSADA` (continua devida,
conta como dívida); o contrato de 12 meses, a assinatura interna e a recorrência no Asaas **seguem vigentes e nada é apagado ou cancelado** (testado: nenhuma
chamada de cancelamento ao Asaas). Aplica-se a tolerância de 7 dias e o cliente é orientado a atualizar o cartão ou pagar a fatura.

- **Atualização do cartão:** o sistema **não coleta, não trafega e não guarda** número, CVV nem validade. A documentação do Asaas descreve a troca de cartão da assinatura
  (a referência atual diz `POST /v3/subscriptions/{id}/updateCreditCard`; guias antigos citam `PUT …/creditCard`), mas ela recebe o cartão (ou um `creditCardToken`) **pelo nosso servidor**,
  e a documentação **não menciona link/Checkout hospedado para trocar o cartão de uma assinatura existente**. **Não foi implementado** — decisão pendente (ver `SANDBOX_ASAAS.md`).
  Enquanto isso, o cliente regulariza pelo link da fatura da cobrança pendente.
- O Asaas **não informa o motivo detalhado** da recusa no webhook (a documentação não traz esse campo): o aviso à plataforma diz "cobrança automática recusada".
  A documentação também **não descreve** novas tentativas automáticas nem cancelamento automático da assinatura após recusa — validar no sandbox.

### Cortesia administrativa (prazo adicional)

Na área da plataforma, o administrador da plataforma vê a parcela pendente com os quatro marcos — **1. vencimento original · 2. fim dos 7 dias de tolerância ·
3. prazo adicional de cortesia · 4. data efetiva de suspensão** — e **concede dias adicionais**, durante a tolerância **ou depois da suspensão**, enquanto a dívida
estiver pendente. Exige **quantidade de dias** e **justificativa** (≥ 10 caracteres); o responsável é sempre o usuário da **sessão** (nunca vem do corpo da chamada).

- **Nova data-limite** = (maior entre a data-limite efetiva atual e **hoje**) + dias. Assim, a cortesia dada **antes** da suspensão estende a partir do fim da tolerância
  (ou da cortesia anterior), e a dada **depois** da suspensão restabelece o acesso pelos dias concedidos. Ex.: vence 04/03 · tolerância até 11/03 · suspensa em 12/03 ·
  cortesia de 3 dias concedida em 20/03 → acesso liberado até 23/03, suspensão em 24/03 se continuar sem pagamento.
- **Concessões sucessivas:** cada concessão é uma linha própria (tabela `licenca_cortesias`) com `limite_anterior` e `limite_resultante`; a data efetiva é a maior.
- **A cortesia NÃO** quita a parcela, não apaga nem altera a dívida, o vencimento original, o valor, o prazo mínimo de 12 meses, a recorrência do Asaas, nem cria
  parcela. Não substitui a suspensão manual (a suspensão manual prevalece).
- **Auditoria imutável:** a tabela tem trigger que **recusa UPDATE e DELETE**, e cada concessão gera também `licenca_historico` (`CORTESIA_CONCEDIDA`, quem, quando, justificativa, datas).
- **Limite:** não há limite comercial de dias nem de concessões. Há **uma salvaguarda técnica** de 1 a 365 dias **por concessão** (evita data absurda por erro de
  digitação; não limita concessões sucessivas). Parcela ainda não vencida ou já paga/cancelada não aceita cortesia.
- Ao terminar a cortesia sem pagamento, o acesso volta a ser suspenso.

### Diferença entre inadimplência, cortesia e cancelamento contratual

| | O que é | Efeito no contrato | Efeito na dívida | Efeito no acesso |
|---|---|---|---|---|
| Inadimplência / falha de cartão | parcela vencida e não paga | nenhum (segue vigente) | permanece | liberado por 7 dias; depois suspenso |
| Cortesia | prazo adicional concedido pela plataforma | nenhum | permanece (não quita) | adia (ou restabelece por prazo) a suspensão |
| Cancelamento contratual | Plano B só após 12 meses; Plano A por pedido analisado | encerra/interrompe cobranças futuras | parcelas vencidas continuam dívida | segue até o fim do período pago |

- **Falha de comunicação com o Asaas não é inadimplência.** Com a integração configurada, antes de suspender por atraso o sistema
  precisa de uma conciliação bem-sucedida recente (6 h). Se o Asaas não responde, a suspensão é **adiada** (acesso liberado) e tentada
  de novo (no máximo a cada 5 min). Sem Asaas configurado (ou sem vínculo), vale só a regra por datas/webhooks.
- **Contrato do Plano A terminado sem renovação** → `ENCERRADA`. **Regra automática existente, NÃO alterada nesta etapa e a validar comercialmente:**
  o acesso segue liberado por **10 dias corridos depois do término** (carência própria `diasCarenciaPosContrato = 10`, independente da tolerância de parcela) com aviso, e só então fica restrito
  (login, Assinatura, Suporte, Sair). Não se confunde com atraso de parcela. O Plano B nunca chega a `ENCERRADA` por prazo (a recorrência não termina).
- Ações manuais da plataforma (`override`): suspender, ou liberar **temporariamente** (data limite obrigatória, máx. 30 dias). Diferente da **cortesia**, que é
  por parcela, soma dias à data de suspensão e fica em tabela própria e imutável.

## Bloqueio e proteção das operações

- **Servidor**: toda Server Action passa por `verificarAcesso`; licença suspensa ⇒ `{ ok:false, codigo:"LICENCA_SUSPENSA" }`
  (inclusive chamadas diretas fora da interface). Páginas: `exigirSessao` redireciona para `/assinatura`.
  Só têm `licenca: "isento"` as ações da tela Assinatura; só `/assinatura`, `/assinatura/plataforma` e `/suporte` usam `permitirSuspensa`.
  Testes varrem o código para impedir novas exceções.
- **Fail-open**: se o próprio módulo de licença der **erro interno**, o acesso é mantido e o erro é logado. Um defeito de cobrança jamais
  para o caixa. Sem assinatura registrada, também não bloqueia (implantação ainda não contratada).
- **Offline**: a venda/operação de caixa que já está na fila **nunca é descartada**. Sob suspensão o servidor recusa a sincronização
  com `licencaSuspensa`; o worker mantém o item `pendente` (sem contar tentativa, sem backoff), interrompe o ciclo e grava um marcador
  local (`configuracoes_local.licenca_suspensa`) para o PDV parar de aceitar vendas **novas** neste aparelho. Ao regularizar, a fila segue
  sozinha (idempotente pelo id). **Limitação:** o aparelho só sabe da suspensão quando fala com o servidor; vendas feitas offline antes disso
  ficam na fila e são aceitas depois da regularização.
- O módulo **não altera** IndexedDB (sem mudança de versão/estrutura), service worker, cache ou filas.

## Asaas (conforme docs.asaas.com, lida em 2026-11-28)

- Autenticação: cabeçalho `access_token`. Sandbox `https://api-sandbox.asaas.com/v3`; produção `https://api.asaas.com/v3`.
  Chaves de sandbox e produção são independentes.
- Cria `POST /customers` e `POST /subscriptions`; concilia com `GET /subscriptions/{id}/payments`; cancela com `DELETE /subscriptions/{id}`.
- **Webhook** (`POST /api/webhooks/asaas`): cabeçalho `asaas-access-token` comparado em tempo constante com `ASAAS_WEBHOOK_TOKEN`
  (sem token configurado → 503; errado → 401). O evento é **gravado** (UNIQUE no id do Asaas = idempotência) antes de processar;
  responde 200 após gravar. Duplicados, atrasados e fora de ordem são tratados (ordem por `dateCreated`; evento mais antigo não desfaz o mais novo).
  Só `PAYMENT_CONFIRMED`/`PAYMENT_RECEIVED` **com status do próprio pagamento** `CONFIRMED`/`RECEIVED`/`RECEIVED_IN_CASH` e **valor igual ao contratado** confirmam.
  O retorno do navegador **nunca** libera acesso. Evento com erro fica em `ERRO` e pode ser reprocessado pela plataforma.
- Eventos que devem estar habilitados no webhook: `PAYMENT_CREATED`, `PAYMENT_UPDATED`, `PAYMENT_CONFIRMED`, `PAYMENT_RECEIVED`,
  `PAYMENT_OVERDUE`, `PAYMENT_REFUNDED`, `PAYMENT_CHARGEBACK_REQUESTED`, `PAYMENT_CREDIT_CARD_CAPTURE_REFUSED`, `PAYMENT_DELETED`,
  `PAYMENT_RESTORED`, `PAYMENT_RECEIVED_IN_CASH_UNDONE`, `SUBSCRIPTION_CREATED`, `SUBSCRIPTION_DELETED`, `SUBSCRIPTION_INACTIVATED`,
  `CHECKOUT_CREATED`, `CHECKOUT_PAID`, `CHECKOUT_CANCELED`, `CHECKOUT_EXPIRED` (`apiVersion` 3; recomendado `sendType: SEQUENTIALLY`).
- **Endurecimento do endpoint:** o token é verificado **antes** de ler o corpo; o corpo é lido em fluxo com teto de 1 MB (por `Content-Length` e durante a leitura) e acima disso é recusado sem processar.
- **Recontratação:** cobrança **vencida e não paga** de assinatura anterior (inclusive cancelada/encerrada) impede nova contratação (`DEBITO_PENDENTE`); cancelar não apaga a dívida. Na recontratação, como em toda contratação, a 1ª parcela vence no dia da contratação (não há vencimento escolhido pelo cliente).
- Notificações no Asaas são "pelo menos uma vez": o sistema também **concilia** (botão "Já paguei", antes de suspender e pela plataforma).
- **Limitações conhecidas da documentação**: a doc não informa se `maxPayments` ou `endDate` prevalece quando ambos são enviados (enviamos os dois, coerentes);
  não consta busca de cliente por `externalReference` nem como evitar duplicidade em *timeout* na criação (a doc recomenda conferir no painel antes de repetir).
  Se a criação falhar ou expirar, o contrato fica com integração `PENDENTE` (visível ao administrador, com "Tentar novamente"); confira no painel do Asaas antes de repetir.

## Variáveis de ambiente (nunca versionar valores)

| Variável | Para quê | Ambiente |
|---|---|---|
| `LICENCIAMENTO_ATIVO` | `true` liga o **bloqueio**. Ausente = só mostra a tela, nunca bloqueia | homologação e produção (**só ligar após o checklist**) |
| `ASAAS_AMBIENTE` | `sandbox` (padrão) ou `production` | homologação: sandbox · produção: `production` |
| `ASAAS_API_KEY` | chave da API (segredo) | sandbox: chave de sandbox · produção: chave de produção |
| `ASAAS_WEBHOOK_TOKEN` | token do webhook, 32–255 caracteres (segredo; não pode ser a API key) | ambos |
| `PLATAFORMA_ADMIN_EMAILS` | e-mails (vírgula) do administrador da **plataforma** | ambos |

## O que depende de configuração de conta no Asaas

1. Conta **sandbox** (sandbox.asaas.com) e chave de API de sandbox; depois conta de produção e chave própria.
2. Criar o webhook (painel → Integrações → Webhooks, ou `POST /v3/webhooks`) apontando para `https://<domínio>/api/webhooks/asaas`, com
   `authToken` = valor de `ASAAS_WEBHOOK_TOKEN`, os eventos acima e envio sequencial.
3. Definir `APP_URL`/e-mail de cobrança no cliente (o e-mail de cobrança é opcional).
4. Conferir se a conta Asaas está habilitada para as formas de pagamento desejadas (PIX/boleto/cartão).

> **Sandbox:** roteiro de validação, auditoria da documentação do Asaas, variáveis e webhook local em [`SANDBOX_ASAAS.md`](SANDBOX_ASAAS.md). A integração **não está homologada**.

## Checklist antes de ativar em produção (nada disto foi feito)

1. Definir e aprovar **preços** dos dois planos (e se haverá taxa de adesão e como será cobrada).
2. Revisar o **texto das condições contratuais** (`components/assinatura/formatacao.ts`; hoje é texto-base) e as regras de **cancelamento antecipado do anual** e de **multa/saldo** (nada é calculado automaticamente).
3. Validar comercialmente a **tolerância de 7 dias** (já implementada para os dois planos) e a **carência de 10 dias após o fim do contrato do Plano A**.
   Decidir como o cliente **trocará o cartão** (hoje só pelo link da fatura do Asaas; a troca pela API exigiria o cartão passar pelo servidor) e validar no **sandbox** o comportamento de cartão recusado (tentativas, status, notificações do Asaas).
4. Configurar `ASAAS_*`, `PLATAFORMA_ADMIN_EMAILS` e o webhook; testar tudo no **sandbox** (confirmar pagamento, forçar vencimento — ações de sandbox do Asaas).
5. Backup lógico de produção antes do deploy (a migration é aditiva e só cria tabelas novas e os 2 planos sem preço).
6. Publicar **com `LICENCIAMENTO_ATIVO` desligado**; contratar o cliente real; só então ligar o bloqueio. **Reversão:** remover/trocar `LICENCIAMENTO_ATIVO` e reiniciar — o acesso volta imediatamente, sem perda de dados.

## Notificações

Dentro do sistema, com **dois destinos** (`licenca_notificacoes.destino`):

- **Cliente** (faixa no topo + lista na tela Assinatura): pagamento pendente no vencimento; **falha de pagamento** (cobrança automática não aprovada: parcela, vencimento,
  valor, tolerância de 7 dias, data exata da suspensão e orientação para atualizar o cartão/pagar a fatura); segundo aviso durante a tolerância (com a data); suspensão;
  cortesia concedida (nova data); renovação (30/15/7 dias); pagamento confirmado; renovação confirmada; reativação (a mensagem diz se foi por **pagamento** ou por **cortesia**); cancelamento.
- **Administração da plataforma** (área `/assinatura/plataforma`, "Avisos para a administração"): inadimplência (empresa, parcela, vencimento, valor, motivo, dias de
  tolerância transcorridos e se há cortesia vigente) e suspensão. O cliente **nunca** vê (nem marca como lidos) os avisos da plataforma.

Cada notificação nasce **uma única vez** (UNIQUE `assinatura_id + chave`, com chave por cobrança/concessão): eventos de webhook repetidos ou reavaliações não duplicam.
**E-mail e outros canais externos: não implementados nesta versão** — todas ficam com `email_status = NAO_CONFIGURADO` (o sistema nunca registra um envio que não
aconteceu). Hoje a plataforma só é avisada **dentro do sistema**: ninguém é avisado se não abrir a área.

## Administração da plataforma

`/assinatura/plataforma`: só para quem é `admin` **e** tem e-mail em `PLATAFORMA_ADMIN_EMAILS` (o administrador da loja não passa — não libera nem suspende a própria assinatura).
Clientes e assinaturas, **inadimplência e cortesia** (quatro marcos de data, histórico de cada concessão com quem concedeu), avisos para a administração,
planos/preços, eventos do Asaas (reprocessar), auditoria (`licenca_historico`, somente de acréscimo), conciliar, suspender/liberar (justificativa ≥ 10 caracteres),
aprovar cancelamento de contrato anual.

## Modelo de dados (resumo)

`organizacoes` (cliente/tenant) · `planos` · `assinaturas` · `contratos` (ciclo 1 = contratação, 2+ = renovações; snapshot de valor) ·
`cobrancas` (uma por mensalidade; UNIQUE por contrato+parcela e por id do Asaas) · `eventos_asaas` (webhook bruto, idempotente) ·
`licenca_historico` (auditoria imutável) · `licenca_cortesias` (concessões de cortesia, imutável) · `licenca_notificacoes`. Garantias no banco: no máximo 1 assinatura vigente por organização,
no máximo 12 cobranças em contrato anual, 1 contrato por ciclo, ação manual sempre com justificativa e autor, histórico só de acréscimo.
O sistema atual é de **uma loja por implantação**: tudo é escopado por `organizacao_id` e a organização da instalação é a mais antiga (pronto para multi-cliente, mas a interface do cliente enxerga só a da instalação).
