/** Erro de regra de negócio do licenciamento (mensagem segura para o usuário). Fica à parte para evitar importação circular. */
export class LicencaErro extends Error {
  constructor(mensagem: string, readonly codigo: string) {
    super(mensagem);
    this.name = "LicencaErro";
  }
}
