/** Entrega ao navegador um arquivo recebido de uma Server Action em base64 (o projeto não usa Route Handlers para downloads). */
export function baixarArquivoBase64(arquivo: { nome: string; tipo: string; base64: string }): void {
  const bin = atob(arquivo.base64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const url = URL.createObjectURL(new Blob([bytes], { type: arquivo.tipo }));
  const a = document.createElement("a");
  a.href = url;
  a.download = arquivo.nome;
  a.rel = "noopener";
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
