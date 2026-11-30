"use client";

import { useState, useTransition } from "react";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { useToast } from "@/components/ui/ToastProvider";
import { consultarCepAction } from "@/lib/licenca/contrato-actions";
import { normalizarCep, UFS, validarDadosCobranca, type CampoCobranca } from "@/lib/licenca/dados-cobranca";

/**
 * Etapa DADOS DE COBRANÇA (antes de ler o contrato). Obrigatórios: nome ou razão social, CPF/CNPJ, e-mail, telefone, CEP, rua, número
 * (ou S/N), bairro, cidade e estado; complemento é opcional. O CEP preenche rua, bairro, cidade e estado — tudo continua editável, e se
 * a consulta falhar o preenchimento manual segue. A validação daqui é só conveniência: o servidor valida de novo (e é ele que vale).
 * Nada de cartão é pedido ou guardado aqui.
 */

export interface ValoresCobranca {
  nome: string;
  documento: string;
  email: string;
  telefone: string;
  cep: string;
  logradouro: string;
  numero: string;
  complemento: string;
  bairro: string;
  cidade: string;
  uf: string;
}

export const COBRANCA_VAZIA: ValoresCobranca = { nome: "", documento: "", email: "", telefone: "", cep: "", logradouro: "", numero: "", complemento: "", bairro: "", cidade: "", uf: "" };

/** Erros por campo (vazio = tudo certo). Só conveniência da tela. */
export function errosDaTela(v: ValoresCobranca): Partial<Record<CampoCobranca, string>> {
  const r = validarDadosCobranca(v);
  return r.ok ? {} : r.erros;
}

export function DadosCobrancaForm({ valores, onChange, desabilitado, mostrarErros }: { valores: ValoresCobranca; onChange: (v: ValoresCobranca) => void; desabilitado?: boolean; mostrarErros?: boolean }) {
  const { mostrar } = useToast();
  const [buscando, iniciar] = useTransition();
  const [avisoCep, setAvisoCep] = useState<string | null>(null);
  const erros = mostrarErros ? errosDaTela(valores) : {};
  const set = (campo: keyof ValoresCobranca) => (e: { target: { value: string } }) => onChange({ ...valores, [campo]: e.target.value });

  function buscarCep() {
    if (!normalizarCep(valores.cep)) {
      setAvisoCep("CEP inválido: informe os 8 dígitos.");
      return;
    }
    iniciar(async () => {
      const r = await consultarCepAction(valores.cep);
      if (!r.sucesso || !r.endereco) {
        setAvisoCep(r.erro ?? "Não foi possível consultar o CEP. Preencha o endereço manualmente.");
        return;
      }
      setAvisoCep(null);
      const e = r.endereco;
      // preenche só o que veio; o que o cliente já digitou e o CEP não trouxe (ex.: rua de CEP geral) é mantido
      onChange({ ...valores, cep: e.cep, logradouro: e.logradouro || valores.logradouro, bairro: e.bairro || valores.bairro, cidade: e.cidade || valores.cidade, uf: e.uf || valores.uf });
      mostrar("success", "Endereço preenchido pelo CEP. Confira e corrija se precisar.");
    });
  }

  return (
    <div className="flex flex-col gap-3" data-testid="dados-cobranca">
      <h3 className="text-sm font-semibold text-slate-700">Dados de cobrança</h3>
      <Input rotulo="Nome completo ou razão social" value={valores.nome} onChange={set("nome")} erro={erros.nome} disabled={desabilitado} autoComplete="name" />
      <div className="grid gap-3 sm:grid-cols-2">
        <Input rotulo="CPF ou CNPJ" value={valores.documento} onChange={set("documento")} inputMode="numeric" erro={erros.documento} disabled={desabilitado} />
        <Input rotulo="Telefone com DDD" value={valores.telefone} onChange={set("telefone")} inputMode="tel" placeholder="(47) 99999-0000" erro={erros.telefone} disabled={desabilitado} autoComplete="tel" />
      </div>
      <Input rotulo="E-mail" type="email" value={valores.email} onChange={set("email")} erro={erros.email} disabled={desabilitado} autoComplete="email" />
      <div className="flex items-end gap-2">
        <div className="flex-1">
          <Input rotulo="CEP" value={valores.cep} onChange={set("cep")} onBlur={() => normalizarCep(valores.cep) && !valores.logradouro && buscarCep()} inputMode="numeric" erro={erros.cep ?? avisoCep ?? undefined} disabled={desabilitado} autoComplete="postal-code" />
        </div>
        <Button type="button" variante="secondary" tamanho="sm" onClick={buscarCep} disabled={desabilitado || buscando} carregando={buscando} data-testid="botao-buscar-cep">
          Buscar CEP
        </Button>
      </div>
      <Input rotulo="Rua / logradouro" value={valores.logradouro} onChange={set("logradouro")} erro={erros.logradouro} disabled={desabilitado} autoComplete="address-line1" />
      <div className="grid gap-3 sm:grid-cols-3">
        <Input rotulo='Número (ou "S/N")' value={valores.numero} onChange={set("numero")} erro={erros.numero} disabled={desabilitado} />
        <div className="sm:col-span-2">
          <Input rotulo="Complemento (opcional)" value={valores.complemento} onChange={set("complemento")} disabled={desabilitado} />
        </div>
      </div>
      <Input rotulo="Bairro" value={valores.bairro} onChange={set("bairro")} erro={erros.bairro} disabled={desabilitado} />
      <div className="grid gap-3 sm:grid-cols-3">
        <div className="sm:col-span-2">
          <Input rotulo="Cidade" value={valores.cidade} onChange={set("cidade")} erro={erros.cidade} disabled={desabilitado} autoComplete="address-level2" />
        </div>
        <label className="flex flex-col gap-1 text-sm">
          <span className="font-medium text-slate-700">Estado (UF)</span>
          <select value={valores.uf} onChange={set("uf")} disabled={desabilitado} className="rounded-xl border border-slate-300 bg-white px-3 py-2" data-testid="campo-uf">
            <option value="">Selecione</option>
            {UFS.map((u) => (
              <option key={u} value={u}>
                {u}
              </option>
            ))}
          </select>
          {erros.uf && <span className="text-xs text-danger-700">{erros.uf}</span>}
        </label>
      </div>
      <p className="text-xs text-slate-500">Esses dados são exigidos pelo Asaas para a cobrança e ficam registrados junto com o seu aceite. Nunca pedimos nem guardamos o número do cartão.</p>
    </div>
  );
}
