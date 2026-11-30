"use client";

import Link from "next/link";
import Image from "next/image";
import { usePathname } from "next/navigation";
import { useSessao } from "@/components/auth/SessaoProvider";
import { BotaoSair } from "@/components/auth/BotaoSair";
import { IndicadorRevisao } from "@/components/vendas/IndicadorRevisao";
import { SysgcLogo } from "@/components/suporte/SysgcLogo";
import { SYSGC } from "@/lib/sysgc";
import {
  ShoppingCart,
  Boxes,
  Receipt,
  Tags,
  Layers,
  Truck,
  Users,
  Contact2,
  LayoutDashboard,
  FileBarChart2,
  History,
  RefreshCw,
  DatabaseBackup,
  UserCog,
  ClipboardCheck,
  LifeBuoy,
  BadgeCheck,
  WalletCards,
  Landmark,
  ChevronLeft,
  ChevronRight,
  X,
  type LucideIcon,
} from "lucide-react";

interface ItemMenu {
  href: string;
  titulo: string;
  icone: LucideIcon;
  /** Cor própria do ícone (classe Tailwind literal, para o JIT gerá-la). */
  cor: string;
  somenteAdmin?: boolean;
}

interface GrupoMenu {
  rotulo: string;
  itens: ItemMenu[];
}

const GRUPOS: GrupoMenu[] = [
  {
    rotulo: "Operação diária",
    itens: [
      { href: "/pdv", titulo: "Venda", icone: ShoppingCart, cor: "text-teal-500" },
      { href: "/caixa", titulo: "Caixa", icone: WalletCards, cor: "text-teal-600" },
      { href: "/estoque", titulo: "Estoque", icone: Boxes, cor: "text-emerald-500" },
      { href: "/contas-receber", titulo: "Contas a Receber", icone: Receipt, cor: "text-amber-500" },
    ],
  },
  {
    rotulo: "Cadastros",
    itens: [
      { href: "/produtos", titulo: "Produtos", icone: Tags, cor: "text-orange-500" },
      { href: "/categorias", titulo: "Categorias", icone: Layers, cor: "text-violet-500" },
      { href: "/fornecedores", titulo: "Fornecedores", icone: Truck, cor: "text-cyan-500" },
      { href: "/funcionarios", titulo: "Funcionários", icone: Users, cor: "text-pink-500" },
      { href: "/clientes", titulo: "Clientes", icone: Contact2, cor: "text-fuchsia-500" },
    ],
  },
  {
    rotulo: "Análise",
    itens: [
      { href: "/dashboard", titulo: "Dashboard", icone: LayoutDashboard, cor: "text-sky-500" },
      { href: "/relatorios", titulo: "Relatórios", icone: FileBarChart2, cor: "text-purple-500" },
      { href: "/historico", titulo: "Histórico", icone: History, cor: "text-indigo-500" },
      { href: "/sincronizacao", titulo: "Sincronização", icone: RefreshCw, cor: "text-brand-600" },
      { href: "/backup", titulo: "Backup", icone: DatabaseBackup, cor: "text-lime-500", somenteAdmin: true },
    ],
  },
  {
    rotulo: "Administração",
    itens: [
      { href: "/caixa/historico", titulo: "Caixas (histórico)", icone: Landmark, cor: "text-emerald-600", somenteAdmin: true },
      { href: "/vendas-revisao", titulo: "Vendas em revisão", icone: ClipboardCheck, cor: "text-rose-500", somenteAdmin: true },
      { href: "/usuarios", titulo: "Usuários", icone: UserCog, cor: "text-violet-500", somenteAdmin: true },
    ],
  },
  {
    // Institucional: visível para todos os perfis (a página só tem os contatos da SYSGC).
    rotulo: "Ajuda",
    itens: [
      // Assinatura: só administradores da loja veem o item (o operador, se for redirecionado, vê a tela em modo leitura).
      { href: "/assinatura", titulo: "Assinatura", icone: BadgeCheck, cor: "text-emerald-600", somenteAdmin: true },
      { href: SYSGC.supportPath, titulo: "Suporte e contato", icone: LifeBuoy, cor: "text-sky-600" },
    ],
  },
];

interface SidebarProps {
  colapsada: boolean;
  onToggleColapsar: () => void;
  abertaMobile: boolean;
  onFecharMobile: () => void;
}

export function Sidebar({ colapsada, onToggleColapsar, abertaMobile, onFecharMobile }: SidebarProps) {
  const pathname = usePathname();
  const { usuario } = useSessao();
  const ehAdmin = usuario?.papel === "admin";

  const grupos = GRUPOS.map((g) => ({ ...g, itens: g.itens.filter((i) => !i.somenteAdmin || ehAdmin) })).filter(
    (g) => g.itens.length > 0
  );

  return (
    <>
      {abertaMobile && (
        <div
          className="fixed inset-0 bg-slate-900/40 z-40 md:hidden animate-fade-in"
          onClick={onFecharMobile}
          aria-hidden="true"
        />
      )}

      <aside
        className={`
          fixed md:static inset-y-0 left-0 z-50 md:z-0
          flex flex-col bg-white border-r border-slate-200 w-64
          transition-transform duration-200 md:transition-[width]
          ${abertaMobile ? "translate-x-0" : "-translate-x-full"} md:translate-x-0
          ${colapsada ? "md:w-[72px]" : "md:w-64"}
        `}
      >
        <div className="flex items-center gap-2 h-16 px-4 border-b border-slate-100 shrink-0">
          <Link href="/pdv" className="flex items-center gap-3 min-w-0 flex-1">
            <Image
              src="/logo-auto-posto-uniao.jpeg"
              alt="Auto Posto União"
              width={32}
              height={32}
              className="rounded-md shrink-0"
            />
            {!colapsada && <span className="font-semibold text-sm text-slate-900 truncate">Auto Posto União</span>}
          </Link>

          <button
            onClick={onToggleColapsar}
            aria-label={colapsada ? "Expandir menu" : "Retrair menu"}
            className="hidden md:flex items-center justify-center w-7 h-7 rounded-full text-slate-400 hover:text-slate-600 hover:bg-slate-100 shrink-0 transition-colors"
          >
            {colapsada ? <ChevronRight className="w-4 h-4" /> : <ChevronLeft className="w-4 h-4" />}
          </button>

          <button
            onClick={onFecharMobile}
            aria-label="Fechar menu"
            className="md:hidden text-slate-400 shrink-0"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <nav className="flex-1 overflow-y-auto py-4 px-3 flex flex-col gap-5">
          {grupos.map((grupo) => (
            <div key={grupo.rotulo}>
              {!colapsada && (
                <p className="text-[11px] font-semibold uppercase tracking-widest text-slate-400 px-3 mb-1.5">
                  {grupo.rotulo}
                </p>
              )}
              <div className="flex flex-col gap-0.5">
                {grupo.itens.map((item) => {
                  const Icone = item.icone;
                  const ativo = item.href === "/caixa" ? pathname === "/caixa" : (pathname?.startsWith(item.href) ?? false);
                  return (
                    <Link
                      key={item.href}
                      href={item.href}
                      onClick={onFecharMobile}
                      title={colapsada ? item.titulo : undefined}
                      className={`group relative flex items-center gap-3 rounded-full px-3.5 py-2 text-sm transition-colors ${ativo
                          ? "bg-sky-100 text-brand-700 font-semibold"
                          : "text-slate-600 font-medium hover:bg-slate-100 hover:text-slate-900"
                        }`}
                    >
                      <Icone className={`w-4 h-4 shrink-0 transition-transform duration-300 group-hover:scale-110 ${item.cor}`} />
                      {!colapsada && item.titulo}
                      {item.href === "/vendas-revisao" && <IndicadorRevisao colapsada={colapsada} />}
                    </Link>
                  );
                })}
              </div>
            </div>
          ))}
        </nav>

        {usuario && (
          <div className="flex items-center gap-2 px-3 py-3 border-t border-slate-100 shrink-0">
            {!colapsada && (
              <div className="min-w-0 flex-1">
                <p className="text-sm font-semibold text-slate-900 truncate">{usuario.nome}</p>
                <p className="text-xs text-slate-400 truncate">{ehAdmin ? "Administrador" : "Operador"}</p>
              </div>
            )}
            <BotaoSair colapsada={colapsada} />
          </div>
        )}

        <Link
          href={SYSGC.supportPath}
          onClick={onFecharMobile}
          title={`Desenvolvido por ${SYSGC.name} — Suporte e contato`}
          aria-label={`Desenvolvido por ${SYSGC.name} — Suporte e contato`}
          className="group flex items-center gap-2.5 min-h-14 px-4 py-2 border-t border-slate-100 shrink-0 text-slate-400 hover:text-slate-700 hover:bg-slate-50 transition-colors"
        >
          <SysgcLogo variant="compact" />
          {!colapsada && (
            <span className="flex flex-col leading-tight">
              <span className="text-[10px]">Desenvolvido por</span>
              <span className="text-sm font-semibold tracking-wide text-slate-600 group-hover:text-slate-900">{SYSGC.name}</span>
            </span>
          )}
        </Link>
      </aside>
    </>
  );
}