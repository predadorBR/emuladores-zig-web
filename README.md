# Emuladores Zig — web

Versão web compilada dos Emuladores Zig, publicada no GitHub Pages:
**https://predadorbr.github.io/emuladores-zig-web/**

Fechamento 2026-12-27 (PSP web): classificação de disco por
**conteúdo** (PSP ISO9660 `PSP_GAME`/`UMD_DATA.BIN`, magic
CSO/PBP/ELF — nunca extensão/pasta/core do catálogo), fetch do
Range envelopado (sem "Illegal invocation"), **raster GPU do
PSP/GE no F9** (WebGPU compute, kind 12; single-thread/sem
WebGPU declaram CPU wasm) e mecanismo sceAtrac exato com
**silêncio declarado** (codec ATRAC3/ATRAC3+ ainda não entrou:
efeitos SAS tocam, música/vozes Atrac seguem mudas). Inclui NDS,
raster GPU PS1/Saturn/arcades e disco sob demanda por HTTP
Range (PSP/PS1/Saturn/PS2, sem baixar o arquivo inteiro).

- Biblioteca por console (catálogo sob demanda de
  `https://jogos.centralnetpi.com.br/games.json`), busca,
  **Abrir arquivo…** e arrastar-e-soltar.
- F9 raster CPU/GPU, Shift+F9 apresentação
  (Canvas2D→WebGL1→WebGL2→WebGPU), F8 overlay, F10
  original/esticado nearest (NDS: layout das telas), F11 tela cheia.
- Sistemas: NES, SNES, Mega Drive, PS1, N64, Saturn, PSP, PS2,
  NDS e arcades NeoGeo/Capcom/Konami/Galaga/UMK3 —
  interpretador na web (sem JIT nativo).

Este repositório contém **só o web compilado** (HTML/CSS/JS +
core wasm gzip+base64). Nenhum jogo ou BIOS é distribuído aqui.

GitHub Pages não permite COOP/COEP; o `coi.js` (service worker)
os adiciona para liberar SharedArrayBuffer. Sem ele, fallback
single-thread declarado; disco sob demanda exige worker+SAB.

## iPhone 7 Plus / Safari iOS 15

Fallback automático: core wasm base (sem SIMD), apresentação
WebGL2/WebGL1/Canvas2D, inflate em JS, BIOS em IndexedDB,
áudio no toque e teto de 192 MB no iOS antigo.
