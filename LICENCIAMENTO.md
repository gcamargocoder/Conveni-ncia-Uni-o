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

- O Checkout hospedado **não** é usado: pela documentação ele só aceita `endDate` (não há `maxPayments`) e o Plano A exige exatamente 12 cobranças. O limite do Plano A
  também é imposto **no banco** (trigger recusa a 13ª parcela) e na conciliação (se o Asaas listar mais de 12, a assinatura remota é cancelada).
- Cobrança: o cliente escolhe a forma (PIX/boleto/cartão) na fatura do Asaas (`billingType: UNDEFINED`); o link da fatura aparece na tela.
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

| Atraso da 1ª cobrança em aberto | Estado | Acesso | Aviso |
|---|---|---|---|
| vencimento (dia 0) a dia 4 | `PAGAMENTO_PENDENTE` | liberado | pagamento pendente |
| dia 5 a dia 9 | `EM_TOLERANCIA` | liberado | segundo aviso: "restam N dias" |
| dia 10 em diante | `SUSPENSA` | só login, Assinatura, cobranças, Suporte e Sair | suspensão |

- O atraso é **derivado das datas** das cobranças registradas (não de um evento "overdue" do Asaas, que pode se perder).
- Pagamento confirmado (webhook ou conciliação) regulariza e libera **automaticamente**, antes ou depois do bloqueio.
- A tolerância (5 e 10 dias) é **por plano** (`planos.dias_aviso_atraso`, `dias_suspensao`; `politica_validada` marca a aprovação comercial).
  **Decisão a validar:** o Plano B (recorrência contínua) reutiliza 5/10 dias; `politica_validada` nasce `false` nos dois planos.
- **Falha de comunicação com o Asaas não é inadimplência.** Com a integração configurada, antes de suspender por atraso o sistema
  precisa de uma conciliação bem-sucedida recente (6 h). Se o Asaas não responde, a suspensão é **adiada** (acesso liberado) e tentada
  de novo (no máximo a cada 5 min). Sem Asaas configurado (ou sem vínculo), vale só a regra por datas/webhooks.
- **Contrato do Plano A terminado sem renovação** → `ENCERRADA`. **Regra automática existente, NÃO alterada nesta etapa e a validar comercialmente:**
  o acesso segue liberado por **10 dias corridos depois do término** (mesmo valor de `dias_suspensao` do plano) com aviso, e só então fica restrito
  (login, Assinatura, Suporte, Sair). Não se confunde com atraso de parcela. O Plano B nunca chega a `ENCERRADA` por prazo (a recorrência não termina).
- Ações manuais da plataforma (`override`): suspender, ou liberar **temporariamente** (data limite obrigatória, máx. 30 dias).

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
  `PAYMENT_RESTORED`, `PAYMENT_RECEIVED_IN_CASH_UNDONE`, `SUBSCRIPTION_DELETED`, `SUBSCRIPTION_INACTIVATED` (`apiVersion` 3; recomendado `sendType: SEQUENTIALLY`).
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

## Checklist antes de ativar em produção (nada disto foi feito)

1. Definir e aprovar **preços** dos dois planos (e se haverá taxa de adesão e como será cobrada).
2. Revisar o **texto das condições contratuais** (`components/assinatura/formatacao.ts`; hoje é texto-base) e as regras de **cancelamento antecipado do anual** e de **multa/saldo** (nada é calculado automaticamente).
3. Validar a **tolerância do Plano B** e a **carência de 10 dias após o fim do contrato do Plano A**.
4. Configurar `ASAAS_*`, `PLATAFORMA_ADMIN_EMAILS` e o webhook; testar tudo no **sandbox** (confirmar pagamento, forçar vencimento — ações de sandbox do Asaas).
5. Backup lógico de produção antes do deploy (a migration é aditiva e só cria tabelas novas e os 2 planos sem preço).
6. Publicar **com `LICENCIAMENTO_ATIVO` desligado**; contratar o cliente real; só então ligar o bloqueio. **Reversão:** remover/trocar `LICENCIAMENTO_ATIVO` e reiniciar — o acesso volta imediatamente, sem perda de dados.

## Notificações

Dentro do sistema (faixa no topo + lista na tela Assinatura): pagamento pendente no vencimento, segundo aviso no 5º dia, suspensão,
renovação (30/15/7 dias), pagamento confirmado, renovação confirmada, reativação, cancelamento. Cada uma nasce **uma única vez**
(UNIQUE `assinatura_id + chave`). **E-mail: não implementado nesta versão** — todas ficam com `email_status = NAO_CONFIGURADO`
(o sistema nunca registra um envio que não aconteceu).

## Administração da plataforma

`/assinatura/plataforma`: só para quem é `admin` **e** tem e-mail em `PLATAFORMA_ADMIN_EMAILS` (o administrador da loja não passa — não libera nem suspende a própria assinatura).
Clientes e assinaturas, planos/preços/tolerância, eventos do Asaas (reprocessar), auditoria (`licenca_historico`, somente de acréscimo),
conciliar, suspender/liberar (justificativa ≥ 10 caracteres), aprovar cancelamento de contrato anual.

## Modelo de dados (resumo)

`organizacoes` (cliente/tenant) · `planos` · `assinaturas` · `contratos` (ciclo 1 = contratação, 2+ = renovações; snapshot de valor) ·
`cobrancas` (uma por mensalidade; UNIQUE por contrato+parcela e por id do Asaas) · `eventos_asaas` (webhook bruto, idempotente) ·
`licenca_historico` (auditoria imutável) · `licenca_notificacoes`. Garantias no banco: no máximo 1 assinatura vigente por organização,
no máximo 12 cobranças em contrato anual, 1 contrato por ciclo, ação manual sempre com justificativa e autor, histórico só de acréscimo.
O sistema atual é de **uma loja por implantação**: tudo é escopado por `organizacao_id` e a organização da instalação é a mais antiga (pronto para multi-cliente, mas a interface do cliente enxerga só a da instalação).
