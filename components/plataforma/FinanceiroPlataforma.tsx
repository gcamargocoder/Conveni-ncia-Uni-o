"use client";

import { useCallback, useEffect, useState, useTransition } from "react";
import { Landmark } from "lucide-react";
import { Alert } from "@/components/ui/Alert";
import { Button } from "@/components/ui/Button";
import { Card } from "@/components/ui/Card";
import { Input } from "@/components/ui/Input";
import { Modal } from "@/components/ui/Modal";
import { Select } from "@/components/ui/Select";
import { useToast } from "@/components/ui/ToastProvider";
import { dataBr, reais } from "@/components/assinatura/formatacao";
import {
  abrirRestituicaoDescontinuacaoAction,
  abrirRestituicaoManualAction,
  aprovarRestituicaoAction,
  cancelarRestituicaoAction,
  executarRestituicaoAction,
  listarControleFinanceiroAction,
  perdoarMultaAction,
  registrarRecebimentoMultaAction,
} from "@/lib/plataforma/financeiro-actions";
import type { LinhaHistoricoFinanceiro, LinhaMulta, LinhaRestituicao } from "@/services/licenca/financeiro-admin.service";

/** "118,80" | "R$ 1.118,80" | "118.80" → centavos inteiros; qualquer outra coisa → null. Só a tela; o servidor revalida. */
export function paraCentavos(texto: string): number | null {
  const t = texto.replace(/R\$|\s/g, "");
  if (!t) return null;
  const m = /^(\d{1,3}(?:\.\d{3})+|\d+)(?:[,.](\d{1,2}))?$/.exec(t);
  if (!m) return null;
  const inteiro = Number(m[1].replace(/\./g, ""));
  const cent = Number((m[2] ?? "").padEnd(2, "0") || "0");
  const total = inteiro * 100 + cent;
  return Number.isSafeInteger(total) && total > 0 ? total : null;
}

export const ROTULO_ESTADO_MULTA: Record<LinhaMulta["situacao"], string> = {
  PENDENTE_DE_TRATAMENTO: "Pendente — aguarda aprovação do cancelamento",
  AGUARDANDO_RECEBIMENTO: "Pendente — aguardando recebimento",
  RECEBIDA: "Recebida",
  PERDOADA: "Perdoada",
  SEM_VALOR: "Sem valor a cobrar",
};
export const ROTULO_ESTADO_RESTITUICAO: Record<LinhaRestituicao["estado"], string> = { PENDENTE: "Pendente", APROVADA: "Aprovada — falta executar", EXECUTADA: "Executada", CANCELADA: "Cancelada" };
export const ROTULO_ORIGEM: Record<LinhaRestituicao["origem"], string> = { DESCONTINUACAO: "Descontinuação pela SYSGC", ARREPENDIMENTO: "Direito de arrependimento", OUTRO: "Outro motivo" };

type Passo =
  | { tipo: "RECEBER"; multa: LinhaMulta }
  | { tipo: "PERDOAR"; multa: LinhaMulta }
  | { tipo: "APROVAR"; rest: LinhaRestituicao }
  | { tipo: "EXECUTAR"; rest: LinhaRestituicao }
  | { tipo: "CANCELAR"; rest: LinhaRestituicao }
  | { tipo: "ABRIR" };

const novaChave = () => (typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `k-${Date.now()}-${Math.random().toString(36).slice(2)}`);
const hojeIso = () => new Date().toLocaleDateString("sv-SE", { timeZone: "America/Sao_Paulo" });

/**
 * Controle administrativo de multas e restituições (painel SYSGC). Mostra o que foi CALCULADO, o que foi DECIDIDO e o que foi
 * EXECUTADO — sem confundir. Nada é cobrado nem restituído por aqui: o sistema só registra o que a SYSGC fez fora dele, e
 * toda ação financeira pede confirmação explícita. A autorização é do servidor.
 */
export function FinanceiroPlataforma({ assinaturas }: { assinaturas: { assinaturaId: string; organizacao: string; plano: string }[] }) {
  const { mostrar } = useToast();
  const [pendente, iniciar] = useTransition();
  const [multas, setMultas] = useState<LinhaMulta[] | null>(null);
  const [rests, setRests] = useState<LinhaRestituicao[]>([]);
  const [hist, setHist] = useState<LinhaHistoricoFinanceiro[]>([]);
  const [erro, setErro] = useState<string | null>(null);
  const [passo, setPasso] = useState<Passo | null>(null);
  const [chave, setChave] = useState("");
  const [f, setF] = useState({ valor: "", data: "", comprovante: "", obs: "", justificativa: "", confirmar: false, assinaturaId: "", modo: "DESCONTINUACAO", encerramento: "", motivo: "" });
  const [verHistorico, setVerHistorico] = useState<string | null>(null);

  const carregar = useCallback(() => {
    void listarControleFinanceiroAction().then((r) => {
      if (!r.sucesso) return setErro(r.erro ?? "Falha ao carregar o controle financeiro.");
      setMultas(r.multas ?? []);
      setRests(r.restituicoes ?? []);
      setHist(r.historico ?? []);
      setErro(null);
    });
  }, []);
  useEffect(carregar, [carregar]);

  function abrir(p: Passo) {
    setChave(novaChave());
    const padrao = p.tipo === "RECEBER" ? (p.multa.saldoCentavos ?? 0) : p.tipo === "APROVAR" ? p.rest.valorCalculadoCentavos : p.tipo === "EXECUTAR" ? (p.rest.valorAprovadoCentavos ?? 0) : 0;
    setF({ valor: padrao ? (padrao / 100).toFixed(2).replace(".", ",") : "", data: hojeIso(), comprovante: "", obs: "", justificativa: "", confirmar: false, assinaturaId: assinaturas[0]?.assinaturaId ?? "", modo: "DESCONTINUACAO", encerramento: hojeIso(), motivo: "" });
    setPasso(p);
  }

  const valor = paraCentavos(f.valor);
  const validade = passo ? validarPasso(passo, f, valor) : null;

  function confirmar() {
    if (!passo || validade) return;
    iniciar(async () => {
      let r: { sucesso: boolean; erro?: string };
      let ok = "";
      if (passo.tipo === "RECEBER") {
        r = await registrarRecebimentoMultaAction({ multaId: passo.multa.id, valorCentavos: valor!, recebidoEm: f.data, comprovanteRef: f.comprovante, observacao: f.obs, chave, confirmar: true });
        ok = "Recebimento registrado.";
      } else if (passo.tipo === "PERDOAR") {
        r = await perdoarMultaAction({ multaId: passo.multa.id, justificativa: f.justificativa, dataPerdao: f.data, confirmar: true });
        ok = "Perdão registrado.";
      } else if (passo.tipo === "APROVAR") {
        r = await aprovarRestituicaoAction({ id: passo.rest.id, valorAprovadoCentavos: valor!, justificativa: f.justificativa, confirmar: true });
        ok = "Restituição aprovada (nada foi devolvido ainda).";
      } else if (passo.tipo === "EXECUTAR") {
        r = await executarRestituicaoAction({ id: passo.rest.id, valorRestituidoCentavos: valor!, executadaEm: f.data, comprovanteRef: f.comprovante, observacoes: f.obs, confirmar: true });
        ok = "Execução registrada.";
      } else if (passo.tipo === "CANCELAR") {
        r = await cancelarRestituicaoAction({ id: passo.rest.id, justificativa: f.justificativa, confirmar: true });
        ok = "Restituição cancelada.";
      } else if (f.modo === "DESCONTINUACAO") {
        r = await abrirRestituicaoDescontinuacaoAction({ assinaturaId: f.assinaturaId, dataEncerramento: f.encerramento });
        ok = "Restituição da descontinuação aberta (pendente).";
      } else {
        r = await abrirRestituicaoManualAction({ assinaturaId: f.assinaturaId, valorCentavos: valor!, motivo: f.motivo, chave, confirmar: true });
        ok = "Restituição aberta (pendente).";
      }
      if (r.sucesso) {
        mostrar("success", ok);
        setPasso(null);
        carregar();
      } else mostrar("danger", r.erro ?? "Não foi possível registrar.");
    });
  }

  const pendentes = (multas ?? []).filter((m) => m.estado === "PENDENTE").length + rests.filter((r) => r.estado === "PENDENTE" || r.estado === "APROVADA").length;
  const histDe = (id: string) => hist.filter((h) => h.registroId === id);

  return (
    <>
      <Card semPadding className="overflow-x-auto" data-testid="financeiro-plataforma">
        <div className="px-5 pt-4 pb-2 flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-sm font-semibold text-slate-700 flex items-center gap-1.5">
            <Landmark className="w-4 h-4" /> Multas e restituições
          </h2>
          <span className="text-xs text-slate-500" data-testid="financeiro-pendentes">
            {pendentes} operação(ões) pendente(s)
          </span>
        </div>
        <p className="px-5 pb-3 text-xs text-slate-500">
          Controle administrativo: o sistema só <strong>registra</strong> o que a SYSGC faz fora dele. Nada é cobrado, devolvido ou estornado por aqui, e nenhum valor é considerado recebido ou restituído antes do registro confirmado.
        </p>
        {erro && (
          <div className="px-5 pb-3">
            <Alert variante="danger">{erro}</Alert>
          </div>
        )}

        <h3 className="px-5 py-2 text-xs font-semibold uppercase tracking-wide text-slate-500">Multas por cancelamento antecipado</h3>
        <table className="w-full text-sm">
          <thead>
            <tr className="text-left text-xs text-slate-500 border-y border-slate-100">
              <th className="px-5 py-2">Cliente</th>
              <th className="py-2">Calculado</th>
              <th className="py-2">Final (tratamento)</th>
              <th className="py-2">Recebido</th>
              <th className="py-2">Saldo</th>
              <th className="py-2">Situação</th>
              <th className="py-2 pr-5 text-right">Ações</th>
            </tr>
          </thead>
          <tbody>
            {multas && multas.length === 0 && (
              <tr>
                <td className="px-5 py-3 text-slate-500" colSpan={7}>
                  Nenhuma multa registrada.
                </td>
              </tr>
            )}
            {multas?.map((m) => (
              <tr key={m.id} className="border-b border-slate-50 align-top" data-testid="linha-multa">
                <td className="px-5 py-2">
                  <p className="font-semibold">{m.organizacao}</p>
                  <p className="text-xs text-slate-500">
                    Calculada em {dataBr(m.dataCalculo)} sobre {m.parcelas.length} parcela(s): {m.parcelas.map((p) => `nº ${p.numero}`).join(", ")}
                  </p>
                </td>
                <td className="py-2 tabular-nums">{reais(m.valorCalculadoCentavos)}</td>
                <td className="py-2 tabular-nums">{m.valorFinalCentavos === null ? "—" : reais(m.valorFinalCentavos)}</td>
                <td className="py-2 tabular-nums">
                  {reais(m.recebidoCentavos)}
                  {m.recebimentos.map((r) => (
                    <p key={r.id} className="text-xs text-slate-500">
                      {reais(r.valorCentavos)} em {dataBr(r.recebidoEm)} por {r.registradoPor ?? "—"}
                      {r.comprovanteRef ? ` (${r.comprovanteRef})` : ""}
                    </p>
                  ))}
                </td>
                <td className="py-2 tabular-nums">{m.saldoCentavos === null ? "—" : reais(m.saldoCentavos)}</td>
                <td className="py-2" data-testid="situacao-multa">
                  {ROTULO_ESTADO_MULTA[m.situacao]}
                  {m.estado === "PERDOADA" && (
                    <p className="text-xs text-slate-500">
                      {reais(m.perdoadoCentavos)} perdoado(s) em {m.dataPerdao ? dataBr(m.dataPerdao) : "—"} por {m.perdoadaPor ?? "—"}: {m.justificativaPerdao}
                    </p>
                  )}
                  {m.tratadaPor && <p className="text-xs text-slate-500">Tratada por {m.tratadaPor}</p>}
                </td>
                <td className="py-2 pr-5 text-right whitespace-nowrap">
                  {m.situacao === "AGUARDANDO_RECEBIMENTO" && (
                    <>
                      <Button tamanho="sm" variante="secondary" disabled={pendente} onClick={() => abrir({ tipo: "RECEBER", multa: m })}>
                        Registrar recebimento
                      </Button>{" "}
                      <Button tamanho="sm" variante="ghost" disabled={pendente} onClick={() => abrir({ tipo: "PERDOAR", multa: m })}>
                        Perdoar
                      </Button>
                    </>
                  )}
                  <Button tamanho="sm" variante="ghost" onClick={() => setVerHistorico(m.id)}>
                    Histórico
                  </Button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>

        <div className="px-5 pt-5 pb-2 flex flex-wrap items-center justify-between gap-3">
          <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-500">Restituições</h3>
          <Button tamanho="sm" variante="secondary" disabled={pendente || assinaturas.length === 0} onClick={() => abrir({ tipo: "ABRIR" })}>
            Abrir restituição
          </Button>
        </div>
        <table className="w-full text-sm">
          <thead>
            <tr className="text-left text-xs text-slate-500 border-y border-slate-100">
              <th className="px-5 py-2">Cliente / origem</th>
              <th className="py-2">Calculado</th>
              <th className="py-2">Aprovado</th>
              <th className="py-2">Restituído</th>
              <th className="py-2">Situação</th>
              <th className="py-2 pr-5 text-right">Ações</th>
            </tr>
          </thead>
          <tbody>
            {rests.length === 0 && (
              <tr>
                <td className="px-5 py-3 text-slate-500" colSpan={6}>
                  Nenhuma restituição registrada.
                </td>
              </tr>
            )}
            {rests.map((r) => (
              <tr key={r.id} className="border-b border-slate-50 align-top" data-testid="linha-restituicao">
                <td className="px-5 py-2">
                  <p className="font-semibold">{r.organizacao}</p>
                  <p className="text-xs text-slate-500">
                    {ROTULO_ORIGEM[r.origem]} — pedida em {dataBr(r.solicitadaEm.slice(0, 10))}
                  </p>
                  <p className="text-xs text-slate-500">{r.motivo}</p>
                  {r.pendenteValidacaoJuridica && (
                    <p className="text-xs font-semibold text-amber-700" data-testid="validacao-juridica">
                      Prazo do arrependimento: PENDENTE DE VALIDAÇÃO JURÍDICA (hoje conta da data da contratação). Datas para análise: {Object.entries(r.datasParaAnalise ?? {}).map(([k, v]) => `${k}: ${v ?? "—"}`).join("; ")}
                    </p>
                  )}
                </td>
                <td className="py-2 tabular-nums">{reais(r.valorCalculadoCentavos)}</td>
                <td className="py-2 tabular-nums">
                  {r.valorAprovadoCentavos === null ? "—" : reais(r.valorAprovadoCentavos)}
                  {r.aprovadaPor && <p className="text-xs text-slate-500">por {r.aprovadaPor}</p>}
                </td>
                <td className="py-2 tabular-nums">
                  {r.valorRestituidoCentavos === null ? "—" : reais(r.valorRestituidoCentavos)}
                  {r.executadaPor && (
                    <p className="text-xs text-slate-500">
                      em {r.executadaEm ? dataBr(r.executadaEm) : "—"} por {r.executadaPor}
                      {r.comprovanteRef ? ` (${r.comprovanteRef})` : ""}
                    </p>
                  )}
                </td>
                <td className="py-2" data-testid="situacao-restituicao">
                  {ROTULO_ESTADO_RESTITUICAO[r.estado]}
                  {r.canceladaPor && <p className="text-xs text-slate-500">por {r.canceladaPor}: {r.justificativa}</p>}
                </td>
                <td className="py-2 pr-5 text-right whitespace-nowrap">
                  {r.estado === "PENDENTE" && (
                    <Button tamanho="sm" variante="secondary" disabled={pendente} onClick={() => abrir({ tipo: "APROVAR", rest: r })}>
                      Aprovar
                    </Button>
                  )}{" "}
                  {r.estado === "APROVADA" && (
                    <Button tamanho="sm" variante="secondary" disabled={pendente} onClick={() => abrir({ tipo: "EXECUTAR", rest: r })}>
                      Registrar execução
                    </Button>
                  )}{" "}
                  {(r.estado === "PENDENTE" || r.estado === "APROVADA") && (
                    <Button tamanho="sm" variante="ghost" disabled={pendente} onClick={() => abrir({ tipo: "CANCELAR", rest: r })}>
                      Cancelar
                    </Button>
                  )}
                  <Button tamanho="sm" variante="ghost" onClick={() => setVerHistorico(r.id)}>
                    Histórico
                  </Button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>

      <Modal aberto={!!passo} titulo={passo ? tituloDoPasso(passo) : ""} onFechar={() => !pendente && setPasso(null)} bloqueado={pendente} rodape={
        <>
          <Button variante="secondary" tamanho="sm" onClick={() => setPasso(null)} disabled={pendente}>
            Voltar
          </Button>
          <Button tamanho="sm" onClick={confirmar} disabled={pendente || !!validade} data-testid="confirmar-financeiro">
            Confirmar registro
          </Button>
        </>
      }>
        {passo && (
          <div className="flex flex-col gap-3">
            <Alert variante="info">Esta tela apenas REGISTRA o que foi feito fora do sistema. Nada é cobrado nem devolvido por ela.</Alert>
            {passo.tipo === "ABRIR" && (
              <>
                <Select rotulo="Assinatura" value={f.assinaturaId} onChange={(e) => setF({ ...f, assinaturaId: e.target.value })}>
                  {assinaturas.map((a) => (
                    <option key={a.assinaturaId} value={a.assinaturaId}>
                      {a.organizacao} — {a.plano}
                    </option>
                  ))}
                </Select>
                <Select rotulo="Origem" value={f.modo} onChange={(e) => setF({ ...f, modo: e.target.value })}>
                  <option value="DESCONTINUACAO">Descontinuação pela SYSGC (calcula a restituição integral)</option>
                  <option value="OUTRO">Outro motivo justificável</option>
                </Select>
                {f.modo === "DESCONTINUACAO" ? (
                  <Input rotulo="Data do encerramento" type="date" value={f.encerramento} onChange={(e) => setF({ ...f, encerramento: e.target.value })} />
                ) : (
                  <>
                    <Input rotulo="Valor (R$)" value={f.valor} onChange={(e) => setF({ ...f, valor: e.target.value })} inputMode="decimal" />
                    <Input rotulo="Motivo (mínimo 10 caracteres)" value={f.motivo} onChange={(e) => setF({ ...f, motivo: e.target.value })} maxLength={500} />
                  </>
                )}
              </>
            )}
            {(passo.tipo === "RECEBER" || passo.tipo === "APROVAR" || passo.tipo === "EXECUTAR") && (
              <Input
                rotulo={passo.tipo === "RECEBER" ? `Valor recebido (R$) — saldo ${reais(passo.multa.saldoCentavos ?? 0)}` : passo.tipo === "APROVAR" ? `Valor aprovado (R$) — calculado ${reais(passo.rest.valorCalculadoCentavos)}` : `Valor efetivamente restituído (R$) — aprovado ${reais(passo.rest.valorAprovadoCentavos ?? 0)}`}
                value={f.valor}
                onChange={(e) => setF({ ...f, valor: e.target.value })}
                inputMode="decimal"
                data-testid="campo-valor"
              />
            )}
            {(passo.tipo === "RECEBER" || passo.tipo === "EXECUTAR" || passo.tipo === "PERDOAR") && (
              <Input rotulo={passo.tipo === "PERDOAR" ? "Data do perdão" : passo.tipo === "RECEBER" ? "Data do recebimento" : "Data da execução"} type="date" max={hojeIso()} value={f.data} onChange={(e) => setF({ ...f, data: e.target.value })} data-testid="campo-data" />
            )}
            {(passo.tipo === "RECEBER" || passo.tipo === "EXECUTAR") && <Input rotulo="Referência do comprovante (opcional)" value={f.comprovante} onChange={(e) => setF({ ...f, comprovante: e.target.value })} maxLength={120} />}
            {(passo.tipo === "RECEBER" || passo.tipo === "EXECUTAR") && <Input rotulo="Observações (opcional)" value={f.obs} onChange={(e) => setF({ ...f, obs: e.target.value })} maxLength={500} />}
            {(passo.tipo === "PERDOAR" || passo.tipo === "CANCELAR" || passo.tipo === "APROVAR") && (
              <Input rotulo={passo.tipo === "APROVAR" ? "Justificativa (obrigatória se aprovar menos que o calculado)" : "Justificativa (mínimo 10 caracteres)"} value={f.justificativa} onChange={(e) => setF({ ...f, justificativa: e.target.value })} maxLength={500} data-testid="campo-justificativa" />
            )}
            {passo.tipo !== "ABRIR" || f.modo === "OUTRO" || f.modo === "DESCONTINUACAO" ? (
              <label className="flex items-start gap-2 text-sm">
                <input type="checkbox" checked={f.confirmar} onChange={(e) => setF({ ...f, confirmar: e.target.checked })} data-testid="confirmacao-financeira" className="mt-1" />
                <span>{textoConfirmacao(passo)}</span>
              </label>
            ) : null}
            {f.confirmar && validade && <p className="text-xs text-red-600">{validade}</p>}
          </div>
        )}
      </Modal>

      <Modal aberto={!!verHistorico} titulo="Histórico e responsáveis" onFechar={() => setVerHistorico(null)} rodape={<Button variante="secondary" tamanho="sm" onClick={() => setVerHistorico(null)}>Fechar</Button>}>
        <ul className="flex flex-col gap-2 text-sm" data-testid="historico-financeiro">
          {(verHistorico ? histDe(verHistorico) : []).map((h) => (
            <li key={h.id} className="border-b border-slate-100 pb-2">
              <p className="font-semibold">{h.operacao}{h.estadoAnterior || h.estadoNovo ? ` (${h.estadoAnterior ?? "—"} → ${h.estadoNovo ?? "—"})` : ""}</p>
              <p className="text-xs text-slate-500">{new Date(h.em).toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo" })} — {h.ator}</p>
              {h.justificativa && <p className="text-xs text-slate-600">{h.justificativa}</p>}
            </li>
          ))}
        </ul>
      </Modal>
    </>
  );
}

function tituloDoPasso(p: Passo): string {
  switch (p.tipo) {
    case "RECEBER":
      return `Registrar recebimento da multa — ${p.multa.organizacao}`;
    case "PERDOAR":
      return `Perdoar multa — ${p.multa.organizacao}`;
    case "APROVAR":
      return `Aprovar restituição — ${p.rest.organizacao}`;
    case "EXECUTAR":
      return `Registrar execução da restituição — ${p.rest.organizacao}`;
    case "CANCELAR":
      return `Cancelar restituição — ${p.rest.organizacao}`;
    default:
      return "Abrir restituição";
  }
}
function textoConfirmacao(p: Passo): string {
  switch (p.tipo) {
    case "RECEBER":
      return "Confirmo que o valor informado JÁ foi recebido, fora do sistema, na data informada.";
    case "PERDOAR":
      return "Confirmo que a SYSGC dispensa o saldo pendente desta multa. O registro não poderá ser desfeito.";
    case "APROVAR":
      return "Confirmo a aprovação. Aprovar não devolve nada: a execução é registrada depois.";
    case "EXECUTAR":
      return "Confirmo que o valor informado JÁ foi devolvido ao cliente, fora do sistema, na data informada. O registro não poderá ser desfeito.";
    case "CANCELAR":
      return "Confirmo o cancelamento desta restituição. O registro não poderá ser desfeito.";
    default:
      return "Confirmo a abertura desta restituição (ela nasce PENDENTE; nada é devolvido).";
  }
}

/** Validação só de conveniência da tela (o servidor revalida tudo). Devolve a mensagem do problema ou null. */
export function validarPasso(p: Passo, f: { data: string; justificativa: string; confirmar: boolean; modo: string; motivo: string; encerramento: string; assinaturaId: string }, valor: number | null): string | null {
  if (!f.confirmar) return "Marque a confirmação para registrar.";
  switch (p.tipo) {
    case "RECEBER":
      if (!valor) return "Informe o valor recebido.";
      if (p.multa.saldoCentavos !== null && valor > p.multa.saldoCentavos) return "O valor excede o saldo pendente.";
      return f.data ? null : "Informe a data do recebimento.";
    case "PERDOAR":
      return f.justificativa.trim().length >= 10 ? null : "Informe a justificativa (mínimo 10 caracteres).";
    case "APROVAR":
      if (!valor) return "Informe o valor aprovado.";
      if (valor > p.rest.valorCalculadoCentavos) return "O valor aprovado não pode exceder o calculado.";
      return valor < p.rest.valorCalculadoCentavos && f.justificativa.trim().length < 10 ? "Aprovar menos que o calculado exige justificativa." : null;
    case "EXECUTAR":
      if (!valor) return "Informe o valor restituído.";
      if (valor > (p.rest.valorAprovadoCentavos ?? 0)) return "O valor excede o aprovado.";
      return f.data ? null : "Informe a data da execução.";
    case "CANCELAR":
      return f.justificativa.trim().length >= 10 ? null : "Informe a justificativa (mínimo 10 caracteres).";
    default:
      if (!f.assinaturaId) return "Escolha a assinatura.";
      if (f.modo === "DESCONTINUACAO") return f.encerramento ? null : "Informe a data do encerramento.";
      return valor && f.motivo.trim().length >= 10 ? null : "Informe valor e motivo (mínimo 10 caracteres).";
  }
}
