# Emuladores Zig — web

Versão web compilada dos Emuladores Zig, publicada no GitHub Pages:
**https://predadorbr.github.io/emuladores-zig-web/**

- Biblioteca de jogos por console (catálogo sob demanda de
  `https://jogos.centralnetpi.com.br/games.json`), busca, botão
  **Abrir arquivo…** e arrastar-e-soltar com animação.
- Overlay de ms no padrão `emu + render + apres = total`, F9 CPU/GPU
  (WebGPU), F10 original/esticado nearest, F11 tela cheia.
- Sistemas: NES, SNES, Mega Drive, PS1, N64, Saturn, PSP, PS2 e
  arcades NeoGeo/Capcom/Konami/Galaga/UMK3 — interpretador na web
  (sem JIT nativo); PS1/Saturn/PS2/NeoGeo buscam a BIOS no servidor de
  jogos (pasta do jogo/console: bios.bin/biox.bin/scph*.bin/neogeo.zip),
  validam e salvam no navegador, com fallback p/ BIOS apontada uma vez.

Este repositório contém **só o web compilado** (HTML/CSS/JS + core
`emulator.wasm` em gzip+base64, decodificado no navegador). Nenhum
jogo ou BIOS é distribuído aqui: jogos vêm do servidor do usuário sob
demanda ou de arquivo local escolhido por quem joga.

GitHub Pages não permite cabeçalhos COOP/COEP; o `coi.js` (service
worker) os adiciona e recarrega uma vez para liberar
SharedArrayBuffer/multithread. Sem service worker, roda no fallback
single-thread declarado no overlay.
