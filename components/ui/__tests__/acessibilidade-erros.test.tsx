import { describe, it, expect } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { Input } from "../Input";
import { Select } from "../Select";
import { Alert } from "../Alert";

describe("acessibilidade: erro de campo e tipo de alerta", () => {
  it("a mensagem de erro do Input fica associada ao campo (aria-describedby) e o campo é marcado inválido", () => {
    const html = renderToStaticMarkup(<Input id="cpf" rotulo="CPF" erro="Documento inválido" />);
    expect(html).toContain('aria-invalid="true"');
    expect(html).toContain('aria-describedby="cpf-erro"');
    expect(html).toContain('id="cpf-erro"');
    expect(html).toContain('for="cpf"');
  });
  it("sem erro não há aria-describedby fantasma; um aria-describedby próprio é preservado", () => {
    expect(renderToStaticMarkup(<Input id="a" rotulo="A" />)).not.toContain("aria-describedby");
    expect(renderToStaticMarkup(<Input id="b" rotulo="B" aria-describedby="dica" />)).toContain('aria-describedby="dica"');
  });
  it("regressão: um aria-describedby do chamador NÃO apaga a associação do erro (os dois ids aparecem)", () => {
    const input = renderToStaticMarkup(<Input id="c" rotulo="C" erro="Inválido" aria-describedby="dica" />);
    expect(input).toContain('aria-describedby="dica c-erro"');
    const select = renderToStaticMarkup(
      <Select id="s" rotulo="S" erro="Escolha" aria-describedby="dica">
        <option>A</option>
      </Select>
    );
    expect(select).toContain('aria-describedby="dica s-erro"');
  });
  it("o Select também associa o erro ao campo", () => {
    const html = renderToStaticMarkup(
      <Select id="uf" rotulo="Estado" erro="Escolha um estado">
        <option>SP</option>
      </Select>
    );
    expect(html).toContain('aria-describedby="uf-erro"');
    expect(html).toContain('id="uf-erro"');
  });
  it("erro e aviso interrompem a leitura (alert); informação e sucesso são anunciados sem interromper (status); o ícone é decorativo", () => {
    expect(renderToStaticMarkup(<Alert variante="danger">x</Alert>)).toContain('role="alert"');
    expect(renderToStaticMarkup(<Alert variante="warning">x</Alert>)).toContain('role="alert"');
    expect(renderToStaticMarkup(<Alert variante="info">x</Alert>)).toContain('role="status"');
    expect(renderToStaticMarkup(<Alert variante="success">x</Alert>)).toContain('role="status"');
    expect(renderToStaticMarkup(<Alert variante="info">x</Alert>)).toContain('aria-hidden="true"');
  });
});
