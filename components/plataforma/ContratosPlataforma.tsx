"use client";

import { useCallback, useEffect, useState, useTransition } from "react";
import { Download, Eye, FileText } from "lucide-react";
import { Alert } from "@/components/ui/Alert";
import { Button } from "@/components/ui/Button";
import { Card } from "@/components/ui/Card";
import { Input } from "@/components/ui/Input";
import { Modal } from "@/components/ui/Modal";
import { Select } from "@/components/ui/Select";
import { useToast } from "@/components/ui/ToastProvider";
import { LeituraContrato } from "@/components/contrato/LeituraContrato";
import { baixarArquivoBase64 } from "@/components/contrato/baixar";
import { dataBr, reais } from "@/components/assinatura/formatacao";
import { ehDataIso } from "@/lib/licenca/cronograma";
import {
  abrirContratoAceitoPlataformaAction,
  baixarContratoAceitoPlataformaAction,
  calcularDescontinuacaoPlataformaAction,
  calcularMultaRescisaoPlataformaAction,
  listarContratosAceitosPlataformaAction,
  type ContratoAberto,
} from "@/lib/plataforma/contratos-actions";
import type { AceitePlataforma } from "@/services/licenca/aceite.service";

/**
 * Contratos aceitos de TODOS os clientes (painel SYSGC): localizar, abrir e baixar a cópia exata aceita, mais os demonstrativos de
 * multa de rescisão (20%) e de descontinuação. A autorização é do servidor (sessão da plataforma). Só dados de licenciamento.
 */
export function ContratosPlataforma({ assinaturas }: { assinaturas: { assinaturaId: string; organizacao: string; plano: string }[] }) {
  const { mostrar } = useToast();
  const [pendente, iniciar] = useTransition();
  const [lista, setLista] = useState<AceitePlataforma[] | null>(null);
  const [erro, setErro] = useState<string | null>(null);
  const [busca, setBusca] = useState("");
  const [aberto, setAberto] = useState<ContratoAberto | null>(null);

  const carregar = useCallback((termo: string) => {
    void listarContratosAceitosPlataformaAction({ busca: termo }).then((r) => (r.sucesso ? (setLista(r.contratos ?? []), setErro(null)) : setErro(r.erro ?? "Falha ao carregar os contratos.")));
  }, []);
  useEffect(() => carregar(""), [carregar]);

  function abrir(id: string) {
    iniciar(async () => {
      const r = await abrirContratoAceitoPlataformaAction(id);
      if (!r.sucesso || !r.contrato) return mostrar("danger", r.erro ?? "Não foi possível abrir o contrato.");
      setAberto(r.contrato);
    });
  }
  function baixar(id: string) {
    iniciar(async () => {
      const r = await baixarContratoAceitoPlataformaAction(id);
      if (!r.sucesso || !r.arquivo) return mostrar("danger", r.erro ?? "Não foi possível baixar o contrato.");
      baixarArquivoBase64(r.arquivo);
    });
  }

  return (
    <>
      <Card semPadding className="overflow-x-auto" data-testid="contratos-plataforma">
        <div className="px-5 pt-4 pb-2 flex flex-wrap items-end justify-between gap-3">
          <h2 className="text-sm font-semibold text-slate-700 flex items-center gap-1.5">
            <FileText className="w-4 h-4" /> Contratos aceitos
          </h2>
          <form
            className="flex items-end gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              carregar(busca);
            }}
          >
            <Input rotulo="Buscar por cliente ou CPF/CNPJ" value={busca} onChange={(e) => setBusca(e.target.value)} maxLength={100} />
            <Button type="submit" tamanho="sm" variante="secondary">
              Buscar
            </Button>
          </form>
        </div>
        {erro && (
          <div className="px-5 pb-3">
            <Alert variante="danger">{erro}</Alert>
          </div>
        )}
        <table className="w-full text-sm">
          <thead>
            <tr className="text-left text-xs text-slate-500 border-y border-slate-100">
              <th className="px-5 py-2">Cliente</th>
              <th className="py-2">Plano</th>
              <th className="py-2 text-right">Valor/mês</th>
              <th className="py-2 pl-4">Versão</th>
              <th className="py-2">Aceite</th>
              <th className="py-2 pr-5 text-right">Cópia aceita</th>
            </tr>
          </thead>
          <tbody>
            {lista && lista.length === 0 && (
              <tr>
                <td className="px-5 py-3 text-slate-500" colSpan={6}>
                  Nenhum contrato aceito encontrado.
                </td>
              </tr>
            )}
            {lista?.map((c) => (
              <tr key={c.id} className="border-b border-slate-50" data-testid="linha-contrato">
                <td className="px-5 py-2">
                  <p className="font-semibold">{c.organizacao.nome}</p>
                  <p className="text-xs text-slate-500">{c.contratante.nome}</p>
                </td>
                <td className="py-2">{c.planoNome}</td>
                <td className="py-2 text-right tabular-nums">{reais(c.valorMensalCentavos)}</td>
                <td className="py-2 pl-4">{c.versao}</td>
                <td className="py-2">
                  {dataBr(c.dataReferencia)}
                  <p className="text-xs text-slate-400">por {c.usuario.email ?? "—"}</p>
                </td>
                <td className="py-2 pr-5 text-right whitespace-nowrap">
                  <Button tamanho="sm" variante="ghost" disabled={pendente} onClick={() => abrir(c.id)} aria-label={`Abrir o contrato de ${c.organizacao.nome}`}>
                    <Eye className="w-4 h-4" /> Abrir
                  </Button>
                  <Button tamanho="sm" variante="ghost" disabled={pendente} onClick={() => baixar(c.id)} aria-label={`Baixar em PDF o contrato de ${c.organizacao.nome}`}>
                    <Download className="w-4 h-4" /> PDF
                  </Button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>

      <Demonstrativos assinaturas={assinaturas} />

      <Modal aberto={!!aberto} titulo={aberto ? `Contrato aceito — ${aberto.contratante.nome}` : ""} onFechar={() => setAberto(null)} rodape={<Button variante="secondary" tamanho="sm" onClick={() => setAberto(null)}>Fechar</Button>}>
        {aberto && (
          <div className="flex flex-col gap-3">
            <p className="text-xs text-slate-500">
              Aceito em {new Date(aberto.aceiteEm).toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo" })} por {aberto.usuario.nome ?? "—"} ({aberto.usuario.email ?? "—"}).
            </p>
            {!aberto.integro && <Alert variante="danger">O texto guardado NÃO confere com o hash gravado. Não use esta cópia e investigue.</Alert>}
            <LeituraContrato contrato={{ versao: aberto.versao, dataVersao: aberto.aceiteEm.slice(0, 10), titulo: aberto.titulo, texto: aberto.texto, sha256: aberto.sha256 }} id="contrato-admin" />
          </div>
        )}
      </Modal>
    </>
  );
}

/** Validação só de conveniência da tela (o servidor revalida): devolve a mensagem de erro, ou null se pode calcular. */
export function validarDemonstrativo(assinaturaId: string, data: string): string | null {
  if (!assinaturaId) return "Escolha a assinatura.";
  if (!data.trim()) return "Informe a data efetiva.";
  if (!ehDataIso(data.trim())) return "Data inválida: use o formato AAAA-MM-DD (por exemplo, 2027-03-04).";
  return null;
}

export const MENSAGEM_SEM_ASSINATURAS = "Nenhuma assinatura disponível para demonstrativo.";

interface Calculado {
  titulo: string;
  memoria: string[];
  assinatura: string;
  dataEfetiva: string;
}

export function Demonstrativos({ assinaturas }: { assinaturas: { assinaturaId: string; organizacao: string; plano: string }[] }) {
  const { mostrar } = useToast();
  const [pendente, iniciar] = useTransition();
  const [assinaturaId, setAssinaturaId] = useState("");
  const [data, setData] = useState("");
  const [erroData, setErroData] = useState<string | null>(null);
  const [resultado, setResultado] = useState<Calculado | null>(null);
  const semAssinaturas = assinaturas.length === 0;

  function calcular(tipo: "multa" | "descontinuacao") {
    const invalido = validarDemonstrativo(assinaturaId, data);
    setErroData(invalido);
    if (invalido) return;
    const dataEfetiva = data.trim();
    const escolhida = assinaturas.find((a) => a.assinaturaId === assinaturaId);
    iniciar(async () => {
      const r =
        tipo === "multa"
          ? await calcularMultaRescisaoPlataformaAction({ assinaturaId, dataEfetiva })
          : await calcularDescontinuacaoPlataformaAction({ assinaturaId, dataEncerramento: dataEfetiva });
      if (!r.sucesso || !r.demonstrativo) {
        setResultado(null);
        return mostrar("danger", r.erro ?? "Não foi possível calcular.");
      }
      setResultado({
        titulo: tipo === "multa" ? "Demonstrativo da multa de rescisão antecipada (20%)" : "Efeitos da descontinuação do sistema (Cláusula 14)",
        memoria: r.demonstrativo.memoria,
        assinatura: escolhida ? `${escolhida.organizacao} — ${escolhida.plano}` : assinaturaId,
        dataEfetiva,
      });
    });
  }

  return (
    <Card className="flex flex-col gap-3" data-testid="demonstrativos">
      <h2 className="text-sm font-semibold text-slate-700">Demonstrativos de contrato</h2>
      <p className="text-xs text-slate-500">Só calcula e informa: nenhuma cobrança, estorno ou chamada ao Asaas é feita. Cada cálculo fica registrado no histórico da assinatura.</p>
      {semAssinaturas && (
        <Alert variante="info" data-testid="demonstrativos-vazio">
          {MENSAGEM_SEM_ASSINATURAS} Os demonstrativos ficam disponíveis assim que houver uma assinatura com contrato aceito.
        </Alert>
      )}
      <div className="grid gap-3 sm:grid-cols-3">
        <Select
          rotulo="Assinatura"
          value={assinaturaId}
          disabled={semAssinaturas}
          onChange={(e) => {
            setAssinaturaId(e.target.value);
            setResultado(null);
          }}
        >
          <option value="">{semAssinaturas ? "Sem assinaturas" : "Escolha…"}</option>
          {assinaturas.map((a) => (
            <option key={a.assinaturaId} value={a.assinaturaId}>
              {a.organizacao} — {a.plano}
            </option>
          ))}
        </Select>
        <Input
          rotulo="Data efetiva (AAAA-MM-DD)"
          type="date"
          value={data}
          disabled={semAssinaturas}
          erro={erroData ?? undefined}
          onChange={(e) => {
            setData(e.target.value);
            setErroData(null);
            setResultado(null);
          }}
          placeholder="2027-03-04"
        />
        <div className="flex items-end gap-2 flex-wrap">
          <Button tamanho="sm" variante="secondary" disabled={pendente || semAssinaturas || !assinaturaId || !data} onClick={() => calcular("multa")}>
            Multa de rescisão
          </Button>
          <Button tamanho="sm" variante="secondary" disabled={pendente || semAssinaturas || !assinaturaId || !data} onClick={() => calcular("descontinuacao")}>
            Descontinuação
          </Button>
        </div>
      </div>
      {resultado && (
        <div className="rounded-xl border border-slate-200 bg-slate-50 p-3 text-sm" data-testid="memoria-calculo">
          <p className="font-semibold text-slate-800">{resultado.titulo}</p>
          <p className="mt-1 text-xs text-slate-500" data-testid="dados-calculo">
            Assinatura: {resultado.assinatura} · Data efetiva: {dataBr(resultado.dataEfetiva)} · Cálculo registrado no histórico da assinatura.
          </p>
          <ol className="mt-2 list-decimal pl-5 flex flex-col gap-1 text-slate-700">
            {resultado.memoria.map((m, i) => (
              <li key={i}>{m}</li>
            ))}
          </ol>
        </div>
      )}
    </Card>
  );
}
