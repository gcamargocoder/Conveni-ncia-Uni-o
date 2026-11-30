# Contrato eletrônico de licenciamento (SYSGC)

> **Versão operacional em elaboração.** O texto ainda precisa de revisão por advogado especializado em Direito do Consumidor e
> em proteção de dados antes da publicação comercial. Ele **não** é um documento juridicamente certificado e o sistema nunca o
> apresenta como tal. Nada foi enviado, publicado ou implantado.

## Fluxo (o cliente só contrata depois de aceitar)

1. O administrador da loja abre **Assinatura**, vê os dois planos e seus valores e escolhe um.
2. Preenche os **dados de cobrança** (nome/razão social, CPF/CNPJ, e-mail, telefone, CEP, rua, número ou S/N, bairro, cidade e estado; complemento opcional; o CEP preenche o endereço, tudo editável). **Ler o contrato** (botão) chama o servidor, que valida TODOS os dados, busca o preço
   do plano **no banco** e monta o texto integral (`prepararContratoAction`). Nada é gravado nessa etapa.
3. A tela mostra o contrato **inteiro** numa área de leitura (versão, data, hash), permite **baixar a prévia em PDF** e traz a
   caixa de confirmação **desmarcada**. Sem marcar a caixa o botão de prosseguir fica desabilitado.
4. Ao confirmar, `aceitarContratoAction` **no servidor** recalcula o contrato, compara com o hash que a tela exibiu (se plano,
   valor, data ou dados mudaram, recusa) e grava o aceite em `contrato_aceites`.
5. Só então `contratarPlanoAction({ planoCodigo, aceiteId })` pede o Checkout. O serviço valida o aceite **antes** de chamar o
   Asaas e o prende ao checkout. Nome, documento e e-mail enviados ao Asaas vêm **do aceite**, não da chamada.

**Não é aceite:** abrir ou baixar o contrato, clicar em continuar, voltar do Checkout (`?checkout=sucesso`), o retorno do
Checkout ou um pagamento sem evidência. O contrato e a assinatura só nascem pelos eventos do Asaas (`SUBSCRIPTION_CREATED`...),
e o contrato nasce **ligado** ao aceite.

A **renovação** do Plano A (novo contrato de 12 meses) e a criação direta de contrato (`contratarPlano`, uso interno) seguem a
mesma regra: sem `aceiteId` válido nada é criado.

## Fonte canônica e versionamento

| Arquivo | Papel |
|---|---|
| `lib/contrato/versoes/v1.ts` | **Texto da versão 1.0.0** (as 15 cláusulas), separado da apresentação |
| `lib/contrato/montar.ts` | Monta o texto integral a partir do modelo + dados do servidor (função pura) |
| `lib/contrato/index.ts` | Registro das versões e `VERSAO_VIGENTE` |
| `lib/contrato/hash.ts` | SHA-256 do texto (UTF-8), a mesma conta que o PostgreSQL refaz |
| `lib/contrato/regras.ts` | Multa de 20%, descontinuação e reajuste (funções puras, só calculam) |
| `lib/contrato/pdf.ts` | Gerador de PDF próprio, sem dependências |

**Uma versão publicada nunca é editada.** Para mudar qualquer cláusula ou regra: criar `versoes/v2.ts`, registrar em `index.ts` e
trocar `VERSAO_VIGENTE`. Contratos já aceitos continuam com o texto que foi aceito (guardado integralmente no banco); um teste
fixa o hash do texto de referência da v1 e quebra se alguém a alterar. Aceites feitos na versão antiga deixam de servir para
iniciar um Checkout novo (é preciso reler e aceitar a versão vigente), mas permanecem como prova.

## Prova do aceite (`contrato_aceites`)

Somente acréscimo. Cada linha guarda: organização, finalidade (contratação/renovação), usuário que aceitou (id, nome, e-mail),
contratante (nome, documento, e-mail) e **dados de cobrança** (telefone, CEP, rua, número, complemento, bairro, cidade, UF — parte da evidência imutável; o texto, a versão e o hash do contrato não mudam por causa deles; nulos nos aceites antigos), plano, valor mensal, condições comerciais vigentes (12 meses, parcelas, tolerância de 7 dias,
multa de 20%, preço fixo, aviso de 60 dias, âncora), versão, **texto integral exato**, **SHA-256**, caixa marcada (+ o texto da
caixa), data/hora do aceite, **data de referência em America/Sao_Paulo**, IP, navegador e os vínculos (checkout, assinatura,
contrato).

O banco impõe (e os testes provam): o hash precisa **conferir com o texto** (`CHECK` com `sha256()` do PostgreSQL); sem caixa
marcada não existe linha; `DELETE` e qualquer `UPDATE` que mude a prova são recusados por gatilho; os vínculos só podem ser
preenchidos **uma vez**, de vazio para um valor. Cliques repetidos ou simultâneos geram um único aceite (trava transacional com
janela de 1 hora; um aceite antigo nunca é devolvido no lugar de um novo).

Um aceite só vale para **uma** contratação, e só se: pertencer à organização e ao usuário, for do plano certo, da versão vigente,
tiver menos de 1 hora, o valor do plano não tiver mudado e o dia civil da contratação ainda for o mesmo do texto aceito.

## Download

Como o projeto não usa Route Handlers, o PDF sai por **Server Action** (base64) e o navegador monta o arquivo.

- **Cliente** (administrador da loja): lê e baixa a prévia antes do aceite; depois, baixa a **cópia exata aceita** na seção
  "Contratos aceitos" da tela Assinatura (vigente + histórico). Continua disponível com a assinatura **suspensa**.
- **SYSGC** (painel `/plataforma`, sessão própria): lista os contratos de todos os clientes (busca por nome/documento), abre o
  texto exato (com verificação de integridade) e baixa o PDF. Ações em `lib/plataforma/contratos-actions.ts`.

O PDF é gerado **do texto gravado** (não do modelo atual), com cabeçalho e rodapé em todas as páginas (contrato, versão, data,
SHA-256, "Página n de N"). Cabeçalho/rodapé longos quebram em mais de uma linha, nunca são cortados.

## Regras comerciais calculadas (sem cobrar nada)

`lib/contrato/regras.ts` + `services/licenca/calculos-contrato.service.ts` + painel SYSGC ("Demonstrativos de contrato"):

- **Preço fixo do Plano A** nos 12 meses; **reajuste do Plano B** só depois do período inicial, por IPCA positivo, com 30 dias de aviso.
- **Multa de 20%** da rescisão antecipada (**Plano A e Plano B**, antes dos 12 meses): 20% do saldo das mensalidades do período mínimo que vencem **depois** da data efetiva.
  Devolve o demonstrativo parcela a parcela; `cobrancaAutomatica` é sempre `false`. O cliente vê o demonstrativo, marca a ciência e o pedido fica **pendente**
  (a multa é cobrada manualmente pela SYSGC, fora do sistema). O direito de arrependimento (7 dias) é outro pedido e **não tem multa**.
- **Descontinuação pela SYSGC (Cláusula 14, regra definitiva):** dispensa as parcelas futuras, **sem multa e sem indenização**;
  devolve a mensalidade **INTEGRAL** paga por períodos **posteriores** ao encerramento (nunca proporcional por dia); nada se devolve por período já utilizado.
  Exemplo: 6 meses usados e encerramento antes do 7º → o cliente não paga as 6 parcelas restantes, não recebe indenização por
  elas e, se pagou período que não poderá usar, recebe esse valor de volta.
- Cada cálculo fica em `licenca_historico` (`MULTA_CALCULADA`, `DESCONTINUACAO_CALCULADA`, com o administrador responsável).
  Nenhum estorno, restituição ou cobrança é criado e o Asaas não é chamado.

## Pendências (nada foi inventado)

- Revisão jurídica do texto integral (Direito do Consumidor e LGPD) antes da publicação comercial.
- **Cessão contratual, venda da empresa e mudança de CNPJ:** sem cláusula definitiva (a Cláusula 15 declara que a matéria está
  pendente).
- Dados cadastrais da SYSGC (razão social, CNPJ, endereço) — o contrato diz "a confirmar".
- Horário de atendimento, SLA e canal de suporte; prazo operacional de restituição; prazo operacional de exportação de dados.
- **Multa e restituição:** o controle administrativo (recebida/perdoada; pendente/aprovada/executada/cancelada) já existe no painel `/plataforma` (ver `LICENCIAMENTO.md`);
  a cobrança e a devolução continuam **manuais e fora do sistema** — ele só registra. Falta definir prazo e procedimento operacionais.
- **Marco do direito de arrependimento:** hoje é a data da contratação; **pendente de validação jurídica** (pode depender da modalidade e da data de disponibilização do serviço).
- **Descontinuação:** decidido — restituição integral da mensalidade paga por período não disponibilizado, sem proporcional; o período em curso
  no encerramento conta como utilizado e é sinalizado (`emCurso`). Falta o prazo e o procedimento operacional da restituição.
- Valores dos planos: continuam definidos pelo administrador da plataforma; o contrato só reproduz o valor vigente no aceite.
- Caracteres fora do alfabeto latino no nome do contratante não saem fielmente no PDF (limitação da fonte padrão); o texto
  armazenado e exibido continua íntegro.
