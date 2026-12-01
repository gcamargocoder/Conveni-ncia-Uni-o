/**
 * Rotina DIÁRIA do licenciamento (rodar uma vez por dia, ou mais: é idempotente):
 *   - reavalia as assinaturas (avisos do dia, tolerância, suspensão) SEM depender de o cliente abrir o sistema;
 *   - aplica o prazo de regularização de 7 dias da recorrência interrompida (aviso diário e suspensão ao fim do prazo);
 *   - repete a verificação do limite de 12 cobranças do Plano A que ainda não foi confirmada;
 *   - reprocessa eventos do Asaas que ficaram com erro (e os parados em RECEBIDO);
 *   - expira Checkouts vencidos sem webhook e abre a pendência de CHECKOUT_PAID sem assinatura/cobrança;
 *   - monitora: pendências de conciliação paradas, eventos que esgotaram as tentativas e a fila de webhook do Asaas (interrompida ⇒ erro).
 * Código de saída 1 quando há `erros` (inclui os problemas críticos acima); `alertas` só pedem atenção humana.
 *
 *   npm run licenca:rotina
 *
 * Agendamento (produção, Railway): um serviço Cron com o comando `npm run licenca:rotina`, p.ex. `0 11 * * *` (UTC = 08:00 em São Paulo).
 * Exige DATABASE_URL (e, para falar com o Asaas, a configuração normal ASAAS_*). Nunca imprime credenciais; imprime só o banco de destino
 * (host/porta/nome) e um resumo.
 */
import { prisma } from "../services/prisma/client";
import { rotinaDiariaLicenca } from "../services/licenca/rotina.service";

async function principal() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL não definida.");
  const u = new URL(url);
  console.log(`Banco de destino: ${u.hostname}:${u.port || "5432"}${u.pathname}`);
  const r = await rotinaDiariaLicenca();
  console.log(JSON.stringify(r, null, 2));
  for (const a of r.alertas) console.warn(`ALERTA: ${a}`);
  if (r.erros.length > 0) process.exitCode = 1;
}

principal()
  .catch((e) => {
    console.error(`Erro: ${(e as Error).message}`);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
