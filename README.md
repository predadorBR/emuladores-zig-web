# Emuladores Zig — web

Versão web compilada dos Emuladores Zig, publicada no GitHub Pages:
**https://predadorbr.github.io/emuladores-zig-web/**

Snapshot 2026-12-27/28: GameCube com setas = direcional + analógico
(menu YES/NO do memory card: esquerda/direita, X confirma = A;
WASD não é direcional), gamepad completo com C-stick, memory card
formatado e persistente por jogo, F6 async do raster GX CPU
(padrão desligado; na web o raster é CPU serial declarado) e
raster GPU só no desktop (F9; na web F9 = apresentação).
Inclui as frentes anteriores: NDS, PSP ATRAC, Saturn, Top Gear
netplay.

Só compilado (HTML/CSS/JS + wasm gzip+base64). Nenhum jogo/BIOS/save
aqui. Biblioteca sob demanda do servidor do dono; disco GameCube
por HTTP Range sem baixar o inteiro. Interpretador na web.
