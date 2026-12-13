# Ouvir PDF

App Android para ouvir PDFs da faculdade em voz alta, com o texto acompanhando a fala e resumo em áudio dos pontos principais.

## Como instalar no celular
1. Abra a página **Releases** deste repositório no celular.
2. Toque em `OuvirPDF.apk` na versão mais recente.
3. Quando o Android perguntar, permita instalar apps desta fonte e toque em **Instalar**.

Cada vez que o código muda na branch `main`, o GitHub gera um APK novo sozinho (aba **Actions**).

## Onde ficam os arquivos
`Meus Arquivos › Documentos › OuvirPDF › <pasta>`. O resumo também é salvo ali como `.txt`.

## Desenvolvimento
```bash
npm install
npm run build
npx cap sync android
```
