// @vitest-environment node
import { describe, it, expect, beforeEach, afterAll, vi } from "vitest";

/**
 * Identidade e painel da PLATAFORMA (SYSGC) contra um PostgreSQL REAL de teste (npm run test:integracao, banco *_test).
 * Cobre: login, mensagens genéricas, limitação independente, expiração por inatividade (2 h) e absoluta (8 h), logout,
 * revogação (troca de senha, desativação, recuperação), auditoria somente de acréscimo e o ISOLAMENTO CRUZADO entre a
 * sessão operacional (conveniências) e a sessão da plataforma.
 */

const ambiente = vi.hoisted(() => ({
  cookies: new Map<string, string>(),
  cabecalhos: new Map<string, string>(),
  definidos: [] as { nome: string; valor: string; opcoes: Record<string, unknown> }[],
}));

vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (nome: string) => (ambiente.cookies.has(nome) ? { name: nome, value: ambiente.cookies.get(nome)! } : undefined),
    set: (nome: string, valor: string, opcoes: Record<string, unknown> = {}) => {
      ambiente.definidos.push({ nome, valor, opcoes });
      if (valor === "" || opcoes.maxAge === 0) ambiente.cookies.delete(nome);
      else ambiente.cookies.set(nome, valor);
    },
  }),
  headers: async () => ({ get: (nome: string) => ambiente.cabecalhos.get(nome.toLowerCase()) ?? null }),
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/navigation", () => ({
  redirect: (destino: string) => {
    throw new Error(`REDIRECT:${destino}`);
  },
  notFound: () => {
    throw new Error("NOT_FOUND");
  },
}));

import { spawnSync } from "node:child_process";
import { prisma } from "@/services/prisma/client";
import { autenticar, solicitarRecuperacao } from "@/services/auth/auth.service";
import { definirAtivo } from "@/services/usuarios.service";
import { validarSessao } from "@/services/auth/sessao.service";
import { criarUsuarioDeTeste } from "@/services/auth/__tests__/fixtures-usuarios";
import { autenticarPlataforma } from "../auth.service";
import { criarSessaoPlataforma, revogarSessoesDoAdministrador, validarSessaoPlataforma } from "../sessao.service";
import { criarAdministradorPlataforma, desativarAdministradorPlataforma, recuperarAdministradorPlataforma, trocarSenhaPlataforma } from "../administradores.service";
import { ErroPlataforma } from "../erro";
import { hashToken } from "@/lib/auth/token";
import { gerarHashSenha, verificarSenha } from "@/lib/auth/senha";
import { COOKIE_SESSAO, SESSAO_ABSOLUTA_MS } from "@/lib/auth/constantes";
import { COOKIE_PLATAFORMA, PLATAFORMA_ABSOLUTA_MS, PLATAFORMA_INATIVIDADE_MS } from "@/lib/plataforma/constantes";
import { exigirAdmin, exigirSessao, obterSessaoAtual, verificarAcesso } from "@/lib/auth/servidor";
import { exigirPlataforma, obterSessaoPlataformaAtual, verificarAcessoPlataforma } from "@/lib/plataforma/servidor";
import { loginPlataformaAction, logoutPlataformaAction, trocarSenhaPlataformaAction } from "@/lib/plataforma/sessao-actions";
import * as acoesAdmin from "@/lib/plataforma/assinaturas-actions";
import { obterPainelAssinaturaAction } from "@/lib/licenca/actions";
import { gerarBackupAction } from "@/lib/backup/actions";
import { criarClienteAction } from "@/lib/clientes/actions";
import { alterarAtivoUsuarioAction } from "@/lib/usuarios/actions";

const SENHA_PLAT = "Plataforma-Segura-2026";
const SENHA_NOVA = "Outra-Senha-Forte-2027";
const SENHA_LOJA = "Cafe-com-Leite-42";
const EMAIL = "gestor@sysgc.com.br";
const MIN = 60 * 1000;
const HORA = 60 * MIN;
const ERRO_GENERICO = "E-mail ou senha incorretos.";

async function limparTudo() {
  await prisma.$executeRawUnsafe(
    'TRUNCATE TABLE "auditoria_plataforma", "sessoes_plataforma", "administradores_plataforma", "sessoes", "tokens_recuperacao", "limites_tentativa", "usuarios", "licenca_historico", "tentativas_pin" RESTART IDENTITY CASCADE'
  );
}

async function criarAdmin(email = EMAIL, opcoes: { ativo?: boolean; senha?: string; nome?: string } = {}) {
  return prisma.administradorPlataforma.create({
    data: { email, nome: opcoes.nome ?? "Gestor SYSGC", senha_hash: await gerarHashSenha(opcoes.senha ?? SENHA_PLAT), ativo: opcoes.ativo ?? true, senha_alterada_em: new Date() },
  });
}

async function loginPlat(email = EMAIL, senha = SENHA_PLAT, ip = "10.1.1.1", agora?: Date) {
  const r = await autenticarPlataforma({ email, senha, ip }, agora);
  if (!r.ok) throw new Error(`login da plataforma falhou: ${r.motivo}`);
  return r.token;
}

async function usuarioOperacional(email = "dono@loja.com", papel: "admin" | "operador" = "admin") {
  const u = await criarUsuarioDeTeste({ nome: "Dono da Loja", email, senha: SENHA_LOJA, papel });
  const r = await autenticar({ email, senha: SENHA_LOJA, ip: "10.2.2.2" });
  if (!r.ok) throw new Error("login operacional de teste falhou");
  return { usuario: u, token: r.token };
}

const auditoria = (evento?: string) => prisma.auditoriaPlataforma.findMany({ where: evento ? { evento } : undefined, orderBy: { criado_em: "asc" } });
const sessoesPlat = () => prisma.sessaoPlataforma.count();

beforeEach(async () => {
  process.env.PLATAFORMA_ADMIN_EMAILS = `${EMAIL},outro@sysgc.com.br`;
  ambiente.cookies.clear();
  ambiente.cabecalhos.clear();
  ambiente.definidos.length = 0;
  await limparTudo();
});

afterAll(async () => {
  await limparTudo();
  await prisma.$disconnect();
});

// =========================================================================== identidade e sessão
describe("login da plataforma", () => {
  it("login válido: grava só o HASH do token, atualiza o último acesso, audita e define o cookie exclusivo (HttpOnly, SameSite=Strict, Path=/)", async () => {
    const admin = await criarAdmin();
    const r = await loginPlataformaAction({ email: ` ${EMAIL.toUpperCase()} `, senha: SENHA_PLAT, next: "/plataforma/senha" });
    expect(r).toEqual({ sucesso: true, destino: "/plataforma/senha" });

    const cookie = ambiente.definidos.find((d) => d.nome === COOKIE_PLATAFORMA)!;
    expect(cookie).toBeDefined();
    expect(cookie.opcoes).toMatchObject({ httpOnly: true, sameSite: "strict", path: "/", secure: false }); // Secure só em produção
    expect(cookie.opcoes.domain).toBeUndefined();
    expect(ambiente.definidos.some((d) => d.nome === COOKIE_SESSAO)).toBe(false); // nunca toca no cookie operacional
    const expira = (cookie.opcoes.expires as Date).getTime();
    expect(expira).toBeGreaterThan(Date.now() + PLATAFORMA_ABSOLUTA_MS - MIN);
    expect(expira).toBeLessThanOrEqual(Date.now() + PLATAFORMA_ABSOLUTA_MS + MIN);

    const sessao = await prisma.sessaoPlataforma.findFirstOrThrow();
    expect(sessao.administrador_id).toBe(admin.id);
    expect(sessao.token_hash).toBe(hashToken(cookie.valor));
    expect(sessao.token_hash).not.toBe(cookie.valor); // o token em si nunca é gravado
    expect(sessao.expira_absoluta_em.getTime() - sessao.created_at.getTime()).toBeLessThanOrEqual(PLATAFORMA_ABSOLUTA_MS + MIN);
    expect((await prisma.administradorPlataforma.findUniqueOrThrow({ where: { id: admin.id } })).ultimo_login_em).not.toBeNull();
    expect((await auditoria("LOGIN_OK")).map((a) => a.administrador_id)).toEqual([admin.id]);
    expect((await obterSessaoPlataformaAtual())?.administrador).toMatchObject({ id: admin.id, email: EMAIL, nome: "Gestor SYSGC" });
  });

  it("o destino é sempre interno à plataforma (sem open redirect)", async () => {
    await criarAdmin();
    for (const next of ["https://evil.com", "//evil.com", "/pdv", "/plataforma/login", "javascript:alert(1)", undefined]) {
      ambiente.cookies.clear();
      expect(await loginPlataformaAction({ email: EMAIL, senha: SENHA_PLAT, next }), String(next)).toEqual({ sucesso: true, destino: "/plataforma" });
    }
  });

  it("senha incorreta, e-mail inexistente, administrador inativo, e-mail fora da lista e senha enorme: MESMA mensagem genérica, sem cookie nem sessão", async () => {
    await criarAdmin();
    await criarAdmin("inativo@sysgc.com.br", { ativo: false });
    await criarAdmin("fora@sysgc.com.br"); // existe e está ativo, mas NÃO consta em PLATAFORMA_ADMIN_EMAILS
    process.env.PLATAFORMA_ADMIN_EMAILS = `${EMAIL},inativo@sysgc.com.br`;
    const tentativas = [
      { email: EMAIL, senha: "senha-errada-qualquer" },
      { email: "ninguem@sysgc.com.br", senha: SENHA_PLAT },
      { email: "inativo@sysgc.com.br", senha: SENHA_PLAT },
      { email: "fora@sysgc.com.br", senha: SENHA_PLAT },
      { email: EMAIL, senha: "x".repeat(500) },
      { email: "nao-e-um-email", senha: SENHA_PLAT },
    ];
    for (const [i, t] of tentativas.entries()) {
      expect(await loginPlataformaAction(t), `tentativa ${i}`).toEqual({ sucesso: false, erro: ERRO_GENERICO });
      // cada tentativa vem de um IP/conta diferentes só para não esbarrar no bloqueio; o resultado interno também é único
    }
    expect(ambiente.definidos).toHaveLength(0);
    expect(await sessoesPlat()).toBe(0);
    const r = await autenticarPlataforma({ email: "ninguem@sysgc.com.br", senha: "qualquer-coisa", ip: "10.9.9.9" });
    expect(r).toEqual({ ok: false, motivo: "credenciais" });
  });

  it("a auditoria das falhas não guarda e-mail digitado nem senha: só um identificador não reversível", async () => {
    await criarAdmin();
    await loginPlataformaAction({ email: "Tentativa.Secreta@exemplo.com", senha: "SenhaDigitada-123" });
    await loginPlataformaAction({ email: EMAIL, senha: "SenhaErrada-456" });
    const linhas = await auditoria("LOGIN_FALHA");
    expect(linhas).toHaveLength(2);
    const texto = JSON.stringify(linhas);
    for (const segredo of ["Tentativa.Secreta", "tentativa.secreta", "exemplo.com", "SenhaDigitada", "SenhaErrada", SENHA_PLAT]) expect(texto).not.toContain(segredo);
    expect(linhas[0].identificador).toMatch(/^[0-9a-f]{32}$/);
    expect(linhas[1].administrador_id).not.toBeNull(); // conta existente: o id aparece, o e-mail não
  });

  it("limitação de tentativas: bloqueia a conta mesmo com a senha certa; e é INDEPENDENTE do login operacional (nos dois sentidos)", async () => {
    await criarAdmin();
    const { usuario } = await usuarioOperacional("dono@loja.com");
    const IP = "10.8.8.8";

    let bloqueou = false;
    for (let i = 0; i < 12 && !bloqueou; i++) {
      const r = await autenticarPlataforma({ email: EMAIL, senha: `errada-${i}`, ip: IP });
      if (!r.ok && r.motivo === "bloqueado") bloqueou = true;
    }
    expect(bloqueou).toBe(true);
    const certa = await autenticarPlataforma({ email: EMAIL, senha: SENHA_PLAT, ip: IP });
    expect(certa).toMatchObject({ ok: false, motivo: "bloqueado" });
    expect((await auditoria("LOGIN_BLOQUEADO")).length).toBeGreaterThan(0);

    // o bloqueio da plataforma NÃO afeta o login operacional (mesmo IP)
    expect((await autenticar({ email: usuario.email, senha: SENHA_LOJA, ip: IP })).ok).toBe(true);

    // e o inverso: esgotar o limite operacional do IP e da conta não afeta a plataforma
    await limparTudo();
    await criarAdmin();
    await usuarioOperacional("dono@loja.com");
    let opBloqueou = false;
    for (let i = 0; i < 30 && !opBloqueou; i++) {
      const r = await autenticar({ email: `alvo${i}@loja.com`, senha: "errada-qualquer", ip: IP });
      if (!r.ok && r.motivo === "bloqueado") opBloqueou = true;
    }
    for (let i = 0; i < 8; i++) await autenticar({ email: "dono@loja.com", senha: `errada-${i}`, ip: IP });
    expect((await autenticar({ email: "dono@loja.com", senha: SENHA_LOJA, ip: IP })).ok).toBe(false); // operacional bloqueado
    expect(opBloqueou).toBe(true);
    const plat = await autenticarPlataforma({ email: EMAIL, senha: SENHA_PLAT, ip: IP });
    expect(plat.ok).toBe(true); // contadores da plataforma são outros
  });

  it("login bem-sucedido zera o contador da conta", async () => {
    await criarAdmin();
    for (let i = 0; i < 3; i++) await autenticarPlataforma({ email: EMAIL, senha: `errada-${i}`, ip: "10.7.7.7" });
    expect((await autenticarPlataforma({ email: EMAIL, senha: SENHA_PLAT, ip: "10.7.7.7" })).ok).toBe(true);
    for (let i = 0; i < 3; i++) expect((await autenticarPlataforma({ email: EMAIL, senha: `errada2-${i}`, ip: "10.7.7.7" })).ok).toBe(false);
    expect((await autenticarPlataforma({ email: EMAIL, senha: SENHA_PLAT, ip: "10.7.7.7" })).ok).toBe(true);
  });
});

describe("expiração da sessão da plataforma", () => {
  it("2 horas de inatividade: vale até o limite e expira logo depois (e a linha é apagada)", async () => {
    const admin = await criarAdmin();
    const T0 = new Date("2026-06-01T10:00:00Z");
    const { token } = await criarSessaoPlataforma(admin.id, {}, T0);
    const s = await prisma.sessaoPlataforma.findFirstOrThrow();
    expect(s.expira_em.getTime() - T0.getTime()).toBe(PLATAFORMA_INATIVIDADE_MS);
    expect(s.expira_absoluta_em.getTime() - T0.getTime()).toBe(PLATAFORMA_ABSOLUTA_MS);

    expect(await validarSessaoPlataforma(token, new Date(T0.getTime() + 2 * HORA - 1))).not.toBeNull();
    // (a validação acima renovou; para testar o limite exato usa-se outra sessão sem renovação)
    const { token: t2 } = await criarSessaoPlataforma(admin.id, {}, T0);
    expect(await validarSessaoPlataforma(t2, new Date(T0.getTime() + 2 * HORA))).toBeNull(); // exatamente 2 h: expirada
    expect(await prisma.sessaoPlataforma.count({ where: { token_hash: hashToken(t2) } })).toBe(0);
    expect(await validarSessaoPlataforma(t2, new Date(T0.getTime() + 1 * MIN))).toBeNull(); // já apagada
  });

  it("a atividade renova a janela de 2 h (gravando no máximo a cada 5 min)", async () => {
    const admin = await criarAdmin();
    const T0 = new Date("2026-06-01T10:00:00Z");
    const { token } = await criarSessaoPlataforma(admin.id, {}, T0);
    const antes = (await prisma.sessaoPlataforma.findFirstOrThrow()).ultimo_uso_em.getTime();
    await validarSessaoPlataforma(token, new Date(T0.getTime() + 2 * MIN)); // < 5 min: não grava
    expect((await prisma.sessaoPlataforma.findFirstOrThrow()).ultimo_uso_em.getTime()).toBe(antes);
    expect(await validarSessaoPlataforma(token, new Date(T0.getTime() + 90 * MIN))).not.toBeNull(); // renova
    const renovada = await prisma.sessaoPlataforma.findFirstOrThrow();
    expect(renovada.expira_em.getTime()).toBe(T0.getTime() + 90 * MIN + 2 * HORA);
    // 2 h após a renovação sem atividade: expira
    expect(await validarSessaoPlataforma(token, new Date(T0.getTime() + 90 * MIN + 2 * HORA))).toBeNull();
  });

  it("8 horas de duração absoluta: mesmo com uso contínuo a sessão termina, e a janela de inatividade nunca passa do teto", async () => {
    const admin = await criarAdmin();
    const T0 = new Date("2026-06-01T08:00:00Z");
    const { token } = await criarSessaoPlataforma(admin.id, {}, T0);
    for (let m = 90; m <= 450; m += 90) {
      expect(await validarSessaoPlataforma(token, new Date(T0.getTime() + m * MIN)), `${m} min`).not.toBeNull();
    }
    // aos 450 min (7 h 30) a inatividade renovada seria 9 h 30: o teto de 8 h limita
    const s = await prisma.sessaoPlataforma.findFirstOrThrow();
    expect(s.expira_em.getTime()).toBe(T0.getTime() + PLATAFORMA_ABSOLUTA_MS);
    expect(await validarSessaoPlataforma(token, new Date(T0.getTime() + 8 * HORA - 1))).not.toBeNull();
    expect(await validarSessaoPlataforma(token, new Date(T0.getTime() + 8 * HORA))).toBeNull();
    expect(await sessoesPlat()).toBe(0);
  });

  it("a sessão da plataforma (8 h) é bem mais curta que a operacional (7 dias)", () => {
    expect(PLATAFORMA_ABSOLUTA_MS).toBeLessThan(SESSAO_ABSOLUTA_MS);
  });
});

describe("logout e revogação", () => {
  it("logout: apaga a sessão no banco, limpa o cookie e audita; o token deixa de valer", async () => {
    const admin = await criarAdmin();
    const token = await loginPlat();
    ambiente.cookies.set(COOKIE_PLATAFORMA, token);
    expect(await logoutPlataformaAction()).toEqual({ sucesso: true });
    expect(await sessoesPlat()).toBe(0);
    expect(ambiente.cookies.has(COOKIE_PLATAFORMA)).toBe(false);
    expect(await validarSessaoPlataforma(token)).toBeNull();
    expect((await auditoria("LOGOUT")).map((a) => a.administrador_id)).toEqual([admin.id]);
  });

  it("logout sem cookie ou com token inexistente é inofensivo", async () => {
    await criarAdmin();
    expect(await logoutPlataformaAction()).toEqual({ sucesso: true });
    ambiente.cookies.set(COOKIE_PLATAFORMA, "token-que-nao-existe");
    expect(await logoutPlataformaAction()).toEqual({ sucesso: true });
    expect(await auditoria("LOGOUT")).toHaveLength(0);
  });

  it("revogar as sessões de um administrador não toca nas de outro nem nas operacionais", async () => {
    const a = await criarAdmin();
    const b = await criarAdmin("outro@sysgc.com.br");
    const op = await usuarioOperacional();
    const ta = await loginPlat(EMAIL);
    const tb = await loginPlat("outro@sysgc.com.br");
    expect(await revogarSessoesDoAdministrador(a.id)).toBe(1);
    expect(await validarSessaoPlataforma(ta)).toBeNull();
    expect(await validarSessaoPlataforma(tb)).not.toBeNull();
    expect(await validarSessao(op.token)).not.toBeNull();
    void b;
  });

  it("trocar a senha revoga TODAS as sessões (inclusive a atual), exige a senha atual e audita; a senha antiga deixa de valer", async () => {
    const admin = await criarAdmin();
    const tokens = [await loginPlat(EMAIL, SENHA_PLAT, "10.1.1.1"), await loginPlat(EMAIL, SENHA_PLAT, "10.1.1.2"), await loginPlat(EMAIL, SENHA_PLAT, "10.1.1.3")];
    expect(await sessoesPlat()).toBe(3);

    // senha atual errada: nada muda
    expect(await trocarSenhaPlataforma({ administradorId: admin.id, senhaAtual: "errada-errada-1", novaSenha: SENHA_NOVA })).toMatchObject({ ok: false, motivo: "senha_atual" });
    expect(await sessoesPlat()).toBe(3);
    // política: nova senha curta/fraca; igual à atual
    expect(await trocarSenhaPlataforma({ administradorId: admin.id, senhaAtual: SENHA_PLAT, novaSenha: "curta1" })).toMatchObject({ ok: false, motivo: "politica" });
    expect(await trocarSenhaPlataforma({ administradorId: admin.id, senhaAtual: SENHA_PLAT, novaSenha: SENHA_PLAT })).toMatchObject({ ok: false, motivo: "igual" });
    expect(await sessoesPlat()).toBe(3);

    expect(await trocarSenhaPlataforma({ administradorId: admin.id, senhaAtual: SENHA_PLAT, novaSenha: SENHA_NOVA, ip: "10.1.1.1" })).toEqual({ ok: true, sessoesRevogadas: 3 });
    expect(await sessoesPlat()).toBe(0);
    for (const t of tokens) expect(await validarSessaoPlataforma(t)).toBeNull();
    expect(await autenticarPlataforma({ email: EMAIL, senha: SENHA_PLAT, ip: "10.1.1.9" })).toMatchObject({ ok: false });
    expect((await autenticarPlataforma({ email: EMAIL, senha: SENHA_NOVA, ip: "10.1.1.9" })).ok).toBe(true);
    const [linha] = await auditoria("SENHA_ALTERADA");
    expect(linha).toMatchObject({ administrador_id: admin.id, detalhes: { sessoesRevogadas: 3 } });
    expect(JSON.stringify(await auditoria())).not.toContain(SENHA_NOVA);
    expect(await verificarSenha(SENHA_NOVA, (await prisma.administradorPlataforma.findUniqueOrThrow({ where: { id: admin.id } })).senha_hash)).toBe(true);
  });

  it("troca de senha: tentativas de senha atual errada são limitadas", async () => {
    const admin = await criarAdmin();
    let bloqueou = false;
    for (let i = 0; i < 10 && !bloqueou; i++) {
      const r = await trocarSenhaPlataforma({ administradorId: admin.id, senhaAtual: `errada-numero-${i}`, novaSenha: SENHA_NOVA });
      if (!r.ok && r.motivo === "bloqueado") bloqueou = true;
    }
    expect(bloqueou).toBe(true);
    expect(await trocarSenhaPlataforma({ administradorId: admin.id, senhaAtual: SENHA_PLAT, novaSenha: SENHA_NOVA })).toMatchObject({ ok: false, motivo: "bloqueado" });
  });

  it("a Server Action de troca de senha: exige sessão da plataforma, encerra tudo, limpa o cookie e manda para o login", async () => {
    await criarAdmin();
    expect(await trocarSenhaPlataformaAction({ senhaAtual: SENHA_PLAT, novaSenha: SENHA_NOVA, confirmacao: SENHA_NOVA })).toMatchObject({ sucesso: false, erro: expect.stringMatching(/sessão da plataforma/i) });
    const token = await loginPlat();
    await loginPlat(EMAIL, SENHA_PLAT, "10.1.1.7");
    ambiente.cookies.set(COOKIE_PLATAFORMA, token);
    expect(await trocarSenhaPlataformaAction({ senhaAtual: SENHA_PLAT, novaSenha: SENHA_NOVA, confirmacao: "diferente" })).toMatchObject({ sucesso: false });
    expect(await sessoesPlat()).toBe(2);
    expect(await trocarSenhaPlataformaAction({ senhaAtual: SENHA_PLAT, novaSenha: SENHA_NOVA, confirmacao: SENHA_NOVA })).toEqual({ sucesso: true, destino: "/plataforma/login" });
    expect(await sessoesPlat()).toBe(0);
    expect(ambiente.cookies.has(COOKIE_PLATAFORMA)).toBe(false);
  });

  it("desativar o administrador revoga TODAS as sessões, impede novo login e mantém a linha (a auditoria continua apontando para ela)", async () => {
    const admin = await criarAdmin();
    const t1 = await loginPlat(EMAIL, SENHA_PLAT, "10.1.1.1");
    const t2 = await loginPlat(EMAIL, SENHA_PLAT, "10.1.1.2");
    expect(await desativarAdministradorPlataforma({ email: EMAIL })).toEqual({ id: admin.id, sessoesRevogadas: 2 });
    expect(await sessoesPlat()).toBe(0);
    expect(await validarSessaoPlataforma(t1)).toBeNull();
    expect(await validarSessaoPlataforma(t2)).toBeNull();
    expect((await prisma.administradorPlataforma.findUniqueOrThrow({ where: { id: admin.id } })).ativo).toBe(false);
    expect(await autenticarPlataforma({ email: EMAIL, senha: SENHA_PLAT, ip: "10.1.1.9" })).toMatchObject({ ok: false, motivo: "credenciais" });
    expect((await auditoria("ADMIN_DESATIVADO")).map((a) => a.administrador_id)).toEqual([admin.id]);
    await expect(desativarAdministradorPlataforma({ email: "ninguem@sysgc.com.br" })).rejects.toBeInstanceOf(ErroPlataforma);
  });

  it("um administrador desativado com sessão ainda existente (ex.: alteração direta no banco) é recusado na validação", async () => {
    const admin = await criarAdmin();
    const token = await loginPlat();
    await prisma.administradorPlataforma.update({ where: { id: admin.id }, data: { ativo: false } });
    expect(await validarSessaoPlataforma(token)).toBeNull();
    expect(await sessoesPlat()).toBe(0);
  });

  it("recuperação excepcional: redefine a senha, reativa e revoga todas as sessões", async () => {
    const admin = await criarAdmin(EMAIL, { ativo: false });
    const sessaoAntiga = await criarSessaoPlataforma(admin.id, {});
    const r = await recuperarAdministradorPlataforma({ email: EMAIL, senha: SENHA_NOVA });
    expect(r).toEqual({ id: admin.id, sessoesRevogadas: 1 });
    expect(await validarSessaoPlataforma(sessaoAntiga.token)).toBeNull();
    expect((await autenticarPlataforma({ email: EMAIL, senha: SENHA_NOVA, ip: "10.1.1.4" })).ok).toBe(true);
    expect((await auditoria("SENHA_RECUPERADA")).length).toBe(1);
    await expect(recuperarAdministradorPlataforma({ email: "outro@sysgc.com.br", senha: SENHA_NOVA })).rejects.toMatchObject({ codigo: "ADMIN_INEXISTENTE" });
    await expect(recuperarAdministradorPlataforma({ email: "fora@exemplo.com", senha: SENHA_NOVA })).rejects.toMatchObject({ codigo: "EMAIL_NAO_AUTORIZADO" });
  });
});

// =========================================================================== provisionamento
describe("criação do primeiro administrador da plataforma", () => {
  it("cria com Argon2id, audita, e a senha nunca é gravada em claro", async () => {
    const criado = await criarAdministradorPlataforma({ email: ` ${EMAIL.toUpperCase()} `, nome: "  Gestor SYSGC ", senha: SENHA_PLAT });
    const linha = await prisma.administradorPlataforma.findUniqueOrThrow({ where: { id: criado.id } });
    expect(linha).toMatchObject({ email: EMAIL, nome: "Gestor SYSGC", ativo: true });
    expect(linha.senha_hash.startsWith("$argon2id$")).toBe(true);
    expect(linha.senha_hash).not.toContain(SENHA_PLAT);
    expect(await verificarSenha(SENHA_PLAT, linha.senha_hash)).toBe(true);
    expect((await auditoria("ADMIN_CRIADO")).map((a) => a.administrador_id)).toEqual([criado.id]);
    expect(JSON.stringify(await auditoria())).not.toContain(SENHA_PLAT);
  });

  it("recusa: e-mail fora de PLATAFORMA_ADMIN_EMAILS, variável ausente, senha fraca (< 14), nome/e-mail inválidos", async () => {
    await expect(criarAdministradorPlataforma({ email: "intruso@exemplo.com", nome: "Intruso", senha: SENHA_PLAT })).rejects.toMatchObject({ codigo: "EMAIL_NAO_AUTORIZADO" });
    delete process.env.PLATAFORMA_ADMIN_EMAILS;
    await expect(criarAdministradorPlataforma({ email: EMAIL, nome: "Gestor", senha: SENHA_PLAT })).rejects.toMatchObject({ codigo: "EMAIL_NAO_AUTORIZADO" });
    process.env.PLATAFORMA_ADMIN_EMAILS = EMAIL;
    await expect(criarAdministradorPlataforma({ email: EMAIL, nome: "Gestor", senha: "Curta123456" })).rejects.toMatchObject({ codigo: "SENHA_FRACA" });
    await expect(criarAdministradorPlataforma({ email: "invalido", nome: "Gestor", senha: SENHA_PLAT })).rejects.toMatchObject({ codigo: "EMAIL_INVALIDO" });
    await expect(criarAdministradorPlataforma({ email: EMAIL, nome: " ", senha: SENHA_PLAT })).rejects.toMatchObject({ codigo: "NOME_INVALIDO" });
    expect(await prisma.administradorPlataforma.count()).toBe(0);
  });

  it("recusa quando já existe administrador ativo (a recuperação é excepcional e separada)", async () => {
    await criarAdmin();
    await expect(criarAdministradorPlataforma({ email: "outro@sysgc.com.br", nome: "Outro", senha: SENHA_PLAT })).rejects.toMatchObject({ codigo: "ADMIN_JA_EXISTE" });
    expect(await prisma.administradorPlataforma.count()).toBe(1);
  });

  it("recusa reaproveitar o e-mail de um usuário operacional de conveniência (identidades independentes) e não altera esse usuário", async () => {
    process.env.PLATAFORMA_ADMIN_EMAILS = "dono@loja.com";
    const op = await criarUsuarioDeTeste({ nome: "Dono da Loja", email: "dono@loja.com", senha: SENHA_LOJA, papel: "admin" });
    await expect(criarAdministradorPlataforma({ email: "dono@loja.com", nome: "Dono", senha: SENHA_PLAT })).rejects.toMatchObject({ codigo: "EMAIL_OPERACIONAL" });
    expect(await prisma.administradorPlataforma.count()).toBe(0);
    expect(await prisma.usuario.findUniqueOrThrow({ where: { id: op.id } })).toMatchObject({ email: "dono@loja.com", papel: "admin", ativo: true });
  });

  it("transição deliberada: com a conta operacional DESATIVADA (preservada) o mesmo e-mail pode virar administrador da plataforma, e a conta antiga não autentica mais", async () => {
    process.env.PLATAFORMA_ADMIN_EMAILS = "dono@loja.com";
    const op = await criarUsuarioDeTeste({ nome: "Dono da Loja", email: "dono@loja.com", senha: SENHA_LOJA, papel: "admin" });
    await prisma.usuario.update({ where: { id: op.id }, data: { ativo: false } });
    const criado = await criarAdministradorPlataforma({ email: "dono@loja.com", nome: "Dono", senha: SENHA_PLAT });
    expect(criado.email).toBe("dono@loja.com");
    expect(await prisma.usuario.findUniqueOrThrow({ where: { id: op.id } })).toMatchObject({ email: "dono@loja.com", ativo: false }); // preservada
    const login = await autenticarPlataforma({ email: "dono@loja.com", senha: SENHA_PLAT, ip: "10.0.0.9" });
    expect(login.ok).toBe(true);
    const antigo = await autenticar({ email: "dono@loja.com", senha: SENHA_LOJA, ip: "10.0.0.9" });
    expect(antigo.ok).toBe(false);
  });

  it("defesa em profundidade: mesmo uma linha operacional ATIVA com o e-mail da plataforma (legado/alteração direta) não autentica, não mantém sessão nem recupera senha, e não pode ser reativada", async () => {
    process.env.PLATAFORMA_ADMIN_EMAILS = "dono@loja.com";
    const { usuario: op, token } = await usuarioOperacional("dono@loja.com"); // sessão operacional anterior à criação do admin
    await prisma.usuario.update({ where: { id: op.id }, data: { ativo: false } });
    await criarAdministradorPlataforma({ email: "dono@loja.com", nome: "Dono", senha: SENHA_PLAT });
    await prisma.usuario.update({ where: { id: op.id }, data: { ativo: true } }); // simula reativação direta no banco
    expect((await autenticar({ email: "dono@loja.com", senha: SENHA_LOJA, ip: "10.0.0.7" })).ok).toBe(false);
    expect(await validarSessao(token)).toBeNull(); // a sessão antiga também deixa de valer
    const enviar = vi.fn(async () => ({ enviado: true }) as never);
    expect((await solicitarRecuperacao({ email: "dono@loja.com", ip: "10.0.0.7" }, enviar)).envio).toBeNull();
    expect(enviar).not.toHaveBeenCalled();
    // a identidade da plataforma continua entrando normalmente, e a linha operacional foi preservada
    expect((await autenticarPlataforma({ email: "dono@loja.com", senha: SENHA_PLAT, ip: "10.0.0.8" })).ok).toBe(true);
    expect(await prisma.usuario.count({ where: { email: "dono@loja.com" } })).toBe(1);
    // reativar pelo serviço de usuários também é recusado
    await prisma.usuario.update({ where: { id: op.id }, data: { ativo: false } });
    await expect(definirAtivo(op.id, true, op.id)).rejects.toThrow(/plataforma SYSGC/);
    expect(await prisma.usuario.findUniqueOrThrow({ where: { id: op.id } })).toMatchObject({ ativo: false });
  });

  it("criar o administrador da plataforma não cria nem altera usuários operacionais", async () => {
    await usuarioOperacional();
    const antes = await prisma.usuario.count();
    await criarAdministradorPlataforma({ email: EMAIL, nome: "Gestor", senha: SENHA_PLAT });
    expect(await prisma.usuario.count()).toBe(antes);
  });

  it("o script se recusa a rodar sem terminal interativo (a senha só pode ser digitada em prompt oculto) e não cria nada", () => {
    const r = spawnSync(process.execPath, ["node_modules/tsx/dist/cli.mjs", "scripts/criar-admin-plataforma.ts", "--email", EMAIL, "--nome", "Gestor"], {
      env: { ...process.env, DATABASE_URL: process.env.TEST_DATABASE_URL!, ADMIN_SENHA: SENHA_PLAT, SYSGC_SENHA: SENHA_PLAT },
      encoding: "utf8",
      input: "",
    });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/terminal interativo/i);
    expect(r.stdout + r.stderr).not.toContain(SENHA_PLAT);
  });

  it("o script de desativação também recusa sem banco configurado", () => {
    const env = { ...process.env };
    delete env.DATABASE_URL;
    const r = spawnSync(process.execPath, ["node_modules/tsx/dist/cli.mjs", "scripts/desativar-admin-plataforma.ts", "--email", EMAIL], { env, encoding: "utf8", input: "" });
    expect(r.status).not.toBe(0);
  });
});

// =========================================================================== isolamento cruzado
describe("isolamento: a sessão operacional NÃO abre a plataforma", () => {
  const argsFalsos: Record<string, unknown[]> = {
    listarPlataformaAction: [],
    definirPlanoAction: [{ codigo: "ANUAL", valorCentavos: 1, motivo: "tentando mudar o preço" }],
    aplicarOverrideAction: [{ assinaturaId: "x", estado: "LIBERADA", motivo: "liberar a própria assinatura", ate: "2026-03-10" }],
    concederCortesiaAction: [{ assinaturaId: "x", dias: 3, justificativa: "tentativa de cortesia própria" }],
    removerOverrideAction: [{ assinaturaId: "x", motivo: "remover o bloqueio por conta própria" }],
    conciliarAssinaturaAction: ["x"],
    reprocessarEventoAction: ["x"],
    aprovarCancelamentoAction: [{ assinaturaId: "x", efetivoEm: "2026-03-10", justificativa: "cancelar a própria assinatura" }],
  };

  it("administrador e operador da loja, logados, são recusados em TODAS as ações da plataforma, sem deixar rastro", async () => {
    await criarAdmin();
    const exportadas = Object.keys(acoesAdmin).filter((k) => typeof (acoesAdmin as Record<string, unknown>)[k] === "function").sort();
    expect(exportadas).toEqual(Object.keys(argsFalsos).sort()); // se surgir ação nova, este teste obriga a incluí-la aqui
    for (const papel of ["admin", "operador"] as const) {
      await prisma.$executeRawUnsafe('TRUNCATE TABLE "sessoes", "usuarios" RESTART IDENTITY CASCADE');
      ambiente.cookies.clear();
      const op = await usuarioOperacional(`${papel}@loja.com`, papel);
      ambiente.cookies.set(COOKIE_SESSAO, op.token);
      expect((await verificarAcesso(papel === "admin" ? "admin" : "usuario")).ok).toBe(true); // a sessão operacional é válida de verdade
      for (const nome of exportadas) {
        const r = await (acoesAdmin as unknown as Record<string, (...a: unknown[]) => Promise<{ sucesso: boolean }>>)[nome](...argsFalsos[nome]);
        expect(r.sucesso, `${papel} → ${nome}`).toBe(false);
      }
    }
    expect(await prisma.licencaHistorico.count()).toBe(0);
    expect(await prisma.auditoriaPlataforma.count({ where: { evento: { not: "LOGIN_OK" } } })).toBe(0);
  });

  it("os guardas da plataforma não enxergam a sessão operacional; a página dá 404 para quem só tem sessão de conveniência", async () => {
    await criarAdmin();
    const op = await usuarioOperacional();
    ambiente.cookies.set(COOKIE_SESSAO, op.token);
    expect(await obterSessaoPlataformaAtual()).toBeNull();
    expect(await verificarAcessoPlataforma()).toMatchObject({ ok: false });
    await expect(exigirPlataforma()).rejects.toThrow("NOT_FOUND");
    expect(await trocarSenhaPlataformaAction({ senhaAtual: SENHA_LOJA, novaSenha: SENHA_NOVA, confirmacao: SENHA_NOVA })).toMatchObject({ sucesso: false });
  });

  it("o token operacional colocado no cookie da plataforma (cookie copiado) é rejeitado", async () => {
    await criarAdmin();
    const op = await usuarioOperacional();
    ambiente.cookies.set(COOKIE_PLATAFORMA, op.token);
    expect(await obterSessaoPlataformaAtual()).toBeNull();
    expect(await validarSessaoPlataforma(op.token)).toBeNull();
    expect((await verificarAcessoPlataforma()).ok).toBe(false);
    await expect(exigirPlataforma()).rejects.toThrow("REDIRECT:/plataforma/login"); // há cookie da plataforma (inválido): vai ao login, não é 404
  });
});

describe("isolamento: a sessão da plataforma NÃO abre o lado operacional (PDV, estoque, usuários, backup, assinatura)", () => {
  it("só com o cookie da plataforma, TODOS os guardas operacionais recusam", async () => {
    await criarAdmin();
    await usuarioOperacional();
    const token = await loginPlat();
    ambiente.cookies.clear();
    ambiente.cookies.set(COOKIE_PLATAFORMA, token);
    expect((await verificarAcessoPlataforma()).ok).toBe(true); // a sessão da plataforma é válida de verdade

    expect(await obterSessaoAtual()).toBeNull();
    expect((await verificarAcesso()).ok).toBe(false);
    expect((await verificarAcesso("admin")).ok).toBe(false);
    expect((await verificarAcesso("usuario", { licenca: "isento" })).ok).toBe(false);
    await expect(exigirSessao()).rejects.toThrow("REDIRECT:/login");
    await expect(exigirAdmin()).rejects.toThrow("REDIRECT:/login");
    await expect(exigirSessao({ permitirSuspensa: true })).rejects.toThrow("REDIRECT:/login");
  });

  it("as Server Actions operacionais reais recusam (cliente, backup, usuários, assinatura do cliente)", async () => {
    await criarAdmin();
    await usuarioOperacional();
    const token = await loginPlat();
    ambiente.cookies.clear();
    ambiente.cookies.set(COOKIE_PLATAFORMA, token);
    const clientesAntes = await prisma.cliente.count();
    expect((await criarClienteAction({ nome: "Fulano" }, "1234")).sucesso).toBe(false);
    expect((await gerarBackupAction()).sucesso).toBe(false);
    expect((await alterarAtivoUsuarioAction("00000000-0000-0000-0000-000000000000", false)).sucesso).toBe(false);
    expect((await obterPainelAssinaturaAction()).sucesso).toBe(false);
    expect(await prisma.cliente.count()).toBe(clientesAntes);
  });

  it("o token da plataforma colocado no cookie operacional (cookie copiado) é rejeitado", async () => {
    await criarAdmin();
    const token = await loginPlat();
    ambiente.cookies.set(COOKIE_SESSAO, token);
    expect(await validarSessao(token)).toBeNull();
    expect(await obterSessaoAtual()).toBeNull();
    expect((await verificarAcesso()).ok).toBe(false);
  });

  it("com os DOIS cookies, cada lado olha só o seu: perder um não dá acesso ao outro", async () => {
    await criarAdmin();
    const op = await usuarioOperacional();
    const token = await loginPlat();
    ambiente.cookies.set(COOKIE_SESSAO, op.token);
    ambiente.cookies.set(COOKIE_PLATAFORMA, token);
    expect((await verificarAcesso("admin")).ok).toBe(true);
    expect((await verificarAcessoPlataforma()).ok).toBe(true);
    // a sessão da plataforma é revogada: o lado operacional continua, a plataforma cai
    await revogarSessoesDoAdministrador((await prisma.administradorPlataforma.findFirstOrThrow()).id);
    expect((await verificarAcessoPlataforma()).ok).toBe(false);
    expect((await verificarAcesso("admin")).ok).toBe(true);
    // a sessão operacional é revogada: a plataforma (nova) continua, o operacional cai
    const novo = await loginPlat(EMAIL, SENHA_PLAT, "10.5.5.5");
    ambiente.cookies.set(COOKIE_PLATAFORMA, novo);
    await prisma.sessao.deleteMany({});
    expect((await verificarAcesso("admin")).ok).toBe(false);
    expect((await verificarAcessoPlataforma()).ok).toBe(true);
  });
});

describe("tokens forjados e guardas da plataforma", () => {
  it("tokens inventados, vazios, enormes ou com a forma errada nunca autenticam", async () => {
    await criarAdmin();
    await loginPlat();
    for (const t of ["", " ", "abc", "a".repeat(43), "a".repeat(201), "../../etc/passwd", "' OR 1=1 --", "null", "undefined", hashToken("x")]) {
      expect(await validarSessaoPlataforma(t), JSON.stringify(t)).toBeNull();
    }
    expect(await validarSessaoPlataforma(undefined)).toBeNull();
    expect(await validarSessaoPlataforma(null)).toBeNull();
    // o hash gravado no banco NÃO serve como token (o banco guarda só o SHA-256 do token)
    const { token_hash } = await prisma.sessaoPlataforma.findFirstOrThrow();
    expect(await validarSessaoPlataforma(token_hash)).toBeNull();
  });

  it("exigirPlataforma: sem cookies → login; sessão válida → devolve o administrador; token vencido → login", async () => {
    const admin = await criarAdmin();
    await expect(exigirPlataforma()).rejects.toThrow("REDIRECT:/plataforma/login");
    const token = await loginPlat();
    ambiente.cookies.set(COOKIE_PLATAFORMA, token);
    expect((await exigirPlataforma()).administrador.id).toBe(admin.id);
    await prisma.sessaoPlataforma.updateMany({ data: { expira_em: new Date(Date.now() - 1000) } });
    await expect(exigirPlataforma()).rejects.toThrow("REDIRECT:/plataforma/login");
  });

  it("remover o e-mail de PLATAFORMA_ADMIN_EMAILS tira o acesso na hora, mesmo com sessão aberta; sem a variável ninguém acessa", async () => {
    await criarAdmin();
    const token = await loginPlat();
    ambiente.cookies.set(COOKIE_PLATAFORMA, token);
    expect((await verificarAcessoPlataforma()).ok).toBe(true);
    process.env.PLATAFORMA_ADMIN_EMAILS = "outro@sysgc.com.br";
    expect((await verificarAcessoPlataforma()).ok).toBe(false);
    expect((await acoesAdmin.listarPlataformaAction()).sucesso).toBe(false);
    delete process.env.PLATAFORMA_ADMIN_EMAILS;
    expect((await verificarAcessoPlataforma()).ok).toBe(false);
    process.env.PLATAFORMA_ADMIN_EMAILS = "   ";
    expect((await verificarAcessoPlataforma()).ok).toBe(false);
    expect(await autenticarPlataforma({ email: EMAIL, senha: SENHA_PLAT, ip: "10.6.6.6" })).toMatchObject({ ok: false, motivo: "credenciais" });
    process.env.PLATAFORMA_ADMIN_EMAILS = EMAIL;
    expect((await verificarAcessoPlataforma()).ok).toBe(true); // a sessão não foi apagada: voltar à lista restabelece
  });

  it("com sessão da plataforma válida, as ações administrativas funcionam e gravam o administrador da PLATAFORMA como responsável", async () => {
    const admin = await criarAdmin();
    const token = await loginPlat();
    ambiente.cookies.set(COOKIE_PLATAFORMA, token);
    const r = await acoesAdmin.listarPlataformaAction();
    expect(r.sucesso).toBe(true);
    expect(r.assinaturas).toEqual([]);
    await prisma.plano.upsert({ where: { codigo: "MENSAL" }, update: { valor_centavos: 9900 }, create: { codigo: "MENSAL", nome: "Plano mensal", valor_centavos: 9900 } });
    const mudar = await acoesAdmin.definirPlanoAction({ codigo: "MENSAL", valorCentavos: 12345, motivo: "ajuste de preço aprovado em reunião" });
    expect(mudar.sucesso).toBe(true);
    expect((await prisma.plano.findUniqueOrThrow({ where: { codigo: "MENSAL" } })).valor_centavos).toBe(12345);
    const historico = await prisma.licencaHistorico.findMany({ where: { acao: "PLANO_ALTERADO" } });
    expect(historico).toHaveLength(1);
    expect(historico[0].usuario_id).toBe(admin.id); // o responsável é o administrador da PLATAFORMA, vindo da sessão
    await prisma.$executeRawUnsafe('TRUNCATE TABLE "planos" CASCADE');
  });
});

describe("auditoria somente de acréscimo e sem segredos", () => {
  it("o banco recusa UPDATE, DELETE e alterações em massa na auditoria", async () => {
    const admin = await criarAdmin();
    await loginPlat();
    const [linha] = await auditoria("LOGIN_OK");
    await expect(prisma.auditoriaPlataforma.update({ where: { id: linha.id }, data: { evento: "LOGOUT" } })).rejects.toThrow();
    await expect(prisma.auditoriaPlataforma.delete({ where: { id: linha.id } })).rejects.toThrow();
    await expect(prisma.auditoriaPlataforma.deleteMany({})).rejects.toThrow();
    await expect(prisma.auditoriaPlataforma.updateMany({ data: { ip: "x" } })).rejects.toThrow();
    expect((await auditoria("LOGIN_OK"))[0].evento).toBe("LOGIN_OK");
    void admin;
  });

  it("o banco recusa eventos desconhecidos", async () => {
    await expect(prisma.auditoriaPlataforma.create({ data: { evento: "EVENTO_INVENTADO" } })).rejects.toThrow();
  });

  it("nenhuma linha de auditoria, sessão ou administrador guarda senha, token ou o hash da senha em lugar indevido", async () => {
    const admin = await criarAdmin();
    const token = await loginPlat();
    await trocarSenhaPlataforma({ administradorId: admin.id, senhaAtual: SENHA_PLAT, novaSenha: SENHA_NOVA });
    const texto = JSON.stringify(await auditoria());
    for (const segredo of [SENHA_PLAT, SENHA_NOVA, token, "$argon2"]) expect(texto).not.toContain(segredo);
    const sessoes = JSON.stringify(await prisma.sessaoPlataforma.findMany());
    expect(sessoes).not.toContain(token);
  });

  it("o e-mail do administrador é sempre minúsculo no banco (CHECK)", async () => {
    await expect(prisma.administradorPlataforma.create({ data: { email: "MAIUSCULO@SYSGC.COM.BR", nome: "X Y", senha_hash: "h" } })).rejects.toThrow();
  });
});
