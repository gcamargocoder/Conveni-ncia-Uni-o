"use client";

import { FormEvent, useState } from "react";
import { trocarSenhaPlataformaAction } from "@/lib/plataforma/sessao-actions";
import { SENHA_PLATAFORMA_TAMANHO_MINIMO } from "@/lib/plataforma/politica-senha";
import { Button } from "@/components/ui/Button";
import { Alert } from "@/components/ui/Alert";
import { CampoSenha } from "@/components/auth/CampoSenha";

/** Troca de senha do administrador da plataforma. Ao concluir, TODAS as sessões são revogadas e é preciso entrar de novo. */
export function FormTrocaSenhaPlataforma() {
  const [atual, setAtual] = useState("");
  const [nova, setNova] = useState("");
  const [confirmacao, setConfirmacao] = useState("");
  const [erro, setErro] = useState<string | null>(null);
  const [enviando, setEnviando] = useState(false);

  async function enviar(evento: FormEvent) {
    evento.preventDefault();
    if (enviando) return;
    setErro(null);
    setEnviando(true);
    try {
      const r = await trocarSenhaPlataformaAction({ senhaAtual: atual, novaSenha: nova, confirmacao });
      if (!r.sucesso) {
        setErro(r.erro ?? "Não foi possível trocar a senha.");
        return;
      }
      window.location.assign(r.destino ?? "/plataforma/login");
    } catch {
      setErro("Sem conexão com o servidor. Verifique a internet e tente novamente.");
    } finally {
      setEnviando(false);
    }
  }

  return (
    <form onSubmit={enviar} className="flex flex-col gap-4 max-w-sm" noValidate>
      {erro && <Alert variante="danger">{erro}</Alert>}
      <CampoSenha rotulo="Senha atual" autoComplete="current-password" value={atual} onChange={(e) => setAtual(e.target.value)} maxLength={128} required />
      <CampoSenha
        rotulo="Nova senha"
        dica={`Mínimo de ${SENHA_PLATAFORMA_TAMANHO_MINIMO} caracteres, com letras e números.`}
        autoComplete="new-password"
        value={nova}
        onChange={(e) => setNova(e.target.value)}
        maxLength={128}
        required
      />
      <CampoSenha rotulo="Confirme a nova senha" autoComplete="new-password" value={confirmacao} onChange={(e) => setConfirmacao(e.target.value)} maxLength={128} required />
      <Button type="submit" carregando={enviando}>
        Trocar senha e encerrar todas as sessões
      </Button>
    </form>
  );
}
