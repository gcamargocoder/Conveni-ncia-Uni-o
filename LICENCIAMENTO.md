# Assinatura, pagamentos e licenciamento (Asaas)

Módulo **isolado** das operações da conveniência: nada em vendas, estoque, caixa, recebíveis, PINs ou IndexedDB lê ou escreve
dados de licenciamento. O único ponto de contato é a **porta de entrada** (`verificarAcesso` para Server Actions,
`exigirSessao` para páginas), que consulta a licença e, se ela estiver suspensa, recusa a operação **sem apagar nada**.

> **Estado desta entrega: tudo LOCAL, não publicado.** O bloqueio vem **DESLIGADO** (`LICENCIAMENTO_ATIVO` ausente) e os dois
> planos nascem **sem preço**. Publicar não muda o comportamento atual da loja até alguém ligar o bloqueio e cadastrar os valores já definidos (painel SYSGC).

## Visão geral

| Peça | Onde |
|---|---|
| Regras puras (tolerância, estados, cronograma, notificações, eventos do Asaas, CPF/CNPJ) | `lib/licenca/*` |
| Banco (migration aditiva `20260109000000_assinatura_licenciamento`) | `prisma/` |
| Serviços (contratação, renovação, cancelamento, webhook, conciliação, avaliação persistida, admin, painel) | `services/licenca/*` |
| Cliente HTTP do Asaas (somente backend) | `services/licenca/asaas.client.ts` |
| Bloqueio no servidor | `lib/licenca/guarda.ts` + `lib/auth/servidor.ts` |
| Webhook | `app/api/webhooks/asaas/route.ts` (**único** `route.ts` do sistema) |
| Telas | `/assinatura` (cliente), `/plataforma` (painel central da SYSGC, com login próprio em `/plataforma/login`), faixa de aviso no topo |
| Fila offline sob suspensão | `services/offline/worker-sincronizacao.service.ts`, `licenca-local.service.ts` |

## Contrato eletrônico (aceite antes de contratar)

O cliente só chega ao Checkout depois de **ler o contrato integral** e **aceitá-lo** (caixa desmarcada por padrão), e o aceite é
registrado **no servidor, antes de qualquer chamada ao Asaas**, com a versão, o texto exato e o hash SHA-256 (tabela imutável
`contrato_aceites`). Abrir o contrato, voltar do Checkout ou pagar sem aceite **não** é aceite. A renovação do Plano A também exige
novo aceite. Cópia exata em PDF para o cliente (inclusive suspenso) e para a administração SYSGC. Detalhes, versionamento,
demonstrativos de multa (20%) e de descontinuação e pendências jurídicas: **`CONTRATO.md`**.

## Planos (os DOIS têm contrato inicial de 12 meses)

| | Plano A — **Anual fechado** (código interno `ANUAL`) | Plano B — **Anual com recorrência contínua** (código interno `MENSAL`) |
|---|---|---|
| Prazo | 12 meses, 12 parcelas mensais | mínimo de 12 meses; depois a recorrência **continua sozinha**, mês a mês, até o cliente cancelar |
| Após a 12ª parcela | o contrato **termina**; **nenhuma** cobrança nova é criada; continuar exige **aceite expresso de um novo contrato** (nunca renova sozinho) | segue cobrando (a recorrência **não** termina no 12º mês) |
| Asaas | assinatura com `maxPayments: 12` **e** `endDate` = vencimento da 12ª | assinatura **sem** `maxPayments`/`endDate` |
| Cancelamento | **antes dos 12 meses**: pedido de rescisão antecipada (multa de 20% calculada e informada, **pendente** de tratamento da SYSGC); o contrato encerra sozinho na 12ª parcela | **antes dos 12 meses**: o mesmo pedido pendente; **depois**: cancela sem multa (ver abaixo) |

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
- **Preços**: definidos pelo responsável — **ANUAL R$ 309,90/mês (12 cobranças, total R$ 3.718,80)** e **MENSAL R$ 299,90/mês (recorrência contínua)** —, mas **não ficam no código nem em seed**: `planos.valor_centavos = NULL` ⇒ plano **indisponível** até o administrador da plataforma cadastrá-los no painel
  (com justificativa e auditoria; procedimento em `PUBLICACAO_LICENCIAMENTO.md`, seção 8). Contratos já feitos guardam **snapshot** do valor.
- **Taxa de implantação/adesão**: existe apenas o campo `planos.adesao_centavos` (separado da mensalidade, nunca somado). **Não há taxa de adesão nem de implantação (decisão do responsável): o campo fica vazio e nada é cobrado além da mensalidade.**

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

### Cancelamento antecipado (DOIS planos), arrependimento e cancelamento depois dos 12 meses

Quatro coisas diferentes, que o sistema NÃO mistura: **pedido** (o cliente pede), **tratamento** (a SYSGC aprova e define a data efetiva),
**encerramento efetivo** (o estado vira `CANCELADA` quando a data efetiva passa) e **cancelamento da recorrência** (a assinatura no Asaas).

- **Antes de completar os 12 meses (Plano A ou B) = rescisão antecipada.** O cliente vê o **demonstrativo** (`simularCancelamentoAction`): a multa é
  **20% do saldo das mensalidades restantes** do compromisso inicial (as que vencem depois de hoje), parcela a parcela. Para confirmar precisa marcar a
  **ciência** da multa (o servidor exige `cienteDaMulta === true`). O pedido fica **PENDENTE**: não encerra nada, não cancela a recorrência no Asaas,
  não cria cobrança (nem da multa) e o acesso e as mensalidades seguem normais. A multa **não é cobrada automaticamente**: a SYSGC a trata **manualmente, fora do sistema**.
  Fica registrado (`assinaturas.cancelamento_tipo/multa/demonstrativo` + `licenca_historico` `CANCELAMENTO_SOLICITADO`) e a SYSGC recebe um aviso.
- **Tratamento** (`aprovarCancelamento`, painel SYSGC, com justificativa e data efetiva): recalcula a multa com a **data efetiva** e a registra no histórico
  (`multaFinalCentavos`, `tratamentoDaMulta: manual`), cancela as cobranças futuras e a recorrência no Asaas (uma vez). Só depois da data efetiva o estado vira `CANCELADA`.
  **Não existe registro do recebimento da multa** no sistema (pendência): hoje só se calcula e informa.
- **Direito de arrependimento** (7 dias corridos da contratação, CDC art. 49): pedido `tipo: ARREPENDIMENTO`, **sem multa** (o banco recusa multa nesse tipo), também
  PENDENTE; a restituição legal é tratada manualmente. Passado o 7º dia o servidor recusa (`ARREPENDIMENTO_FORA_DO_PRAZO`); escolher "cancelamento antecipado" dentro dos 7 dias **tem** multa.
- **Plano B depois dos 12 meses** (do dia `âncora + 12 meses` em diante): cancela **sem multa**, na hora; interrompe as cobranças futuras (as a vencer a partir do fim do período
  já pago ficam `CANCELADA`) e repassa o cancelamento ao Asaas; o acesso segue até o fim do período pago. **Nada é apagado** (parcelas pagas ficam idênticas).
- **Plano A** continua **encerrando sozinho após as 12 parcelas**, sem renovação automática; depois disso não há o que cancelar (`JA_ENCERRADA`) nem multa.
- **Idempotente**: repetir o pedido (clique duplicado, requisições simultâneas) devolve o pedido existente (`repetido: true`), sem novo histórico, aviso ou multa; a multa **não é recalculada**.
- **Descontinuação pela SYSGC** (Cláusula 14): dispensa das parcelas futuras, sem multa e sem indenização; devolução **integral** da mensalidade paga por período que não poderá ser
  disponibilizado; **nenhuma restituição proporcional por dia**; o período em curso no encerramento conta como utilizado (sinalizado em `emCurso`). Só cálculo e registro
  (`DESCONTINUACAO_CALCULADA`), "pendente de execução administrativa manual": nada é restituído, estornado ou cobrado.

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

### Limite de 12 cobranças do Plano A no Asaas (proteção implementada; garantia NÃO comprovada)

> **Comprovado no Sandbox:** a assinatura criada pelo Checkout **não devolve `maxPayments` no GET** (o `endDate` é devolvido). Por isso há o estado **`ENDDATE_CONFIRMADO`**: o PUT de `maxPayments` foi tentado e aceito, a consulta continua sem o campo e o **`endDate` consultado é exatamente o 12º vencimento** do contrato (`inicio + 11 meses`; o `fim` do contrato é o fim do prazo, não a última parcela). É um estado final **honesto**: o término está confirmado pela data; o `maxPayments` **não** está; a 13ª cobrança **não** está provada como impossível. O histórico registra `endDate` esperado/retornado, o resultado do PUT e a impossibilidade de ler o campo (`LIMITE_ASAAS_ENDDATE_CONFIRMADO`) e avisa a plataforma (INFO). Se o `endDate` não conferir, o estado continua `NAO_CONFIRMADO` com alerta crítico.

O Checkout hospedado **não aceita `maxPayments`** (só `endDate`; a API aceita e **ignora** o campo, comprovado no Sandbox) e uma assinatura criada por ele volta **sem** `maxPayments`.
Por isso, quando o Asaas cria a assinatura (`SUBSCRIPTION_CREATED`, e como repetição na conciliação/rotina), o sistema aplica a **proteção combinada** (`services/licenca/limite-asaas.service.ts`):

1. o Checkout é criado com `endDate` = vencimento da 12ª parcela;
2. consulta a assinatura direto no Asaas (`GET`) e confere `maxPayments` **exatamente** igual a `parcelas_previstas` (12);
3. se diferente (ou ausente), corrige por `PUT /v3/subscriptions/{id}` com `{ maxPayments: 12 }`;
4. **consulta de novo** e só então considera o limite confirmado — a resposta do `PUT` não é prova;
5. grava no contrato `limite_asaas_status`: `PENDENTE` → `CONFIRMADO` (já vinha 12) | `CORRIGIDO` (corrigido e reconfirmado) | `NAO_CONFIRMADO` (qualquer falha: Asaas fora do ar, timeout, `PUT` recusado, valor diferente depois do `PUT`, Asaas não configurado);
6. registra no histórico `LIMITE_ASAAS_DIVERGENTE` (valor encontrado), a correção tentada e o resultado (`LIMITE_ASAAS_CONFIRMADO` / `_CORRIGIDO` / `_NAO_CONFIRMADO`), e avisa a **plataforma** (aviso crítico, uma vez) quando não confirma; o painel `/plataforma` mostra o estado em cada assinatura;
7. `NAO_CONFIRMADO`/`PENDENTE` são **repetidos** pela conciliação e pela rotina diária (intervalo mínimo de 1 h); falha de verificação **nunca** impede a contratação, mas **nunca** vira "confirmado por presunção".

É idempotente: evento duplicado, reprocessado ou simultâneo repete consultas, mas a mudança de estado é condicional no banco (um registro, um aviso). Preserva as outras proteções: o **trigger** que impede a 13ª parcela e a **conciliação** que cancela o excedente no Asaas sem apagar pagamentos legítimos nem histórico.
O **Plano B não é alterado** (sem `endDate`, sem limite, sem `PUT`).

**O que foi comprovado no Sandbox (2026-11-29):** `maxPayments` e `endDate` são o mesmo limite para o Asaas (`maxPayments: 12` virou `endDate = 12º vencimento`; mudar o `endDate` recalcula `maxPayments`); uma assinatura criada só com `endDate` volta sem `maxPayments`; `PUT {maxPayments: 12}` **persiste** (o `GET` seguinte devolve 12 e o `endDate` não muda); depois do `DELETE`, `GET` devolve `deleted: true` e `status: INACTIVE`.
**Validado só por testes automatizados:** a sequência consulta → `PUT` → reconsulta, as falhas e a concorrência (Asaas simulado).
**Continua sem comprovação:** que o Asaas **não gerará uma cobrança além da 12ª**. O Sandbox não avança o relógio, e o `endDate`/`maxPayments`, o trigger e a conciliação **não provam isoladamente** essa garantia (a conciliação só age depois que uma 13ª já existe). A validação definitiva depende de um **teste controlado futuro** (ver `SANDBOX_ASAAS.md`).

### Recorrência interrompida no Asaas: regularização de 7 dias corridos

Quando o Asaas informa `SUBSCRIPTION_DELETED`/`SUBSCRIPTION_INACTIVATED` (ou a conciliação encontra `deleted: true`/`INACTIVE`) e **nós não encerramos** a assinatura, **não é cancelamento nem quitação**: é uma recorrência que parou de cobrar.

- **Registro (`licenca_interrupcoes`, somente de acréscimo):** uma interrupção por contrato + assinatura do Asaas (UNIQUE: eventos duplicados, `DELETED` seguido de `INACTIVATED` e eventos simultâneos geram **uma só**), com o dia civil (`America/Sao_Paulo`) da interrupção e o último dia liberado (`inicio + 7`, imposto por CHECK). Histórico: `ASSINATURA_ENCERRADA_NO_ASAAS` e `RECORRENCIA_INTERROMPIDA`.
- **Não abre prazo** quando o encerramento foi **nosso** (cancelamento aprovado, excedente do Plano A: o contrato guarda `asaas_encerrada_por_nos_em` **antes** de chamarmos o Asaas), quando o contrato está cancelado/encerrado, há cancelamento pedido ou todas as parcelas já foram pagas.
- **Prazo (mesma convenção da tolerância):** dia 0 (o da interrupção) e dias 1 a 7 com **acesso liberado**; a partir do **dia 8**, `SUSPENSA`. Ex.: interrupção em 20/03 → liberado até 27/03 (inclusive; 27/03 às 22:30 em São Paulo ainda é liberado) → suspensão em 28/03. Se houver também parcela vencida, vale a suspensão **mais próxima**. Com a verificação no Asaas indisponível, a suspensão é adiada (falha de comunicação ≠ dívida). A liberação/suspensão manual da administração continua valendo.
- **Preservação:** contrato, parcelas, valores, pagamentos, dívida e histórico não são alterados. As cobranças que o Asaas **removeu junto** com a assinatura **continuam devidas** (`PAYMENT_DELETED` com interrupção aberta não cancela a parcela; se ele chegou um instante antes, a parcela é restabelecida).
- **Avisos diários ao cliente:** um por dia de regularização (dias 0 a 7) com a data final e a data de suspensão, chave `regul:{interrupção}:{dia}` (UNIQUE por assinatura+chave: reprocessar webhook, reavaliar ou rodar a rotina de novo não duplica); no último dia o título avisa "suspende amanhã". Um aviso de suspensão ao fim (uma vez) e avisos à plataforma (início e suspensão, uma vez cada). Operadores da loja **não** recebem esses avisos (só o administrador da loja); os avisos da plataforma nunca aparecem para o cliente.
- **Regulariza** quando um **pagamento de parcela do contrato é confirmado** pelo Asaas (webhook ou conciliação) — dentro do prazo ou depois da suspensão (o acesso volta pela avaliação, com aviso de reativação) — ou quando a conciliação vê a assinatura **ativa de novo**. `REGULARIZADA` é estado final.
- **Rotina diária independente do navegador:** `npm run licenca:rotina` (`services/licenca/rotina.service.ts`) reavalia as assinaturas, cria o aviso do dia, aplica a suspensão do prazo vencido, repete a verificação do limite do Plano A e reprocessa eventos com erro. É idempotente (pode rodar várias vezes) e cada etapa é isolada. **Agendar** em produção (ex.: serviço Cron do Railway `0 11 * * *`, 08:00 em São Paulo): sem agendamento, a avaliação continua acontecendo quando alguém abre a aplicação ou chega um webhook, mas não há suspensão "sozinha". O agendamento **não foi configurado** (nada foi publicado).
- **Como o cliente regulariza:** (a) pagando a parcela em aberto pelo **link da fatura**, quando existir; (b) pelo botão **"Regularizar com cartão no Asaas"** da tela Assinatura (só administrador da loja), que abre o **Checkout de regularização** (seção abaixo); (c) falando com o suporte. **Não existe troca de cartão por API** (o cartão nunca passa pelo nosso servidor).

### Vínculo Checkout → assinatura → contrato (por `checkoutSession`) e histórico das assinaturas do Asaas

**Comprovado no Sandbox (Checkouts pagos em 29/11/2026):** a assinatura e a cobrança criadas pelo Checkout trazem o campo **`checkoutSession` = id do Checkout**, e o **`externalReference` vem NULO** (só aparece no evento `CHECKOUT_CREATED`). Por isso:

- **O vínculo usa o `checkoutSession`.** O id do Checkout é gravado em `licenca_checkouts.asaas_checkout_id` **antes** de o link ir ao cliente. Quando o Asaas cria a assinatura (`SUBSCRIPTION_CREATED` ou o 1º evento de cobrança, em qualquer ordem), consultamos `GET /subscriptions/{id}` e ligamos pela sessão. `externalReference` é só informação auxiliar: **nunca é requisito**.
- **Sem `checkoutSession` (nem referência nossa) nada é associado** — nem por CPF, valor ou horário. O evento fica em `ERRO` (pendente), é reprocessado pela rotina (`reprocessarEventosComErro`, até 20 tentativas) e a conciliação pela API tenta de novo. Assinatura com `checkoutSession` de **outro** Checkout é "não é nossa" (ignorada).
- **Histórico (`contrato_assinaturas_asaas`):** todas as assinaturas do Asaas que um contrato já teve (`VIVA` ou `SUBSTITUIDA`, origem `CONTRATACAO` | `REGULARIZACAO` | `DIRETA` | `LEGADO`), com o Checkout, o cliente e, ao substituir, os ids das cobranças remotas que ela tinha. **No máximo uma `VIVA` por contrato** (índice parcial no banco: duas recorrências cobrando o mesmo contrato são impossíveis). `contratos.asaas_subscription_id` continua sendo a assinatura viva.
- **Idempotência:** eventos duplicados, simultâneos e fora de ordem não criam contrato, parcela, assinatura nem histórico em duplicidade (trava no banco + UNIQUE no id da assinatura do Asaas).

### Cliente do Asaas: sem duplicação e sem vazar entre organizações

**Comprovado:** `customerData` cria um cliente **novo** a cada Checkout, mesmo com o CPF repetido; `customer` (id) reaproveita o cadastro, **desde que ele já tenha telefone e endereço completos**, e é **exclusivo** com `customerData`. A conta do Asaas é uma só e atende várias organizações, então **o documento (CPF/CNPJ) sozinho nunca autoriza usar um cadastro**: quem soubesse documento e nome de outra organização poderia usar o cadastro dela e ver telefone e endereço pré-preenchidos no Checkout. Regra (`lib/licenca/cliente-asaas.ts` + `services/licenca/cliente-asaas.service.ts`, só leitura no Asaas):

- **Só se reaproveita um cadastro que o NOSSO banco já ligou a ESTA organização** (`assinaturas.asaas_customer_id`, `licenca_checkouts.asaas_customer_id` ou `contrato_assinaturas_asaas.asaas_customer_id`), **único**, **não ligado também a outra organização**, com documento e nome conferindo e dados completos ⇒ o Checkout usa `customer`. Com vínculo nosso, a busca por documento nem é feita.
- **Bloqueia (o Checkout não é criado, e o caso vai para análise manual):** cadastro ligado que não serve (incompleto, nome/documento diferente); mais de um cadastro ligado; cadastro ligado também a **outra** organização (compartilhado); **sem vínculo nosso e existe cadastro com o documento no Asaas** (um ou vários, inclusive de outra organização); consulta indisponível ou inconclusiva (nada é criado e a nova tentativa é liberada).
- **Cria pelo `customerData`** somente quando não há vínculo nosso **e** não existe nenhum cadastro vivo com o documento.
- A mensagem ao usuário é **sempre a mesma e genérica** ("não foi possível confirmar com segurança o seu cadastro de cobrança… fale com o suporte"): não revela se o cadastro é de outra organização. O motivo exato fica só no registro interno (`licenca_checkouts.motivo` e histórico `CHECKOUT_CLIENTE_BLOQUEADO`).
- **Consequência operacional:** um cliente que já exista no Asaas **sem** vínculo no nosso banco (por exemplo, cadastrado à mão) é bloqueado e precisa do suporte. O sistema **nunca cria, completa, corrige nem apaga cadastros do Asaas** para resolver isso; os cadastros de teste do Sandbox (`cus_000010177371` e os dois dos Checkouts pagos) não são alterados.

### Ciclo de vida do Checkout: cancelamento, troca de plano, expiração, pagamento tardio e pendências de conciliação
Medido no Sandbox em 01/12/2026 (`evidencias/checkout-cancelamento-sandbox-2026-12-01/`): `POST /checkouts/{id}/cancel` devolve **200 com `status: CANCELED`** num Checkout ativo, **400 `invalid_action`** ("não está ativo") num Checkout já cancelado **ou** já pago (sem distinguir), **404** para id desconhecido; não existe `GET` do Checkout. Não foi comprovado o que o cliente vê na página depois do cancelamento nem se uma sessão já aberta no navegador ainda aceitaria pagamento (precisa de navegador).
- **Cancelamento seguro** (`cancelarCheckoutAberto`): só marca `CANCELADO` com 200 `CANCELED`; 200 `EXPIRED` → `EXPIRADO`; 400 `invalid_action` → `ABANDONADO` (a sessão não aceita mais pagamento; o desfecho real vem pelos eventos); 200 `PAID` → intenção `PAGO` e erro ao cliente (não é cancelamento); 200 `ACTIVE`, 404 ou outro erro → a intenção **continua como estava** e a troca fica indisponível; rede, timeout, 429, 5xx ou resposta sem status → `INCERTO` (bloqueia a substituição até expirar).
- **Troca de plano**: a tela pede confirmação, encerra o pagamento atual e só depois deixa escolher o novo plano; o servidor só cria a nova intenção depois do encerramento confirmado (índice parcial e trava inalterados). Nunca há duas sessões potencialmente pagáveis para a mesma contratação.
- **Expiração sem webhook**: `ABERTO`/`INCERTO` com o prazo (60 min) vencido há mais de 1 min vira `EXPIRADO` sozinho (o `CHECKOUT_EXPIRED` que chegar depois é inofensivo); nenhuma chamada de cancelamento é feita numa sessão vencida; a tela nunca oferece o link vencido e mostra a data/hora de expiração em horário de Brasília.
- **Pagamento tardio** (`CHECKOUT_PAID` ou assinatura de Checkout nosso): a intenção original é achada por identificador confiável (`checkoutSession`/referência), nunca por CPF, valor ou horário. Sem contrato vigente e dentro de 3 dias, o contrato nasce da intenção original (aceite preservado); a sessão aberta que sobrar é encerrada. `CHECKOUT_PAID` de intenção antiga com outra em andamento não fere o índice nem derruba o processamento: vira pendência.
- **Pendência de conciliação** (`pendencias_conciliacao` + `pendencias_conciliacao_historico`): ocorrência que envolve dinheiro e não vira contrato sozinha — assinatura de Checkout nosso com **contrato vigente**, **fora da janela de 3 dias**, **valor/ciclo divergente**, Checkout antigo **pago depois de substituído**, ou `CHECKOUT_PAID` **sem assinatura/cobrança por 60 min** (`LICENCA_PAGO_SEM_CONTRATO_MIN`, 1 a 10080). Idempotente (chave única), nada é descartado. O sistema **não estorna, não cancela, não cobra, não cria contrato e não libera acesso**: o administrador da plataforma inicia a análise e registra decisão + justificativa (mín. 10 caracteres) no painel `/plataforma`; o banco recusa encerrar sem isso e o histórico é só de acréscimo. Pendências de pagamento sem contrato impedem **nova contratação** enquanto abertas (evita cobrança em duplicidade); o cliente só vê "pagamento em análise pelo suporte", sem acusação de inadimplência nem detalhes do Asaas.
- Intenção `PAGO` sem contrato após o prazo → `PENDENTE_CONCILIACAO` (libera o índice de "em andamento", mas ainda recebe a assinatura se ela chegar).

### Checkout de regularização (nova recorrência do MESMO contrato)

`iniciarCheckoutRegularizacao` (`services/licenca/regularizacao-checkout.service.ts`; ação `regularizarRecorrenciaAction`, só administrador da loja, funciona com a assinatura suspensa):

- **Só existe** com uma interrupção **aberta** da assinatura viva do contrato (contrato não cancelado/encerrado, sem cancelamento pedido). **Não cria contrato, assinatura nossa nem parcela e não exige novo aceite.**
- **Cliente:** o cliente do Asaas **já ligado** à assinatura, por `customer` (nunca `customerData`), depois de conferir que o cadastro continua servindo; se não servir, interrompe com mensagem clara.
- **Valor e datas decididos no servidor:** valor do contrato; 1ª cobrança **hoje** (o Asaas recusa data passada, comprovado); no **Plano A** o `endDate` fecha na **última parcela que falta** (`parcelas em aberto − 1` meses depois de hoje; nunca além das 12); **Plano B** continua sem fim. A multa de rompimento **não é cobrada** aqui (segue manual).
- **Ligação:** quando o Asaas cria a assinatura (identificada pelo `checkoutSession`), `vincularRegularizacao` troca a recorrência **viva** do contrato: a anterior fica `SUBSTITUIDA` no histórico com os ids das cobranças remotas mortas; as parcelas **mantêm número, valor e vencimento original** (só perdem o id da cobrança remota morta). Recusa (revisão manual, registrada **uma vez**) se o cliente da assinatura for outro, o valor/ciclo divergir, o contrato foi cancelado ou a interrupção do Checkout já não é a da assinatura viva.
- **Cobranças da recorrência nova** quitam as parcelas **devidas em ordem** (2ª, 3ª…), sem criar parcela além das 12 do Plano A e **sem alterar o vencimento original**. O limite esperado da recorrência (Plano A) passa a ser o que falta.
- **Nada libera acesso por conta própria:** criar o Checkout, `CHECKOUT_PAID` e até a criação da assinatura **não regularizam**. Só a cobrança **CONFIRMED/RECEIVED** com o valor esperado quita a parcela, regulariza a interrupção e devolve o acesso (inclusive depois da suspensão). Sem pagamento, **os 7 dias seguem valendo** (suspensão no 8º dia) e contrato, parcelas e dívida ficam preservados.
- **Eco tardio** de `SUBSCRIPTION_DELETED` da assinatura anterior (já substituída) é ignorado: não reabre interrupção.

### Dados de cobrança do cliente (Checkout)

O Checkout do Asaas **recusa** (HTTP 400, comprovado no Sandbox) um `customerData` sem telefone e endereço. Antes de ler o contrato o cliente informa: nome ou razão social, CPF/CNPJ, e-mail, **telefone com DDD**, **CEP, rua, número (ou S/N), bairro, cidade e estado** (complemento opcional). O CEP preenche rua, bairro, cidade e estado (consulta pública ViaCEP; só o CEP sai do servidor), tudo editável; se a consulta falhar, o preenchimento manual segue.
**Tudo é validado no servidor** (`lib/licenca/dados-cobranca.ts`; nada é inventado ou preenchido sozinho) no preview, no aceite e de novo ao criar o Checkout. Os dados ficam gravados **com o aceite** (colunas `contratante_*`, parte da evidência **imutável**: o trigger do banco recusa alterá-las) e atualizam o cadastro da organização; o texto, a versão e o hash do contrato **não mudam**. Aceite sem esses dados (anterior à regra) não serve para o Checkout: o cliente refaz a etapa e aceita de novo. Um aceite com **outro** endereço nunca reaproveita o anterior. O `customerData` enviado usa só os campos comprovados no Sandbox (`phone`, `address`, `addressNumber`, `complement`, `postalCode`, `province`; o Asaas deriva a cidade do CEP); `"S/N"` no número **não foi testado** no Asaas. Nenhum dado de cartão é coletado, trafegado ou guardado.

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

### Controle administrativo de multas e restituições (`/plataforma`)

O sistema só **registra e acompanha** o que a SYSGC decide e executa **manualmente, fora dele**. Nada cobra, estorna, chama o Asaas ou envia mensagem.
**Calculado ≠ decidido ≠ executado**: cada etapa tem estado, valor, data e responsável próprios. Serviço: `services/licenca/financeiro-admin.service.ts`;
ações (só administrador da plataforma, responsável = sessão): `lib/plataforma/financeiro-actions.ts`; tela: `components/plataforma/FinanceiroPlataforma.tsx`.

- **Multa** (`multas_cancelamento`, uma por assinatura): nasce **PENDENTE** no pedido de rescisão antecipada, com o valor calculado (20%), a data e as parcelas consideradas.
  A aprovação do cancelamento grava o **valor final** (recalculado com a data efetiva), a data e o responsável. Só então aceita **recebimento** (valor + data + responsável +
  comprovante opcional; cada recebimento é uma linha em `multa_recebimentos`, com chave de idempotência) ou **perdão** (justificativa ≥ 10 caracteres, data, responsável).
  **Recebimento parcial** é suportado: o saldo é `final − recebido − perdoado` e a multa só vira **RECEBIDA** quando a soma fecha o valor final. Estados: `PENDENTE`, `RECEBIDA`,
  `PERDOADA` (perdoa o saldo restante, mesmo após recebimento parcial) e `SEM_VALOR` (valor final zero). Multa zero não gera registro. Nunca é considerada recebida por ter sido calculada.
- **Restituição** (`restituicoes`): origens `DESCONTINUACAO` (calculada pela regra integral, aberta por ação explícita), `ARREPENDIMENTO` (aberta no pedido do cliente, com o total já pago) e `OUTRO`
  (manual, limitada ao total pago ainda não coberto por outra restituição, com chave de idempotência). Estados `PENDENTE → APROVADA → EXECUTADA`, ou `CANCELADA`. Guarda valor calculado,
  aprovado e **efetivamente restituído**, datas e responsável de cada ação, justificativa, observações e referência do comprovante. Aprovar menos que o calculado exige justificativa;
  **não executa sem valor, data e responsável**; **execução duplicada é recusada** (inclusive simultânea); no máximo uma restituição viva por assinatura para cada origem legal.
- **Histórico e auditoria:** toda operação grava, **na mesma transação**, uma linha em `financeiro_historico` (estado anterior/novo, valores anteriores/novos, ator, justificativa) e um evento
  `FINANCEIRO_ACAO` em `auditoria_plataforma`. Histórico e recebimentos são somente de acréscimo; multas e restituições **nunca são apagadas** e, depois de um estado final
  (`RECEBIDA`, `PERDOADA`, `SEM_VALOR`, `EXECUTADA`, `CANCELADA`), **não mudam mais** — garantido por gatilhos e CHECKs no banco, além do serviço.
- **Concorrência:** a linha da multa/restituição (ou a assinatura) é travada com `FOR UPDATE` antes de ler o estado; cliques repetidos usam chave de idempotência.
- **Confirmação explícita:** o servidor exige `confirmar === true` em toda ação financeira; a tela só habilita o botão com a caixa marcada e dados coerentes.
- **Direito de arrependimento — PENDENTE DE VALIDAÇÃO JURÍDICA:** o prazo de 7 dias continua contado da **data da contratação** (comportamento preservado; texto do contrato v1 não mudou). O marco legal pode
  ser outro (disponibilização/recebimento do serviço, conforme a modalidade). O ponto único de troca é `marcoDoArrependimento` em `lib/contrato/regras.ts` (`MARCO_ARREPENDIMENTO`). Cada pedido registra as **datas
  disponíveis para análise** (contratação, aceite, criação da assinatura, primeiro pagamento, solicitação) no histórico e na restituição, e a tela da SYSGC sinaliza a pendência. O arrependimento **nunca gera multa**
  e a incerteza jurídica nunca gera cobrança.

### Diferença entre inadimplência, cortesia e cancelamento contratual

| | O que é | Efeito no contrato | Efeito na dívida | Efeito no acesso |
|---|---|---|---|---|
| Inadimplência / falha de cartão | parcela vencida e não paga | nenhum (segue vigente) | permanece | liberado por 7 dias; depois suspenso |
| Cortesia | prazo adicional concedido pela plataforma | nenhum | permanece (não quita) | adia (ou restabelece por prazo) a suspensão |
| Cancelamento contratual | pedido pendente antes dos 12 meses (multa de 20% calculada, cobrança manual); Plano B sem multa depois | só o tratamento da SYSGC encerra/interrompe cobranças futuras | parcelas vencidas continuam dívida | segue até o fim do período pago |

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
  Só têm `licenca: "isento"` as ações da tela Assinatura; só `/assinatura` (e o redirecionamento antigo `/assinatura/plataforma`) e `/suporte` usam `permitirSuspensa`. A administração da plataforma não depende de licença nenhuma.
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
| `CONTRATACAO_REAL_ATIVA` | ausente/qualquer valor ≠ `true` = FECHADO | portão de novos checkouts reais (produção); independente de `LICENCIAMENTO_ATIVO`; no Sandbox não se aplica |
| `ADESAO_OBRIGATORIA_ATIVA` | ausente/≠ `true` = DESLIGADA | adesão obrigatória (5 dias, cortesia, suspensão); em produção exige `CONTRATACAO_REAL_ATIVA=true`; ver `ADESAO_OBRIGATORIA.md` |
| `ASAAS_AMBIENTE` | `sandbox` (padrão) ou `production` | homologação: sandbox · produção: `production` |
| `ASAAS_API_KEY` | chave da API (segredo) | sandbox: chave de sandbox · produção: chave de produção |
| `ASAAS_WEBHOOK_TOKEN` | token do webhook, 32–255 caracteres (segredo; não pode ser a API key) | ambos |
| `LICENCA_PAGO_SEM_CONTRATO_MIN` | opcional: minutos de espera pela assinatura depois do `CHECKOUT_PAID` antes de abrir a pendência de conciliação (1 a 10080; padrão 60) | ambos |
| `PLATAFORMA_ADMIN_EMAILS` | e-mails (vírgula) autorizados a administrar a **plataforma** — segunda barreira: o e-mail também precisa ser de um administrador ativo da plataforma (tabela própria). Sem a variável, ninguém acessa | ambos |

## O que depende de configuração de conta no Asaas

1. Conta **sandbox** (sandbox.asaas.com) e chave de API de sandbox; depois conta de produção e chave própria.
2. Criar o webhook (painel → Integrações → Webhooks, ou `POST /v3/webhooks`) apontando para `https://<domínio>/api/webhooks/asaas`, com
   `authToken` = valor de `ASAAS_WEBHOOK_TOKEN`, os eventos acima e envio sequencial.
3. Definir `APP_URL`/e-mail de cobrança no cliente (o e-mail de cobrança é opcional).
4. Conferir se a conta Asaas está habilitada para as formas de pagamento desejadas (PIX/boleto/cartão).

> **Sandbox:** roteiro de validação, auditoria da documentação do Asaas, variáveis e webhook local em [`SANDBOX_ASAAS.md`](SANDBOX_ASAAS.md). A integração **não está homologada**.

## Operação: rotina diária, monitoramento e recuperação (implementado no código; AGENDAMENTO em produção NÃO configurado)
**Rotina** (`npm run licenca:rotina` → `services/licenca/rotina.service.ts`; idempotente, pode rodar várias vezes por dia; cada etapa é isolada). Etapas:
1. reprocessa eventos do Asaas em `ERRO` (até 20 tentativas) **e** eventos `RECEBIDO` parados há mais de 10 min (o processo morreu antes de processar);
2. resolve Checkouts: expira os vencidos sem depender do `CHECKOUT_EXPIRED` e abre a pendência de conciliação dos `CHECKOUT_PAID` sem assinatura/cobrança (`LICENCA_PAGO_SEM_CONTRATO_MIN`, padrão 60);
3. repete a verificação do limite de 12 cobranças do Plano A ainda não confirmada;
4. aplica o prazo de regularização de 7 dias da recorrência interrompida;
5. reavalia todas as assinaturas vigentes (vencimentos, tolerância de 7 dias, suspensão no 8º dia, avisos, pagamento pendente, encerramento do Plano A e a carência de 10 dias dele);
6. **monitora**: conta as pendências de conciliação em aberto (alerta a partir de 3 dias parada), eventos que esgotaram as 20 tentativas e a **fila de webhook do Asaas** (`GET /v3/webhooks`: interrompida ou desabilitada).
Saída: resumo em JSON com `alertas` (pedem atenção humana) e `erros`. **Código de saída 1** quando há `erros` — inclusive os problemas CRÍTICOS: fila do Asaas interrompida e evento que esgotou as tentativas —, para o agendador sinalizar falha. Cada execução também grava uma linha de log estruturada.

**Agendamento futuro no Railway (não feito):** criar um serviço **Cron** no mesmo projeto, com o mesmo repositório e as mesmas variáveis do serviço web (`DATABASE_URL`, `ASAAS_*`, `APP_URL`), comando `npm run licenca:rotina` e uma expressão como `0 11 * * *` (UTC; 08:00 em São Paulo); considerar uma segunda execução de manhã/tarde (a rotina é idempotente). Configurar o alerta de falha de execução do cron. Nada disso foi criado nem executado em produção.

**Logs estruturados** (`lib/licenca/log.ts`): uma linha JSON por ocorrência (`modulo: "licenca"`, `evento`, nível), com os campos de correlação `intencaoId`, `checkoutId`, `subscriptionId`, `paymentId`, `eventoId` (id do evento do Asaas), `pendenciaId`, `organizacaoId`. Lista fechada de campos: nunca segredos, tokens, documentos, e-mails, telefones, endereços ou dados de cartão. Eventos principais: `webhook_asaas_processado`, `pendencia_conciliacao_aberta`, `checkout_encerrado`, `rotina_diaria`. Em testes fica em silêncio (`LICENCA_LOG=1` liga).

**Webhook do Asaas — o que a documentação diz e como o sistema se comporta** (referências abaixo): qualquer resposta que não seja 2xx é falha e entra no ciclo de reenvio; após **15 falhas consecutivas a fila é interrompida** e os eventos ficam guardados por **14 dias**; a reativação é feita no painel do Asaas ou pela API depois de corrigir o endpoint. O endpoint responde 200 para o que ficou gravado (processado, ignorado, duplicado ou com erro registrado), 401 sem o token, 400 para corpo sem `id`/`event` válidos e 5xx se não conseguiu gravar. A rotina avisa quando a fila foi interrompida. Campos novos no payload são tolerados.

**Referências oficiais consultadas** (lidas em 01/12/2026): [Checkout — cancelar](https://docs.asaas.com/reference/cancelar-um-checkout) · [FAQ do Checkout](https://docs.asaas.com/docs/asaas-checkout-faq) · [Eventos do Checkout](https://docs.asaas.com/docs/eventos-para-checkout) · [Sobre os webhooks](https://docs.asaas.com/docs/sobre-os-webhooks) · [Tipos de envio](https://docs.asaas.com/docs/tipos-de-envio) · [Fila pausada](https://docs.asaas.com/docs/fila-pausada) · [Penalização de filas](https://docs.asaas.com/docs/penaliza%C3%A7%C3%A3o-de-filas) · [Eventos de assinaturas](https://docs.asaas.com/docs/eventos-para-assinaturas) · [Eventos de cobranças](https://docs.asaas.com/docs/webhook-para-cobrancas) · [Cobrança via cartão](https://docs.asaas.com/docs/cobrancas-via-cartao-de-credito) · [Cartões de teste](https://docs.asaas.com/docs/testando-pagamento-com-cart%C3%A3o-de-cr%C3%A9dito).

**Limitações conhecidas (não bloqueiam a incorporação à branch principal):**
- O cancelamento de Checkout foi medido no Sandbox; **não** foi comprovado, por falta de navegador, o que o cliente vê depois de cancelar nem se uma sessão já aberta ainda aceitaria pagamento (`evidencias/checkout-cancelamento-sandbox-2026-12-01/`). O sistema não depende disso: pagamento posterior vira pendência.
- Toda assinatura/cobrança desconhecida que chega enquanto existir uma intenção sem contrato dispara uma consulta ao Asaas para saber de que Checkout ela é (conta dedicada ao licenciamento; custo baixo). Se a conta passar a ter outras cobranças, avaliar um cache.
- Um corpo de webhook sem `id` ou `event` válidos recebe 400 e, repetido 15 vezes, interrompe a fila: a documentação diz que campos novos são tolerados e o código os tolera, mas um evento do Asaas sem `id` não é tratável.
- O redelivery real do Asaas, a recusa de cartão em renovação e a tela após cancelamento seguem não comprovados em ambiente real.

> **Roteiro de publicação** (ordem, backup, Cron, Asaas de produção, rollback do código e do banco): [`PUBLICACAO_LICENCIAMENTO.md`](PUBLICACAO_LICENCIAMENTO.md).

## Checklist antes de ativar em produção (nada disto foi feito)

1. ~~Definir preços~~ **Definidos** (ANUAL R$ 309,90 × 12; MENSAL R$ 299,90 contínuo; sem taxa de adesão): falta só **cadastrá-los no painel** após a publicação (`PUBLICACAO_LICENCIAMENTO.md`, seção 8).
2. Revisar o **texto das condições contratuais** (`components/assinatura/formatacao.ts`; hoje é texto-base) e as regras de **cancelamento antecipado do anual** e de **multa/saldo** (nada é calculado automaticamente).
3. Validar comercialmente a **tolerância de 7 dias** (já implementada para os dois planos) e a **carência de 10 dias após o fim do contrato do Plano A**.
   Decidir como o cliente **trocará o cartão** (hoje só pelo link da fatura do Asaas; a troca pela API exigiria o cartão passar pelo servidor) e validar no **sandbox** o comportamento de cartão recusado (tentativas, status, notificações do Asaas).
   **Antes de produção, também:** agendar `npm run licenca:rotina` (cron diário) e fazer um **teste controlado** que comprove que o Asaas não gera a 13ª cobrança do Plano A (a proteção de `maxPayments` está implementada, mas a garantia não está comprovada).
4. Configurar `ASAAS_*`, `PLATAFORMA_ADMIN_EMAILS` e o webhook; testar tudo no **sandbox** (confirmar pagamento, forçar vencimento — ações de sandbox do Asaas).
5. Backup lógico de produção antes do deploy (a migration é aditiva e só cria tabelas novas e os 2 planos sem preço).
6. Publicar **com `LICENCIAMENTO_ATIVO` desligado**; contratar o cliente real; só então ligar o bloqueio. **Reversão:** remover/trocar `LICENCIAMENTO_ATIVO` e reiniciar — o acesso volta imediatamente, sem perda de dados.

## Notificações

Dentro do sistema, com **dois destinos** (`licenca_notificacoes.destino`):

- **Cliente** (faixa no topo + lista na tela Assinatura): pagamento pendente no vencimento; **falha de pagamento** (cobrança automática não aprovada: parcela, vencimento,
  valor, tolerância de 7 dias, data exata da suspensão e orientação para atualizar o cartão/pagar a fatura); segundo aviso durante a tolerância (com a data); suspensão;
  cortesia concedida (nova data); renovação (30/15/7 dias); pagamento confirmado; renovação confirmada; reativação (a mensagem diz se foi por **pagamento** ou por **cortesia**); cancelamento.
- **Administração da plataforma** (painel `/plataforma`, "Avisos para a administração"): inadimplência (empresa, parcela, vencimento, valor, motivo, dias de
  tolerância transcorridos e se há cortesia vigente) e suspensão. O cliente **nunca** vê (nem marca como lidos) os avisos da plataforma.

Cada notificação nasce **uma única vez** (UNIQUE `assinatura_id + chave`, com chave por cobrança/concessão; o aviso diário da regularização usa interrupção + dia civil): eventos de webhook repetidos ou reavaliações não duplicam.
**E-mail e outros canais externos: não implementados nesta versão** — todas ficam com `email_status = NAO_CONFIGURADO` (o sistema nunca registra um envio que não
aconteceu). Hoje a plataforma só é avisada **dentro do sistema**: ninguém é avisado se não abrir a área.

## Administração da plataforma

`/plataforma` (login em `/plataforma/login`): só para um **administrador da plataforma** ativo, com sessão própria e e-mail em `PLATAFORMA_ADMIN_EMAILS`. É uma identidade **independente** dos usuários das conveniências (ver "Identidade da plataforma (SYSGC)" em `AUTENTICACAO.md`): o administrador da loja, mesmo logado, não passa — não libera nem suspende a própria assinatura. O endereço antigo `/assinatura/plataforma` só redireciona para `/plataforma`. O painel mostra apenas dados de licenciamento: **nenhum dado de vendas, estoque ou caixa**.
Clientes e assinaturas, **inadimplência e cortesia** (quatro marcos de data, histórico de cada concessão com quem concedeu), avisos para a administração,
planos/preços, eventos do Asaas (reprocessar), auditoria (`licenca_historico`, somente de acréscimo), conciliar, suspender/liberar (justificativa ≥ 10 caracteres),
aprovar cancelamento de contrato anual.

## Modelo de dados (resumo)

`contrato_aceites` (prova do aceite, somente de acréscimo, hash conferido pelo PostgreSQL) liga checkout → contrato → assinatura; ver `CONTRATO.md`.

`organizacoes` (cliente/tenant) · `planos` · `assinaturas` · `contratos` (ciclo 1 = contratação, 2+ = renovações; snapshot de valor) ·
`cobrancas` (uma por mensalidade; UNIQUE por contrato+parcela e por id do Asaas) · `eventos_asaas` (webhook bruto, idempotente) ·
`contrato_assinaturas_asaas` (assinaturas do Asaas de cada contrato: uma `VIVA` + as `SUBSTITUIDA`) · `licenca_historico` (auditoria imutável) · `licenca_cortesias` (concessões de cortesia, imutável) · `licenca_notificacoes` · `licenca_interrupcoes` (recorrência interrompida e prazo de 7 dias, somente de acréscimo) · `contratos.limite_asaas_*` (limite de 12 do Plano A no Asaas). Garantias no banco: no máximo 1 assinatura vigente por organização,
no máximo 12 cobranças em contrato anual, 1 contrato por ciclo, ação manual sempre com justificativa e autor, histórico só de acréscimo.
O sistema atual é de **uma loja por implantação**: tudo é escopado por `organizacao_id` e a organização da instalação é a mais antiga (pronto para multi-cliente, mas a interface do cliente enxerga só a da instalação).
