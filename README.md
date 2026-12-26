# Emuladores Zig — web

Versão web compilada dos Emuladores Zig, publicada no GitHub Pages:
**https://predadorbr.github.io/emuladores-zig-web/**

- Biblioteca de jogos por console (catálogo sob demanda de
  `https://jogos.centralnetpi.com.br/games.json`), busca, botão
  **Abrir arquivo…** e arrastar-e-soltar com animação.
- **Netplay P2P lockstep SNES/NES**: aba **Netplay** na biblioteca
  (igual Recentes) lista as salas abertas; o botão Netplay dentro do
  jogo cria a sala do jogo atual. Guest sem jogo recebe cópia temporária do host até 50 MiB
  (P2P, SHA-256 conferido, só na sessão); acima disso,
  mesmo arquivo/hash dos dois lados, jogo
  reinicia sincronizado. Inputs vão **direto entre os jogadores**
  por WebRTC DataChannel (unordered, sem retransmissão, com
  redundância/resend); o websocket é **só sinalização/salas**
  (`netplay-server.js` do projeto, porta 3000). Como esta página é
  https, o servidor de sinalização precisa ser **`wss://`** atrás
  de proxy TLS (navegador bloqueia `ws://` de página https). Sem
  TURN próprio, CGNAT/NAT simétrico pode não fechar o P2P e cai no
  **fallback relay declarado** na tela (nunca silencioso). Delay
  automático pelo RTT (opcional) ou manual 1–8; overlay vertical
  com latência por jogador.
- Overlay de ms no padrão `emu + render + apres = total`, F9 raster
  CPU/GPU (WebGPU), Shift+F9 apresentação, F10 original/esticado
  nearest, F11 tela cheia, F8 modo do overlay
  (completo/resumido/oculto).
- Sistemas: NES, SNES, Mega Drive, PS1, N64, Saturn, PSP, PS2 e
  arcades NeoGeo/Capcom/Konami/Galaga/UMK3 — interpretador na web
  (sem JIT nativo); Saturn/PS2 pedem BIOS apontada uma vez pelo usuário.

Este repositório contém **só o web compilado** (HTML/CSS/JS + core
`emulator.wasm` em gzip+base64, decodificado no navegador). Nenhum
jogo ou BIOS é distribuído aqui: jogos vêm do servidor do usuário sob
demanda ou de arquivo local escolhido por quem joga.

GitHub Pages não permite cabeçalhos COOP/COEP; o `coi.js` (service
worker) os adiciona e recarrega uma vez para liberar
SharedArrayBuffer/multithread. Sem service worker, roda no fallback
single-thread declarado no overlay.

Apresentação em cadeia automática por capacidade+ms: WebGPU → WebGL2 → WebGL1 → Canvas2D (Shift+F9 cicla só a apresentação). F9 alterna só o raster CPU wasm ⇄ GPU WebGPU (compute), padrão GPU onde existe: prontos SNES, NES, Mega Drive, Galaga, Neo Geo, Capcom CPS1, Konami e UMK3 (todos os arcades; UMK3 é scanout/conversão de paleta na GPU a partir dos índices capturados por linha — o guest já desenha framebuffer indexado na VRAM, não sobe framebuffer RGBA pronto da CPU). Fila do raster GPU: PS1 → N64 → PS2 → PSP → Saturn; nesses e sem WebGPU o raster é CPU wasm e o overlay declara o motivo. Raster GPU apresentando fora do WebGPU (WebGL/Canvas2D) tem readback medido e declarado; no netplay o raster GPU não liga (lockstep confere o framebuffer da CPU). F8 cicla o overlay: completo → resumido (só ms) → oculto.

## iPhone 7 Plus / Safari iOS 15

Compatível por fallback automático: core wasm base (sem SIMD),
apresentação WebGL2/WebGL1/Canvas2D, inflate em JS (sem
DecompressionStream), BIOS em IndexedDB (OPFS sem createWritable),
áudio liberado no toque e teto de jogo de 192 MB no iOS antigo.
Sem WebGPU e sem tela cheia de elemento no iPhone: virar de lado.
