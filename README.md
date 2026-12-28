# Emuladores Zig — web

Versão web compilada dos Emuladores Zig, publicada no GitHub Pages:
**https://predadorbr.github.io/emuladores-zig-web/**

Snapshot 2026-12-28 (**netplay lockstep completo**): host cria a sala
do jogo atual escolhendo o transporte no dropdown — **UDP puro** (só
app nativo, menor latência) ou **WebRTC** (navegador e nativo; na web
o seletor fica travado em WebRTC com o motivo e sala UDP puro não
aceita web). Guest sem o jogo recebe cópia temporária do host (até
50 MiB, peer a peer, SHA-256 conferido, descartada ao sair); quem
entra com o jogo já rodando cai na **tela atual do host** por save
state P2P (SNES/NES, sem reset dos dois lados), com hash conferido
quadro a quadro. Inputs vão P2P fora do websocket (só
salas/sinalização); delay manual 1–8 ou automático opcional; overlay
de latências por jogador. Prova local: UDP 8.000 quadros e WebRTC
6.500 quadros com sync no meio, 0 desync, websocket binário 0 —
NAT real de internet (restrito/CGNAT sem TURN pode não furar) fecha
em redes reais.

Mantém as frentes anteriores: GameCube otimizado (FIFO/WGP,
setas = direcional + analógico, X confirma), padronização de
otimizações no desktop (N64 FPU/PS1 GTE nativos no JIT, Konami
bandas F4, PS2 F3 perfil quente), PSP compat+som e ATRAC3/+
(LGPL em `licencas/`), NDS com save no tamanho do chip, Saturn,
Top Gear netplay.

- Biblioteca por console (catálogo sob demanda de
  `https://jogos.centralnetpi.com.br/games.json`), busca,
  **Abrir arquivo…** e arrastar-e-soltar. Disco sob demanda por
  HTTP Range (PSP/PS1/Saturn/PS2/GameCube), sem baixar o inteiro.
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
