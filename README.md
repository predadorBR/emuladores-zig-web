# Emuladores Zig — web

Versão web compilada dos Emuladores Zig, publicada no GitHub Pages:
**https://predadorbr.github.io/emuladores-zig-web/**

Snapshot 2026-12-27 (builds das 18:42–19:03 UTC): inclui as frentes
do dia — **NDS** com save no tamanho do chip (New Super Mario Bros.
A2D/A2DP pt-BR = EEPROM 8 KiB, 8192 bytes; Mario Kart DS = FLASH
256 KiB), persistência web OPFS/IndexedDB com export/import `.sav` e
spin-skip exato; **PSP** com codec ATRAC3/ATRAC3+ ligado (FFmpeg LGPL,
ver `licencas/`) e raster GPU no F9; **Saturn** sem o efeito fantasma
do VDP1 e com o rasterizador de quads do Sonic R portado do C#;
**GameCube** boot HLE com disco sob demanda por HTTP Range; e
**netplay** com salas (host escolhe UDP puro no nativo ou WebRTC;
web só WebRTC), delay manual/adaptativo e hash de dois níveis —
provado no Top Gear fullscreen com câmera própria por jogador
(loopback; NAT real fecha jogando).

- Biblioteca por console (catálogo sob demanda de
  `https://jogos.centralnetpi.com.br/games.json`), busca,
  **Abrir arquivo…** e arrastar-e-soltar. Disco sob demanda por
  HTTP Range (PSP/PS1/Saturn/PS2/GameCube), sem baixar o inteiro;
  classificação de disco por conteúdo.
- F9 raster CPU/GPU, Shift+F9 apresentação
  (Canvas2D→WebGL1→WebGL2→WebGPU), F8 overlay, F10
  original/esticado nearest (NDS: layout das telas), F11 tela cheia.
- Sistemas: NES, SNES, Mega Drive, PS1, N64, Saturn, PSP, PS2,
  NDS, GameCube e arcades NeoGeo/Capcom/Konami/Galaga/UMK3 —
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
