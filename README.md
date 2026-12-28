# Emuladores Zig — web

Versão web compilada dos Emuladores Zig, publicada no GitHub Pages:
**https://predadorbr.github.io/emuladores-zig-web/**

Snapshot 2026-12-27 (noite): frente **PSP compatibilidade + som**
— loader ELF absoluto (caminho do Metal Slug XX), HLE SDK 3.70 /
CreateFpl preguiçoso / ABI t0–t3 (caminho do God of War), guarda
contra PC selvagem no JIT; envelope SAS com teto 0,5, reverb e
interpolação, sem soft-clip duplo; frontend com resampler
polifásico e servo de razão dinâmica. Metal Slug XX e God of War
reais não estavam no servidor de jogos (404): prova sintética +
log, fecham jogando; o som fecha no ouvido. Mantém o snapshot
anterior: NDS com save no tamanho do chip, PSP ATRAC3/+
(FFmpeg LGPL, ver `licencas/`) e raster GPU F9, Saturn sem
fantasma/Sonic R, GameCube boot HLE com Range e netplay com
salas (host escolhe UDP puro no nativo ou WebRTC; web só WebRTC).
Mesmo core do snapshot GameCube publicado em seguida
(`cd9624d`): setas = direcional + analógico (menu YES/NO do
memory card, X confirma = A; WASD não é direcional), gamepad
com C-stick, memory card formatado/persistente; F6 async GX e
raster GPU do GameCube são do desktop (web: raster CPU serial
declarado, F9 = apresentação).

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
