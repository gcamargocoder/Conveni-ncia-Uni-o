# Publicação e ativação do licenciamento — roteiro operacional

Roteiro único para publicar e ativar o licenciamento **depois da autorização expressa do responsável**. Nada aqui foi executado em produção.
Os comandos são para o **Git Bash** (Windows) e foram escritos a partir do que já funcionou nos backups anteriores; as partes novas
(decodificação do Base64, `pg_restore --list` via Docker, rollback) foram testadas localmente em 02/12/2026. Passos marcados **[TEMPO]**
ou **[EXTERNO]** não podem ser comprovados antes (seção 11).

Valores que **não** ficam neste arquivo (repositório público): ID do projeto e do ambiente do Railway, chaves e tokens. Use `<PROJETO>` e
`<AMBIENTE>` (Railway → projeto → Settings → copiar IDs) e `<SERVICO_WEB>` (nome do serviço do app; o do banco é `Postgres`).

## 0. Premissas verificadas
- `main` = `58bdb06` (PR #5). O PR #6 (`feat/licenciamento-conciliacao-rotina`, 4 commits) está em linha reta sobre ela: merge sem conflito.
  Os arquivos novos deste roteiro e do rollback (`prisma/rollback/…down.sql`) só entram na `main` se forem commitados no PR #6 **antes** do merge.
- Há um gatilho do Railway só na `main`, sem CI: merge = deploy imediato. Só existem dois serviços (app e Postgres).
- `npm start` = `prisma migrate deploy && next start`. Produção tem **20** migrations; a nova é a 21ª (`20260119000000_pendencias_conciliacao`, aditiva).
- `LICENCIAMENTO_ATIVO` está ausente em produção, os planos não têm preço e não há administrador da plataforma: publicar **não muda** a loja.
- Testes já executados sobre este código: integração 725/725, unitários 1461/1461, `tsc` e build limpos; migration aplicada com sucesso sobre uma
  cópia restaurada de um backup real (PG 18.6); rotina e conciliação executadas contra o Sandbox real.

**Sequência (cada etapa só com autorização expressa; `LICENCIAMENTO_ATIVO` por último):**
1. Backup novo e validação (seção 3) → 2. merge do PR #6 (seção 4) → 3. conferir a migration 21 (seção 4) → 4. criar o Cron `0 11 * * *` UTC = 08:00 São Paulo (seção 5) →
5. Asaas de produção e webhook sequencial (seção 6) → 6. administrador SYSGC (seção 7) → 7. cadastrar os preços R$ 309,90 / R$ 299,90 (seção 8) → 8. contratação real controlada (seção 9) →
9. conferir parcelas, eventos e pendências (seção 9) → 10. ativar `LICENCIAMENTO_ATIVO=true` somente ao final (seção 9).

## 1. Decisões comerciais já definidas e pendências humanas
**Definido pelo responsável (definitivo; não está mais pendente):**

| Plano | Valor | Cobrança | Em centavos (painel/banco) |
|---|---:|---|---:|
| **ANUAL** (Plano A) | **R$ 309,90 por mês** | 12 cobranças mensais; o contrato e a assinatura encerram após a 12ª (total **R$ 3.718,80**) | `30990` |
| **MENSAL** (Plano B) | **R$ 299,90 por mês** | recorrência contínua, sem encerramento automático | `29990` |

**Não existe taxa de adesão nem de implantação** e nenhuma cobrança inicial é somada aos planos (o campo `planos.adesao_centavos` fica vazio/`NULL`; o código nunca o cobra). Duração e cancelamento já implementados não mudam.
Os valores **não ficam no código nem em seed**: são cadastrados pelo painel SYSGC depois da publicação (seção 8). Teste que trava a conversão e os cálculos: `lib/licenca/__tests__/precos-comerciais.test.ts`.

**Ainda dependem de decisão ou autorização humana:**

| Pendência | Impacto se faltar |
|---|---|
| Marcar "política de tolerância validada" (7 dias de tolerância, carência de 10 dias após o fim do Plano A) ao definir os preços | Sem confirmar, o painel exibe "política NÃO validada" (não bloqueia a contratação) |
| **Janela de 15 minutos** (`JANELA_CONFIRMACAO_INICIAL_MS`, `lib/licenca/notificacoes.ts`): só adia o aviso "pagamento pendente" da 1ª cobrança do Checkout; **provisória, não é regra comercial aprovada**. Confirmar ou trocar o valor (troca = alteração de código) | Sem decisão continua 15 min; nada é suprimido, só adiado |
| **Revisão jurídica** (lista no código `PENDENCIAS_REVISAO_JURIDICA`, `lib/contrato/versoes/v1.ts`): texto integral (consumidor/LGPD); razão social, CNPJ e endereço da SYSGC; horário/SLA/canal de suporte; prazos de restituição e de exportação de dados; cessão/venda/mudança de CNPJ; marco do direito de arrependimento (hoje a data da contratação) | O contrato v1 contém "a definir"; mudar o texto exige criar a **v2** (a v1 é imutável e tem o hash fixado em teste) |
| Autorização de produção para cada etapa das seções 3 a 10 | — |
| Dados do **administrador da plataforma**: e-mail (já reservado a esse fim em decisões anteriores; não pode ser e-mail de usuário de loja nem de outro administrador), nome e uma senha de 14+ caracteres digitada por quem for usar | Sem administrador não há painel `/plataforma` |

## 2. Pré-requisitos locais
- Railway CLI autenticada (`railway whoami`), Docker Desktop ligado, pasta de backups fora do OneDrive (`C:\Users\ativa\Backups-ConvUniao`).
- Todos os `railway ssh` abaixo usam projeto/ambiente/serviço explícitos: funcionam de qualquer pasta, **sem** `railway link` e sem tocar a pasta oficial.
- Nunca habilitar o TCP Proxy público do Postgres. Nunca restaurar sobre produção.

## 3. Backup do PostgreSQL (imediatamente antes do merge)
O backup de 01/12 **não** vale. Rode tudo na mesma janela, sem outros deploys no meio.
```bash
export MSYS_NO_PATHCONV=1
P=<PROJETO>; E=<AMBIENTE>
TS=$(date -u +%Y%m%dT%H%M%SZ); DIR=/c/Users/ativa/Backups-ConvUniao; DEST=$DIR/railway-prod-$TS.dump
[ -e "$DEST" ] && { echo "JÁ EXISTE"; exit 1; }
SC=$(mktemp -d); echo "$TS"
# 1) dump no servidor (socket local; unset evita a senha desatualizada do ambiente) + SHA + Base64 numa saída só
timeout 240 railway ssh -p $P -e $E -s Postgres -- "unset PGHOST PGPASSWORD; F=/tmp/conv-$TS.dump; date -u +INICIO=%FT%TZ; pg_dump -h /var/run/postgresql -U postgres -d railway -Fc -f \$F && echo DUMP_OK; ls -l \$F | awk '{print \"TAMANHO_ORIGEM=\"\$5}'; sha256sum \$F | awk '{print \"SHA_ORIGEM=\"\$1}'; echo B64_INICIO; base64 -w0 \$F; echo; echo B64_FIM" > $SC/remoto.txt 2>&1
grep -E 'INICIO=|DUMP_OK|TAMANHO_ORIGEM|SHA_ORIGEM' $SC/remoto.txt
# 2) decodifica para o destino
sed -n '/^B64_INICIO$/,/^B64_FIM$/p' $SC/remoto.txt | sed '1d;$d' | tr -d '\r\n' | base64 -d > "$DEST"
# 3) integridade: tamanho e SHA-256 iguais à origem
echo "local : $(stat -c %s "$DEST") $(sha256sum "$DEST" | cut -c1-64)"
grep -E 'TAMANHO_ORIGEM|SHA_ORIGEM' $SC/remoto.txt
# 4) conteúdo: pg_restore --list com a MESMA versão major do servidor (18; o 16 recusa)
docker run --rm -v "$(cygpath -w "$DIR")":/b:ro postgres:18 pg_restore --list /b/railway-prod-$TS.dump > $SC/lista.txt 2> $SC/lista.err
echo "pg_restore exit=$? erro_bytes=$(wc -c < $SC/lista.err) TABLE_DATA=$(grep -c 'TABLE DATA' $SC/lista.txt)"
# 5) só depois de conferir tudo: apagar o arquivo temporário do servidor
timeout 90 railway ssh -p $P -e $E -s Postgres -- "rm -f /tmp/conv-$TS.dump; ls /tmp/conv-$TS.dump 2>&1 | head -1"
```
**Critérios de sucesso (todos):** `DUMP_OK`; tamanho e SHA-256 locais **idênticos** aos de origem; `pg_restore exit=0` com `erro_bytes=0`;
`TABLE_DATA=43` (a produção atual tem 43 tabelas de dados antes da migration; se for maior, conferir se alguém aplicou algo). Qualquer divergência: **parar**.
Registrar tamanho e SHA-256 num arquivo `.info` ao lado do dump. Recomendado (cerca de 5 min): restaurar numa instância PG 18 descartável, em rede Docker `--internal`,
sem portas e sem volume, com `pg_restore --exit-on-error`, e conferir 43 tabelas e 20 migrations.

## 4. Merge e deploy
1. Confirmar que `LICENCIAMENTO_ATIVO` **não** existe nas variáveis do serviço web (Railway → serviço → Variables).
2. Mergear o PR #6 na `main` (só com autorização). O Railway constrói e roda `npm start`.
3. **Critério de sucesso do deploy:** status `SUCCESS` e, nos *Deploy Logs*, a migration `20260119000000_pendencias_conciliacao` listada como aplicada
   (`The following migration(s) have been applied` ou `Applying migration …`), a frase `All migrations have been successfully applied` e depois `Ready`. Falha de migration: o app não sobe e o deploy anterior continua servindo
   (cada migration roda em transação). Nesse caso: seção 10.
4. Conferência direta no banco (somente leitura):
```bash
railway ssh -p $P -e $E -s Postgres -- "unset PGHOST PGPASSWORD; psql -h /var/run/postgresql -U postgres -d railway -tAc \"select count(*), max(migration_name) from _prisma_migrations where finished_at is not null; select count(*) from pendencias_conciliacao; select count(*) from licenca_checkouts\""
```
   Esperado: `21|20260119000000_pendencias_conciliacao`, `0`, `0`.
5. Conferir que a loja continua normal (login e uma tela de venda) e que `/plataforma/login` abre.

## 5. Rotina diária (Cron) — `npm run licenca:rotina`
**Fuso:** o Railway avalia o Cron em **UTC** (documentação oficial, docs.railway.com/cron-jobs). Não usa o horário de Brasília. `0 11 * * *` = **11:00 UTC = 08:00 em
São Paulo** (UTC−3; o Brasil não tem horário de verão desde 2019). Execução pode atrasar alguns minutos; as execuções precisam distar **≥ 5 min**; se uma execução
ainda estiver rodando quando a próxima for devida, o Railway **pula** a nova. A rotina calcula "o dia" no fuso de São Paulo (`lib/utils/fuso.ts`), então às 11:00 UTC o dia é o do calendário local.

Configuração (só com autorização; painel do Railway):
1. Projeto → **New → GitHub Repo** → o mesmo repositório (novo serviço, p.ex. `licenca-rotina`). Sem domínio público.
2. Settings → **Custom Start Command**: `npm run licenca:rotina` (**nunca** `npm start`: subiria o servidor e rodaria migrations). Diretório: raiz do repositório (padrão).
3. Settings → **Cron Schedule**: `0 11 * * *`.
4. Variables (usar referência ao serviço web quando possível): `DATABASE_URL` (a mesma URL **interna** do app), `ASAAS_AMBIENTE=production`, `ASAAS_API_KEY`, `APP_URL`,
   e `LICENCA_PAGO_SEM_CONTRATO_MIN` somente se for definida no web (os dois precisam ter o mesmo valor). O token do webhook **não** é lido pela rotina.
5. Notificações: Railway → Project Settings → Notifications → e-mail para falha de deploy/execução.
**Comportamento:** a rotina termina com **código 0** (ok) ou **1** (erro: falha em qualquer etapa — p.ex. migration ausente —, evento do Asaas que esgotou as
tentativas, webhook interrompido/desabilitado no Asaas). `ALERTA:` no log (p.ex. pendência de conciliação parada há ≥ 3 dias) não derruba a execução. Logs: uma linha JSON por
ocorrência (`modulo:"licenca"`, evento `rotina_diaria`, `resultado:"OK"|"COM_ERROS"`), sem dados pessoais nem segredos, filtráveis em *Deploy Logs*.
**Execução repetida:** é idempotente (comprovado: a conciliação repetida contra o Sandbox real não alterou nenhuma linha; teste de integração "rodar de novo não repete nada").
**Critérios de sucesso:** primeira execução (disparo manual do Cron no painel ou aguardar 11:00 UTC) termina `Completed` e o log traz `"evento":"rotina_diaria"` com `"resultado":"OK"`,
`"erros":[]`. Dia seguinte: nova linha `OK`. **Limite do que foi provado:** o código de saída 1 foi comprovado localmente (migration ausente ⇒ exit 1, `COM_ERROS`); a entrega do
alerta do Railway **não** pode ser provada sem uma falha real — conferir que a notificação está ativa e tratar o primeiro aviso como teste.

## 6. Asaas de produção
Só com autorização. **Nunca** reutilizar credenciais do Sandbox: o código recusa (chave `$aact_hmlg_…` com `ASAAS_AMBIENTE=production` desliga a integração; a de produção começa com `$aact_prod_`).
1. Conta de produção habilitada para **cartão de crédito recorrente** e para o **Checkout**; gerar a chave de API (nunca em chat, e-mail ou arquivo versionado).
2. Variáveis no serviço **web** e no **Cron** (valores só no Railway):

| Variável | Valor | Onde |
|---|---|---|
| `ASAAS_AMBIENTE` | `production` | web + Cron |
| `ASAAS_API_KEY` | chave de produção (`$aact_prod_…`) | web + Cron |
| `ASAAS_WEBHOOK_TOKEN` | 32–255 caracteres, sem espaços, **diferente** da chave (`openssl rand -base64 36`); sem ele o webhook responde 503 | web |
| `APP_URL` | `https://conveniencia-uniao.up.railway.app` (ou o domínio próprio definitivo) | web + Cron |
| `PLATAFORMA_ADMIN_EMAILS` | e-mail(s) do(s) administrador(es) da plataforma, separados por vírgula | web |
| `LICENCIAMENTO_ATIVO` | **não criar agora** (seção 9). Só o texto exato `true` liga o bloqueio; ausente ou qualquer outro valor (`TRUE`, `1`, vazio) mantém desligado | web |
3. **Webhook** (Asaas → Integrações → Webhooks → novo; alternativa: `POST /v3/webhooks` com `name`, `url`, `email`, `enabled:true`, `interrupted:false`, `apiVersion:3`, `authToken`, `sendType:"SEQUENTIALLY"`, `events`):
   URL `https://<domínio>/api/webhooks/asaas`; **autenticação** `authToken` = valor de `ASAAS_WEBHOOK_TOKEN` (o Asaas o envia no cabeçalho `asaas-access-token`); **envio sequencial**; fila ativa; e-mail de aviso de falha do responsável.
   Eventos (habilitar todos): `CHECKOUT_CREATED`, `CHECKOUT_PAID`, `CHECKOUT_CANCELED`, `CHECKOUT_EXPIRED`; `SUBSCRIPTION_CREATED`, `SUBSCRIPTION_DELETED`, `SUBSCRIPTION_INACTIVATED`;
   `PAYMENT_CREATED`, `PAYMENT_UPDATED`, `PAYMENT_AUTHORIZED`, `PAYMENT_CONFIRMED`, `PAYMENT_RECEIVED`, `PAYMENT_OVERDUE`, `PAYMENT_CREDIT_CARD_CAPTURE_REFUSED`,
   `PAYMENT_REPROVED_BY_RISK_ANALYSIS`, `PAYMENT_AWAITING_RISK_ANALYSIS`, `PAYMENT_APPROVED_BY_RISK_ANALYSIS`, `PAYMENT_DELETED`, `PAYMENT_RESTORED`, `PAYMENT_REFUNDED`,
   `PAYMENT_CHARGEBACK_REQUESTED`, `PAYMENT_RECEIVED_IN_CASH_UNDONE` (o mínimo do `LICENCIAMENTO.md` são 18 desses; evento extra é tolerado: 200 e registrado).
4. **Como o sistema trata o webhook:** token conferido em tempo constante **antes** de ler o corpo (sem token configurado: 503; token errado: 401; corpo > 1 MB ou JSON/`id`/`event` inválido: 400);
   o evento é gravado antes de processar (UNIQUE no id do Asaas), então **repetição/redelivery** devolve 200 `duplicado` sem alterar nada (comprovado no Sandbox para `PAYMENT_CONFIRMED` e
   `CHECKOUT_PAID`, com repetição local); eventos fora de ordem são tratados pela data do evento; evento com erro fica em `ERRO` e a rotina o reprocessa (até 20 tentativas).
   O retorno do navegador **nunca** libera acesso: só cobrança `CONFIRMED`/`RECEIVED` com valor igual ao contratado.
5. **Diagnóstico** (somente leitura, `railway ssh -s Postgres`, mesmo prefixo da seção 4):
   - eventos por situação: `select tipo, status, count(*) from eventos_asaas group by 1,2 order by 3 desc;` (atenção a `ERRO`);
   - pendências abertas: `select tipo, situacao, count(*) from pendencias_conciliacao group by 1,2;` (também no painel `/plataforma` → Pendências);
   - no Asaas: Integrações → **Logs de Webhooks** (entregas e reenvios) e fila: após **15 falhas consecutivas a fila é interrompida** e os eventos ficam guardados 14 dias; reative no painel depois de corrigir a causa. A rotina avisa (exit 1) se a fila estiver interrompida.

## 7. Administrador da plataforma (SYSGC)
Pré-condição: `PLATAFORMA_ADMIN_EMAILS` já contém o e-mail e o deploy foi refeito com a variável. O script exige **terminal interativo** (senha oculta, 14+ caracteres, confirmação), não aceita senha por variável nem argumento
e recusa se já existir administrador ativo. Rode em **terminal próprio** (não por este assistente, para a senha não passar por ele):
```bash
railway ssh -p <PROJETO> -e <AMBIENTE> -s <SERVICO_WEB>
# dentro do contêiner do app (DATABASE_URL interna já está no ambiente):
npm run plataforma:criar -- --email <EMAIL> --nome "<NOME>"
```
O script imprime `Banco de destino: <host>:<porta>/<banco>` antes de pedir a senha: conferir que é o banco de produção. **Sucesso:** `Administrador da plataforma <EMAIL> criado.` e login em
`https://<domínio>/plataforma/login`. Esquecimento de senha: o mesmo comando com `--recuperar` (revoga as sessões).

## 8. Preços (cadastro depois da publicação; só com autorização de produção)
Em `/plataforma` → Planos, entrando como administrador. Um plano de cada vez; **Adesão fica em branco**; a justificativa tem ≥ 10 caracteres; "política de tolerância validada" só se o responsável a tiver aprovado:

| Plano | Campo Valor (R$) | Campo Adesão | Justificativa sugerida |
|---|---|---|---|
| `ANUAL` | `309,90` | **vazio** | `Preço definido pelo responsável: 12 mensalidades de R$ 309,90` |
| `MENSAL` | `299,90` | **vazio** | `Preço definido pelo responsável: mensalidade contínua de R$ 299,90` |

O painel converte para centavos (`30990` e `29990`), grava o plano com auditoria (`PLANO_ALTERADO` em `licenca_historico`) e os contratos já feitos guardam o valor do momento. Conferir o **ANUAL primeiro** e não inverter.
O Checkout enviado ao Asaas usa 1 item com esse valor, ciclo `MONTHLY`; no ANUAL o `endDate` é o vencimento da 12ª mensalidade e no MENSAL não há `endDate`; não há item de adesão. O contrato e a tela da loja exibem "Valor da mensalidade/ R$ 309,90 / mês" e "R$ 299,90 / mês".
**Sucesso:** o painel mostra "Atual: R$ 309,90" no ANUAL e "Atual: R$ 299,90" no MENSAL, a adesão aparece em branco, e a tela Assinatura da loja oferece os dois planos com esses valores. Na contratação real (seção 9) o Checkout do Asaas mostra o mesmo valor e a assinatura criada tem o mesmo valor e 12 cobranças previstas no ANUAL.

## 9. Contratação controlada, validação e ativação
Com `LICENCIAMENTO_ATIVO` ausente (nada bloqueia a loja):
1. A organização real contrata um plano pela tela Assinatura (aceite eletrônico → Checkout hospedado → cartão). **Esta cobrança é real.** Acompanhar com o responsável presente.
2. Conferir, na ordem: Asaas *Logs de Webhooks* com 200 para `CHECKOUT_CREATED`, `CHECKOUT_PAID`, `SUBSCRIPTION_CREATED`, `PAYMENT_CREATED`, `PAYMENT_CONFIRMED`; no painel `/plataforma` a assinatura `ATIVA`, a parcela 1 `CONFIRMADA`,
   **0 pendências**; consultas da seção 6.5 sem `ERRO`.
   **Valores:** no Asaas (assinatura e cobranças) e no painel, ANUAL = R$ 309,90 com 12 parcelas previstas e `endDate` na 12ª, MENSAL = R$ 299,90 sem `endDate`, sem nenhuma cobrança de adesão; o valor de cada parcela no painel é igual ao da cobrança no Asaas.
3. Rodar a rotina uma vez (disparo manual do Cron): `resultado:"OK"`.
4. Só então, com autorização, criar `LICENCIAMENTO_ATIVO=true` no serviço web e reiniciar. **Critério:** a organização com assinatura ativa continua entrando normalmente; uma sem licença vê a tela de regularização.
**Reversão imediata:** remover `LICENCIAMENTO_ATIVO` (ou trocar o valor) e reiniciar: o acesso volta na hora, sem perda de dados.

## 10. Rollback
- **Só o código** (caso comum): Railway → Deployments → redeploy do deploy anterior. Não mexe no banco: a migration é aditiva e o código antigo ignora as tabelas novas. Fazer isso também se o deploy novo subir com defeito.
- **Banco** (raro): `psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f prisma/rollback/20260119000000_pendencias_conciliacao.down.sql`, de dentro do contêiner do app ou do Postgres.
  Roda numa transação, **recusa** se existirem pendências, histórico ou checkouts em `PENDENTE_CONCILIACAO` (não apaga registro de dinheiro), restaura o `CHECK` anterior e remove a migration de `_prisma_migrations` (pode ser reaplicada).
  Testado em 02/12/2026 numa cópia: sem dados passou e a reaplicação funcionou; com uma pendência recusou e nada mudou.
- **Último recurso:** restaurar o backup da seção 3 (perde tudo o que entrou depois); restaurar **num banco novo**, validar contagens e só então apontar `DATABASE_URL`; nunca sobre o banco em uso.
- Cancelamento de assinatura no Asaas e devoluções de dinheiro são **manuais**; o rollback não os desfaz.

## 11. Validações que dependem de tempo ou de operação externa (nada foi fabricado)
| Item | Estado | Como comprovar | Condição |
|---|---|---|---|
| **13ª cobrança do Plano A** (o Asaas não deve gerar) | **Não comprovado.** O Sandbox não avança o relógio; o limite é imposto por `endDate` no Asaas, trigger no banco e conciliação (cancela a assinatura remota se o Asaas listar mais que o contrato) | Em produção, no 12º mês: após a 12ª cobrança, `GET /subscriptions/{id}/payments` deve listar 12 e a assinatura sair de `ACTIVE`; a rotina/conciliação registra `EXCEDENTE_CANCELADO` se houver a 13ª | **[TEMPO]** 12 meses após a primeira contratação anual real |
| **Recusa de cartão numa renovação** | Só testes automatizados; no Checkout inicial a recusa **não gera evento** (comprovado no Sandbox) | Quando uma cobrança recorrente real for recusada: esperar `PAYMENT_CREDIT_CARD_CAPTURE_REFUSED`, conferir a parcela `RECUSADA`, a notificação `FALHA_PAGAMENTO` e a tolerância de 7 dias | **[TEMPO]** primeira renovação com recusa (ou cartão de recusa do Sandbox numa assinatura Sandbox na data de renovação) |
| **Tela do cliente após cancelar o Checkout** | API medida (cancelar ativo: 200 `CANCELED`; não ativo: 400 `invalid_action`); o que o cliente vê **não** foi visto (sem navegador autenticado no Asaas) | No Sandbox: criar o Checkout pela tela, abrir o link em outra aba, cancelar pela tela Assinatura, **recarregar** o link e tentar pagar com o cartão de teste de aprovação; anotar a mensagem. Pagamento que ainda passar vira pendência (o sistema já trata) | **[EXTERNO]** pessoa com navegador, banco local de teste e chave do Sandbox |
| **Redelivery real do webhook** | Idempotência provada com repetição **local** (mesmo id: 200 `duplicado`); entrega repetida pelo Asaas **não** foi observada | No Sandbox: webhook apontando para endpoint acessível, forçar falha (p.ex. responder 500 numa tentativa), conferir o reenvio nos *Logs de Webhooks* e que o evento repetido vira `duplicado` sem duplicar nada | **[EXTERNO]** endpoint público (túnel **só com autorização**, expondo apenas `POST /api/webhooks/asaas`) ou produção após a ativação |
