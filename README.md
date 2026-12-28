# Emuladores Zig — web

Versão web compilada dos Emuladores Zig, publicada no GitHub Pages:
**https://predadorbr.github.io/emuladores-zig-web/**

Snapshot 2026-12-28 (GameCube otimizado): FIFO/WGP no JIT PPC,
state_dirty + transform hoisting no raster GX e perfil GX/emu;
testes GameCube 22/22 (prova sintética, sem jogo local). Inclui as
frentes anteriores: GameCube (setas = direcional + analógico, X
confirma, memcard 251 blocos), NDS, PSP, Saturn, Top Gear netplay.
Na web o GameCube roda interpretador PPC + raster GX CPU
(declarado); F9 = apresentação, Shift+F9 alterna
Canvas2D/WebGL1/WebGL2/WebGPU onde aplicável.

Só compilado (HTML/CSS/JS + wasm gzip+base64). Nenhum
jogo/BIOS/save aqui. Biblioteca sob demanda do servidor do dono;
disco por HTTP Range sem baixar o inteiro.
