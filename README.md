# Emuladores Zig — web

Versão web compilada dos Emuladores Zig, publicada no GitHub Pages:
**https://predadorbr.github.io/emuladores-zig-web/**

Snapshot 2026-12-27/28 (padronização de otimizações): N64 com FPU
nativa no JIT desktop, PS1 com GTE nativo no JIT desktop, Konami
TMNT2/Sunset/X-Men com bandas F4 no desktop e PS2 com F3 perfil
quente EE+VU no desktop — na web o caminho é interpretador
(declarado), com raster GPU WebGPU onde já existia (SNES/NES/Mega
Drive/arcades/PS1/Saturn/PSP) e F9 raster CPU/GPU, Shift+F9 só
apresentação. Inclui as frentes anteriores: GameCube (setas =
direcional + analógico, X confirma), NDS, PSP ATRAC + compat/som (loader ELF, HLE, SAS), Saturn,
Top Gear netplay.

Só compilado (HTML/CSS/JS + wasm gzip+base64). Nenhum
jogo/BIOS/save aqui. Biblioteca sob demanda do servidor do dono;
disco por HTTP Range sem baixar o inteiro.
