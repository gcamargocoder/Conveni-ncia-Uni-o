"use client";

import { useState, useTransition } from "react";
import { Download } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { Card } from "@/components/ui/Card";
import { Input } from "@/components/ui/Input";
import { useToast } from "@/components/ui/ToastProvider";
import { LeituraContrato } from "@/components/contrato/LeituraContrato";
import { baixarArquivoBase64 } from "@/components/contrato/baixar";
import { Alert } from "@/components/ui/Alert";
import { MENSAGEM_CONTRATACAO_FECHADA } from "@/lib/licenca/config";
import { contratarPlanoAction } from "@/lib/licenca/actions";
import { aceitarContratoAction, baixarPreviaContratoAction, prepararContratoAction, salvarPreCadastroAction } from "@/lib/licenca/contrato-actions";
import type { PreviaContrato } from "@/services/licenca/aceite.service";
import type { PainelAssinatura as Painel } from "@/services/licenca/painel.service";
import { reais } from "./formatacao";
import { COBRANCA_VAZIA, DadosCobrancaForm, errosDaTela, type ValoresCobranca } from "./DadosCobrancaForm";
import { enderecoEmUmaLinha } from "@/lib/licenca/dados-cobranca";

/**
 * Contratação com CONTRATO. Fluxo: 1) escolher o plano e preencher os DADOS DE COBRANÇA (telefone e endereço, com consulta de CEP);
 * 2) ler o contrato integral; 3) marcar a caixa
 * (SEMPRE desmarcada ao abrir) e aceitar; 4) só então o servidor libera o Checkout. Ler, baixar a prévia ou voltar NÃO é
 * aceitar. O texto, o plano e o valor vêm do servidor; o navegador só devolve o hash do que foi exibido.
 */
export function FluxoContrato({ painel, ehAdmin }: { painel: Painel; ehAdmin: boolean }) {
  const { mostrar } = useToast();
  const [pendente, iniciar] = useTransition();
  const [plano, setPlano] = useState<"ANUAL" | "MENSAL" | null>(null);
  const [cobranca, setCobranca] = useState<ValoresCobranca>({ ...COBRANCA_VAZIA, nome: painel.organizacao?.nome ?? "", ...(painel.preCadastro?.dados ?? {}) });
  const [tentou, setTentou] = useState(false);
  const [contrato, setContrato] = useState<PreviaContrato | null>(null);
  const [aceite, setAceite] = useState(false);

  const dados = () => ({ planoCodigo: plano ?? "", ...cobranca, complemento: cobranca.complemento || undefined });

  function salvarPreCadastro() {
    iniciar(async () => {
      const r = await salvarPreCadastroAction({ ...cobranca, complemento: cobranca.complemento || undefined });
      if (!r.sucesso) return mostrar("danger", r.erro ?? "Não foi possível salvar o pré-cadastro.");
      mostrar("success", r.preCadastro?.completo ? "Pré-cadastro completo e salvo. Você já pode ler o contrato." : "Pré-cadastro salvo. Você pode continuar depois.");
    });
  }

  function lerContrato() {
    if (!plano) return;
    // Sem todos os dados obrigatórios não há contrato a ler (o servidor valida de novo, e é ele que vale).
    if (Object.keys(errosDaTela(cobranca)).length > 0) {
      setTentou(true);
      return mostrar("danger", "Preencha todos os dados de cobrança obrigatórios.");
    }
    iniciar(async () => {
      const r = await prepararContratoAction(dados());
      if (!r.sucesso || !r.contrato) return mostrar("danger", r.erro ?? "Não foi possível carregar o contrato.");
      setAceite(false); // a caixa começa SEMPRE desmarcada
      setContrato(r.contrato);
    });
  }

  function voltar() {
    setContrato(null);
    setAceite(false);
  }

  function baixarPrevia() {
    iniciar(async () => {
      const r = await baixarPreviaContratoAction(dados());
      if (!r.sucesso || !r.arquivo) return mostrar("danger", r.erro ?? "Não foi possível gerar o PDF.");
      baixarArquivoBase64(r.arquivo);
    });
  }

  function aceitarEContratar() {
    if (!plano || !contrato || !aceite) return;
    iniciar(async () => {
      // 1) registra o ACEITE no servidor (sem isso nada continua); 2) só depois o servidor cria o Checkout
      const a = await aceitarContratoAction({ ...dados(), versao: contrato.versao, hash: contrato.sha256, aceite: true });
      if (!a.sucesso || !a.aceiteId) return mostrar("danger", a.erro ?? "Não foi possível registrar o aceite do contrato.");
      const r = await contratarPlanoAction({ planoCodigo: plano, aceiteId: a.aceiteId });
      if (!r.sucesso || !r.checkoutUrl) return mostrar("danger", r.erro ?? "Não foi possível iniciar a contratação.");
      // Vai para o Checkout HOSPEDADO do Asaas: o cartão é digitado lá, nunca aqui.
      if (!r.checkoutUrl.startsWith("https://")) return mostrar("danger", "Link de pagamento inválido.");
      window.location.assign(r.checkoutUrl);
    });
  }

  const planoEscolhido = painel.planos.find((p) => p.codigo === plano) ?? null;

  if (contrato && plano && planoEscolhido) {
    return <EtapaContrato contrato={contrato} aceite={aceite} pendente={pendente} onAceite={setAceite} onBaixar={baixarPrevia} onVoltar={voltar} onProsseguir={aceitarEContratar} contratacaoAberta={painel.contratacaoAberta} />;
  }

  return (
    <Card className="flex flex-col gap-4">
      <h2 className="text-sm font-semibold text-slate-700">Escolha seu plano</h2>
      <div className="grid gap-3 sm:grid-cols-2" role="group" aria-label="Planos disponíveis">
        {painel.planos.map((p) => (
          <button
            key={p.codigo}
            type="button"
            disabled={!p.disponivel || !ehAdmin}
            aria-pressed={plano === p.codigo}
            onClick={() => setPlano(p.codigo)}
            className={`text-left rounded-2xl border p-4 transition-colors disabled:opacity-60 ${plano === p.codigo ? "border-brand-700 ring-2 ring-brand-200 bg-sky-50" : "border-slate-200 bg-white hover:border-brand-600"}`}
          >
            <p className="font-semibold text-slate-900">{p.nome}</p>
            <p className="text-sm text-slate-500">{p.descricao}</p>
            <p className="mt-2 text-lg font-bold tabular-nums">{p.valorCentavos === null ? "Valor a definir" : `${reais(p.valorCentavos)} / mês`}</p>
            {p.valorCentavos === null && <p className="text-xs text-warning-700">Indisponível até o valor ser definido. Fale com o suporte.</p>}
          </button>
        ))}
      </div>
      {plano && ehAdmin && (
        <div className="flex flex-col gap-3">
          <DadosCobrancaForm valores={cobranca} onChange={setCobranca} desabilitado={pendente} mostrarErros={tentou} />
          <Button variante="secondary" disabled={pendente} onClick={salvarPreCadastro} data-testid="botao-salvar-precadastro">
            Salvar pré-cadastro e continuar depois
          </Button>
          <Button disabled={pendente} carregando={pendente} onClick={lerContrato} data-testid="botao-ler-contrato">
            Ler o contrato
          </Button>
          <p className="text-xs text-slate-500">Na próxima etapa você lê o contrato completo e confirma o aceite. Só depois disso o pagamento é liberado.</p>
        </div>
      )}
    </Card>
  );
}

/** O botão de prosseguir só habilita com a caixa MARCADA e sem operação em andamento. */
export const podeProsseguir = (aceite: boolean, pendente: boolean): boolean => aceite === true && !pendente;

/**
 * Etapa de leitura e aceite (apresentação pura, testável sem navegador): contrato integral, download da prévia, caixa de
 * confirmação e botão de prosseguir. A caixa é um campo CONTROLADO que o pai inicia desmarcado.
 */
export function EtapaContrato(p: {
  contrato: PreviaContrato;
  aceite: boolean;
  pendente: boolean;
  onAceite: (v: boolean) => void;
  onBaixar: () => void;
  onVoltar: () => void;
  onProsseguir: () => void;
  /** false = contratação real fechada: o contrato continua legível, mas não se prossegue ao pagamento. */
  contratacaoAberta?: boolean;
}) {
  const aberta = p.contratacaoAberta !== false;
  const { contrato } = p;
  return (
    <Card className="flex flex-col gap-4" data-testid="etapa-contrato">
      <div>
        <h2 className="text-sm font-semibold text-slate-700">Contrato</h2>
        <p className="mt-1 text-base font-semibold text-slate-900" data-testid="resumo-contratacao">
          {contrato.plano.nome} — {reais(contrato.plano.valorMensalCentavos)} / mês
        </p>
        <p className="text-xs text-slate-500">Leia o contrato completo abaixo. Só depois de marcar a confirmação é possível continuar para o pagamento.</p>
        {contrato.dadosCobranca && (
          <p className="mt-2 rounded-xl bg-slate-50 p-3 text-xs text-slate-600" data-testid="resumo-dados-cobranca">
            <strong>Dados de cobrança que serão registrados com o seu aceite:</strong> {contrato.dadosCobranca.nome} · documento {contrato.dadosCobranca.documento} · {contrato.dadosCobranca.email} · telefone {contrato.dadosCobranca.telefone} · {enderecoEmUmaLinha(contrato.dadosCobranca)}.
          </p>
        )}
      </div>
      <LeituraContrato contrato={contrato} />
      <div className="flex flex-wrap gap-2">
        <Button variante="secondary" tamanho="sm" type="button" onClick={p.onBaixar} disabled={p.pendente}>
          <Download className="w-4 h-4" aria-hidden="true" /> Baixar este contrato (PDF)
        </Button>
        <Button variante="ghost" tamanho="sm" type="button" onClick={p.onVoltar} disabled={p.pendente}>
          Voltar e alterar dados ou plano
        </Button>
      </div>
      <label className="flex items-start gap-2 text-sm rounded-xl border border-slate-200 bg-slate-50 p-3">
        <input type="checkbox" checked={p.aceite} onChange={(e) => p.onAceite(e.target.checked)} className="mt-0.5 w-5 h-5 shrink-0" data-testid="aceite-contrato" />
        <span>{contrato.checkboxTexto}</span>
      </label>
      {!aberta && (
        <Alert variante="info" titulo="Contratação ainda não aberta" data-testid="contratacao-fechada">
          {MENSAGEM_CONTRATACAO_FECHADA}
        </Alert>
      )}
      <Button disabled={!aberta || !podeProsseguir(p.aceite, p.pendente)} carregando={p.pendente} onClick={p.onProsseguir} data-testid="botao-prosseguir">
        Aceitar o contrato e ir para o pagamento seguro (Asaas)
      </Button>
      <p className="text-xs text-slate-500">Seu aceite é registrado, com a versão e uma cópia exata deste texto, antes de qualquer cobrança. Você será levado ao ambiente de pagamento do Asaas, onde digita os dados do cartão: nós não vemos nem guardamos o número do cartão.</p>
    </Card>
  );
}
