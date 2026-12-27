# Emuladores Zig — web

Versão web compilada dos Emuladores Zig, publicada no GitHub Pages:
**https://predadorbr.github.io/emuladores-zig-web/**

Fechamento 2026-12-27: **Nintendo DS (NDS)** na web — duas telas
(layout vertical/horizontal/cima grande/baixo grande), stylus por
mouse/toque na tela de baixo, boot direto sem BIOS, catálogo do
servidor com `roms/nds/` (core `nds`); raster GPU web PS1 (kind 9)
e Saturn (kind 10) no F9, teclas A/X invertidas nos arcades, disco
sob demanda por HTTP Range (PSP/PS1/Saturn/PS2, sem baixar o arquivo
inteiro da biblioteca), overlay emu + render + apres = total.
Correções SNES/Top Gear do core também entram neste wasm.

- Biblioteca de jogos por console (catálogo sob demanda de
  `https://jogos.centralnetpi.com.br/games.json`), busca, botão
  **Abrir arquivo…** e arrastar-e-soltar.
- F9 CPU/GPU, Shift+F9 apresentação
  (Canvas2D→WebGL1→WebGL2→WebGPU), F8 overlay, F10
  original/esticado nearest (no NDS, F10 troca o layout das
  telas), F11 tela cheia.
- Sistemas: NES, SNES, Mega Drive, PS1, N64, Saturn, PSP, PS2,
  NDS e arcades NeoGeo/Capcom/Konami/Galaga/UMK3 — interpretador
  na web (sem JIT nativo); Saturn/PS2 pedem BIOS apontada uma vez
  pelo usuário. NDS sem netplay/save state nesta etapa.

Este repositório contém **só o web compilado** (HTML/CSS/JS + core
wasm em gzip+base64, decodificado no navegador). Nenhum jogo ou
BIOS é distribuído aqui.

GitHub Pages não permite cabeçalhos COOP/COEP; o `coi.js` (service
worker) os adiciona e recarrega uma vez para liberar
SharedArrayBuffer/multithread. Sem service worker, roda no fallback
single-thread declarado no overlay. Disco sob demanda exige
worker+SharedArrayBuffer; sem isso, só baixa inteiro com escolha
explícita dentro do teto de RAM (declarado, nunca silencioso).

## iPhone 7 Plus / Safari iOS 15

Compatível por fallback automático: core wasm base (sem SIMD),
apresentação WebGL2/WebGL1/Canvas2D, inflate em JS (sem
DecompressionStream), BIOS em IndexedDB (OPFS sem createWritable),
áudio liberado no toque e teto de jogo de 192 MB no iOS antigo.
