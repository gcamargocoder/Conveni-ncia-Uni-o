/** Erro de regra de negócio da identidade da plataforma (mensagem segura para exibir). */
export class ErroPlataforma extends Error {
  constructor(
    message: string,
    readonly codigo: string = "PLATAFORMA"
  ) {
    super(message);
    this.name = "ErroPlataforma";
  }
}
