"use client";

import { FormEvent, useState } from "react";
import { loginPlataformaAction } from "@/lib/plataforma/sessao-actions";
import { Input } from "@/components/ui/Input";
import { Button } from "@/components/ui/Button";
import { Alert } from "@/components/ui/Alert";
import { CampoSenha } from "@/components/auth/CampoSenha";

/**
 * Login da plataforma. Propositalmente SEM a lógica de acesso offline do PDV (marcadores locais, caches do service
 * worker): a administração central exige conexão e não deixa nada no aparelho além do cookie HttpOnly.
 */
export function FormLoginPlataforma({ destino }: { destino?: string }) {
  const [emailEstado, setEmail] = useState("");
  const [senhaEstado, setSenha] = useState("");
  const [erro, setErro] = useState<string | null>(null);
  const [enviando, setEnviando] = useState(false);

  async function enviar(evento: FormEvent) {
    evento.preventDefault();
    if (enviando) return;
    setErro(null);

    // Lê do formulário (e não só do estado): gerenciadores de senha podem alterar o campo sem disparar onChange.
    const dados = new FormData(evento.currentTarget as HTMLFormElement);
    const email = String(dados.get("email") ?? emailEstado);
    const senha = String(dados.get("senha") ?? senhaEstado);
    if (!email.trim() || !senha) {
      setErro("Informe o e-mail e a senha.");
      return;
    }

    setEnviando(true);
    try {
      const resultado = await loginPlataformaAction({ email, senha, next: destino });
      if (!resultado.sucesso) {
        setErro(resultado.erro ?? "Não foi possível entrar.");
        setSenha("");
        return;
      }
      // Navegação completa (não SPA): o painel já nasce com a sessão nova.
      window.location.assign(resultado.destino ?? "/plataforma");
    } catch {
      setErro("Sem conexão com o servidor. Verifique a internet e tente novamente.");
    } finally {
      setEnviando(false);
    }
  }

  return (
    <form method="post" onSubmit={enviar} className="flex flex-col gap-4" noValidate>
      {erro && (
        <Alert variante="danger" aria-live="assertive">
          {erro}
        </Alert>
      )}
      <Input
        rotulo="E-mail"
        type="email"
        name="email"
        autoComplete="username"
        inputMode="email"
        autoFocus
        value={emailEstado}
        onChange={(e) => setEmail(e.target.value)}
        maxLength={254}
        autoCapitalize="none"
        required
      />
      <CampoSenha
        rotulo="Senha"
        name="senha"
        autoComplete="current-password"
        value={senhaEstado}
        onChange={(e) => setSenha(e.target.value)}
        maxLength={128}
        required
      />
      <Button type="submit" carregando={enviando} larguraTotal>
        Entrar
      </Button>
    </form>
  );
}
