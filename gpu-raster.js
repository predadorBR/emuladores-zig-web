/* Emuladores Zig — rasterização GPU de verdade na web
 * (SNES + NES + Mega Drive + Galaga + Neo Geo + Capcom CPS1 +
 * Konami + UMK3 + PS1 + Saturn + PSP;
 * fila abaixo). O PS1 (kind=9) e o PSP (kind=12, GE gravado),
 * VRAM persistente + primitivas, moram nos módulos próprios
 * ps1-raster.js/psp-raster.js; aqui ficam
 * só o kind, a lista de prontos/fila e os eixos F9/Shift+F9
 * compartilhados.
 *
 * Antes: o F9 só trocava a APRESENTAÇÃO (upload + escala nearest do
 * framebuffer já desenhado pela CPU wasm); o raster era sempre CPU e
 * o ms não mudava. Aqui quem reconstrói cada pixel é um compute
 * shader WebGPU, a partir do estado por scanline exportado pelo core
 * wasm (src/frontend/web_main.zig, exports emu_gpu_raster_*):
 *
 *   SNES: VRAM 64 KiB + OAM versionada (count x 544 B, w21/linha)
 *         + CGRAM por linha + estado/scanline
 *         (32 u32 por linha) -> shader portado 1:1 do Android
 *         (src/frontend/android_shaders/snes.glsl, gerado do
 *         src/video/shaders/snes_scanline.frag do Windows).
 *   NES:  primitivas tileline gravadas por scanline (74 u32/linha:
 *         meta_w + 32 cores + 33 tiles BG + 8 sprites) -> shader
 *         portado 1:1 de android_shaders/tileline.glsl.
 *   Mega Drive: MESMO shader tileline, system=1 (spans gravados
 *         por scanline, 358 u32/linha: meta + CRAM + até 162
 *         spans), como no Windows/Android. Largura 256 (H32) ou
 *         320 (H40), altura 224/240 — vem do core a cada quadro.
 *   Galaga: snapshot do vblank (VRAM + spr_ram1/2/3, 0x980 B) +
 *         gfx decodificado estático por jogo (tiles/sprites/
 *         paleta/LUTs/estrelas, 51648 B, só re-sobe quando a
 *         geração do misc muda — token igual ao Android/Windows)
 *         + misc (star_ctl/scroll/flip/star_count/geração) ->
 *         shader portado 1:1 de src/systems/galaga/shaders/
 *         galaga.comp (Windows; Android galaga.glsl é gerado
 *         dele). Saída retrato 224x288 a 60,6061 Hz; a rotação
 *         paisagem->retrato é do shader, como no nativo.
 *   Neo Geo: VRAM do LSPC (0x8800 u16) + paleta LUT (4096 u32)
 *         + misc (anim/c_len/fix_len/has_l0/geração) por quadro
 *         (86048 B no SAB) e C-ROM decodificada + fix ROM +
 *         tabela de zoom (000-lo.lo) ESTÁTICOS por geração —
 *         a C-ROM decodificada tem dezenas de MiB e fica
 *         residente na GPU (token igual ao Windows/Android:
 *         gpuState + staticUpload por ponteiro/geração); a
 *         casca transfere 1x quando a geração do misc muda
 *         (worker: postMessage transferível fora do SAB;
 *         single-thread: leitura direta) e o quadro cuja
 *         geração ainda não chegou é pulado declarado, nunca
 *         desenhado com ROM velha. Shader portado 1:1 do
 *         Android (android_shaders/neogeo.glsl, gerado do
 *         neogeo.comp do Windows): lista de sprites por
 *         scanline em workgroup memory (chaining/sticky,
 *         limite 96/linha, shrink horizontal 16x16, zoom
 *         vertical pela tabela, animação automática de tiles,
 *         fix layer 40x28 por cima), 320x224 a 59,1856 Hz.
 *   UMK3: o desenho do guest já é framebuffer indexado na
 *         VRAM (TMS34010 + blitter DMA escrevem índices de
 *         paleta de 15 bits) — não há tiles/sprites p/
 *         reconstruir. O core para a conversão CPU por linha
 *         e exporta os índices da VRAM capturados no scanout
 *         de cada linha (254x400 u16, DPYADR/DPYTAP/scroll
 *         resolvidos no registro; escrita mid-frame só afeta
 *         linhas seguintes), a paleta fotografada no vsblnk
 *         (0x8000 u16), o estado por linha (n/enabled/src/
 *         coladdr) e o log de escritas de paleta durante o
 *         visível (valor antigo + linha-limite). O compute
 *         faz o scanout/conversão de paleta (15-bit -> RGBA,
 *         preto fora da área visível) — nomeado assim, sem
 *         vender apresentação de fb pronto como raster: não
 *         sobe fb RGBA da CPU. 400x254 a 54,7068 Hz, estado
 *         289440 B/quadro no SAB, sem estáticos.
 *   Capcom CPS1: snapshot do vblank (gfxram 0x20000 u16 +
 *         paleta LUT 0xC00 u32 + objetos 0x400 u16) + comandos
 *         (64 u32: scroll1/2/3 + row scroll, ordem de camadas
 *         CPS-B, priority_mask, flip/rotate270, mapeador de
 *         bancos, geração estática) por quadro (276736 B no
 *         SAB) e ROM gráfica ESTÁTICA por geração, residente
 *         na GPU (token do Windows/Android: staticUpload por
 *         ponteiro/geração); a casca transfere 1x quando a
 *         geração dos comandos muda e o quadro cuja geração
 *         ainda não chegou é pulado declarado, nunca desenhado
 *         com ROM velha. Shader portado 1:1 do Android
 *         (android_shaders/capcom.glsl, gerado do capcom.comp
 *         do Windows): camadas de tile decodificadas por
 *         tile/linha e lista de sprites do segmento em
 *         workgroup memory (overflow >128 cai no loop
 *         original), passe de prioridade alta, 384x224
 *         (224x384 rotate270) a 59,63 Hz.
 *   Konami: snapshot do vblank empacotado pelo raster_pack.zig
 *         compartilhado com o Windows (estado 0xBD00 B +
 *         scrolls 972 i32 + comandos/uniform 64 u32 por quadro,
 *         52528 B no SAB) e ROMs gráficas de tiles/sprites
 *         ESTÁTICAS por geração, residentes na GPU (token do
 *         Windows/Android); a casca transfere 1x quando a
 *         geração dos comandos muda e o quadro cuja geração
 *         ainda não chegou é pulado declarado, nunca desenhado
 *         com ROM velha. Shaders WGSL portados 1:1 dos compute
 *         do Windows, um pipeline por família de placa como lá
 *         (konami.comp TMNT1/K051960 320x224; konami245.comp
 *         TMNT2/Sunset K053245 304/288x224; konami247.comp
 *         X-Men K053247 304x224; Android só tem o TMNT1):
 *         camadas K052109 + sprites com zoom/prioridade/sombra
 *         (+ dimming nas placas novas), descritores de sprite
 *         resolvidos na CPU. TMNT1 a 59,1856 Hz, demais a
 *         59,1667 Hz (15625/264) — pacing pelo emu_target_fps.
 *
 * Com o raster GPU ligado o core NÃO rasteriza na CPU
 * (emu_run_frame pula o renderSoftware; render_us = 0 no worker e
 * quem mede render é este módulo: upload do estado + dispatch).
 * Equivalência pixel a pixel CPU x GPU provada headless com Dawn
 * (WebGPU real sobre Vulkan/lavapipe) em Bomberman/Mario (SNES),
 * Contra/Mario (NES), Sonic (Mega Drive), Galaga, Metal Slug
 * (Neo Geo), Captain Commando (Capcom CPS1), TMNT (Konami) e
 * UMK3 (luta, vários quadros) — ver
 * web/tests/gpu-raster-proof.md.
 *
 * Os prontos são a primeira leva, não o limite:
 * os demais sistemas entram na fila RASTER_QUEUE (shaders já
 * existentes no
 * Windows/Android, ver inventário no proof.md). Sistema pendente
 * declara 'pendente' + próximo da fila, nunca 'indisponível' como
 * decisão final; sem WebGPU declara o motivo do navegador/device;
 * core que recusa declara a recusa. São três motivos distintos.
 *
 * WebGL2/WebGL1/Canvas2D não têm compute: nesses caminhos o raster
 * continua CPU wasm e só a apresentação muda — o rótulo do F9 e do
 * overlay dizem isso explicitamente, sem vender apresentação como
 * raster GPU.
 *
 * ------------------------------------------------------------------
 * INTEGRAÇÃO (pai liga em app.js/worker.js; este arquivo não toca
 * nos dois):
 *
 * 1) Carregar na página depois de presenter-selection.js:
 *      <script src="gpu-raster.js"></script>   // window.GpuRaster
 *    E no worker (só p/ ler o estado do wasm):
 *      importScripts('gpu-raster.js');         // self.GpuRaster
 *
 * 2) Worker: ao ligar o modo GPU (mensagem nova do app, ex.
 *    {type:'gpu-raster', on:true}), chamar
 *    ex.emu_gpu_raster_set_enabled(1) e conferir o retorno (1 =
 *    aplicado; 0 = sistema sem raster GPU, segue CPU declarado).
 *    A cada quadro com GPU aplicado, em vez de copiar o fb p/ o
 *    SAB, copiar o estado: GpuRaster.readStateFromWasm(ex) e
 *    GpuRaster.packState(fbView, state) reusando a região do fb
 *    do SAB (estado máx. ~93 KiB << fb 1280x720) + publicar no
 *    cabeçalho kind/height (slots livres, ex. [10]=kind,
 *    [11]=height, [12]=bytes do estado). renderUs do cabeçalho
 *    vai 0 (o core não rasterizou); emuUs segue igual.
 *    Desligar: emu_gpu_raster_set_enabled(0) e volta o fb CPU.
 *    Ao LIGAR, o estado GPU vale a partir do PRÓXIMO quadro
 *    emulado (no NES as primitivas são gravadas durante a
 *    emulação; o quadro já rasterizado na CPU não tem estado
 *    GPU) — no quadro da troca, apresente o fb CPU uma vez.
 *    Netplay: não ligar (o lockstep rasteriza CPU p/ o hash de
 *    fb; ligar ali pagaria os dois rasters).
 *
 * 3) App (thread principal): criar uma vez sobre o MESMO device/
 *    canvas do apresentador WebGPU atual:
 *      const gr = await GpuRaster.create({
 *        device: webgpuPresenter.device,
 *        context: webgpuPresenter.context,
 *        format: webgpuPresenter.format });
 *    Por quadro GPU: ler o estado do SAB com
 *    GpuRaster.unpackState(fbView, kind, height) e apresentar:
 *      const r = gr.present(state, { dstW, dstH, stretch });
 *      // r.renderMs = upload+dispatch do raster (GPU timestamp
 *      // quando o device tem 'timestamp-query', senão submit CPU,
 *      // nomeado em r.renderKind); r.apresMs = escala+blit.
 *      state.renderMs = ema(state.renderMs, r.renderMs);
 *      state.apresMs  = ema(state.apresMs, r.apresMs);
 *    Sem readback: o fb rasterizado fica na GPU (storage buffer)
 *    e a escala nearest lê dele direto. readback() existe só p/
 *    prova/teste.
 *
 * 4) Eixos independentes (F9 / Shift+F9, botões separados):
 *      let axes = GpuRaster.initialAxes({kind, webgpu: !!device});
 *      F9:       const r = GpuRaster.toggleRaster(axes, {kind, webgpu});
 *                axes = r.axes; setStatus(r.notice);
 *                // indisponível: changed=false, nada muda (nem a
 *                // apresentação); disponível: mensagem ao worker
 *                // ligando/desligando o raster GPU.
 *      Shift+F9: const r = GpuRaster.cyclePresenter(axes, supportedIds);
 *                axes = r.axes; // só apresentação; raster intacto
 *      Botões:   GpuRaster.axesLabels(axes, activePresenterId)
 *                -> {rasterButton, presenterButton}
 *      Overlay:  GpuRaster.overlayText({axes, activePresenter,
 *                emuMs, renderMs, apresMs, renderKind, readbackMs})
 *    Combinações por quadro:
 *      raster cpu            -> fb CPU do SAB no apresentador ativo
 *                               (caminho atual, pacing intacto);
 *      raster gpu + WebGPU   -> gr.present(state, ...) sem readback;
 *      raster gpu + outro    -> const rb = await gr.rasterizeToCpu(state);
 *                               apresentar rb.fb (Uint8Array RGBA) no
 *                               WebGL/Canvas; renderMs do overlay =
 *                               rb.renderMs + rb.readbackMs,
 *                               readbackMs = rb.readbackMs declarado.
 *    GpuRaster.needsReadback(axes, activePresenterId) decide.
 * ------------------------------------------------------------------
 */
(function (global) {
  'use strict';

  var KIND = { none: 0, snes: 1, nes: 2, megadrive: 3, galaga: 4,
               neogeo: 5, capcom: 6, konami: 7, umk3: 8, ps1: 9,
               saturn: 10, psp: 12 }; // 11 reservado p/ NDS
  var KIND_NAME = { 0: 'nenhum', 1: 'snes', 2: 'nes', 3: 'megadrive',
                    4: 'galaga', 5: 'neogeo', 6: 'capcom',
                    7: 'konami', 8: 'umk3', 9: 'ps1', 10: 'saturn', 12: 'psp' };

  /* Fila do raster GPU web. Prontos: SNES/NES/Mega Drive/
   * Galaga/Neo Geo/Capcom CPS1/Konami/UMK3 (todos os arcades)
   * + PS1 (ps1-raster.js) + Saturn + PSP (psp-raster.js).
   * Pendentes: os consoles N64/PS2
   * (inventário em web/tests/gpu-raster-proof.md). */
  var RASTER_READY = ['SNES', 'NES', 'Mega Drive', 'Galaga',
                      'Neo Geo', 'Capcom CPS1', 'Konami', 'UMK3',
                      'PS1', 'Saturn', 'PSP'];
  var RASTER_QUEUE = [
    { id: 'n64', label: 'N64' },
    { id: 'ps2', label: 'PS2' },
    { id: 'nds', label: 'NDS' } // kind 11 reservado; F9 declara CPU wasm
  ];
  function readyText() { return RASTER_READY.join('/'); }
  function queueText() {
    return RASTER_QUEUE.map(function (q) { return q.label; }).join(' → ');
  }
  /* Sistema ainda sem raster GPU web: pendente na fila, com o
   * próximo nomeado — nunca decisão final. */
  function pendingReason() {
    return 'raster GPU pendente neste sistema (próximo: ' +
      RASTER_QUEUE[0].label + '; ' + readyText() + ' prontos)';
  }
  /* Core recusou o pedido (set_enabled retornou 0): motivo
   * distinto de pendente/sem WebGPU. kind pronto + recusa =
   * wasm antigo/sem o export deste sistema. */
  function coreRefusedReason(opts) {
    opts = opts || {};
    if (supportsKind(opts.kind))
      return 'raster GPU recusado pelo core (wasm antigo sem o ' +
        'export deste sistema?) — segue CPU wasm';
    return 'raster GPU recusado pelo core — ' + pendingReason() +
      ' — segue CPU wasm';
  }

  /* Layout do estado exportado pelo wasm (contrato com
   * web_main.zig emu_gpu_raster_buffer_*; ordem = índice). */
  var STATE_LAYOUT = {
    1: { // SNES
      width: 256, maxHeight: 240,
      buffers: [
        { name: 'vram', bytes: 65536 },
        { name: 'oam', variableMaxBytes: 240 * 544 }, // versões (w21/linha); sobe count*544
        { name: 'cgram', bytesPerLine: 512 }, // paleta por linha (HDMA)
        { name: 'states', bytesPerLine: 128 } // height * 128
      ]
    },
    2: { // NES (tileline system=0)
      width: 256, height: 240, wordsPerLine: 74,
      buffers: [{ name: 'words', bytes: 240 * 74 * 4 }]
    },
    3: { // Mega Drive (tileline system=1; largura 256/320 do core)
      width: 320, maxHeight: 240, wordsPerLine: 358,
      buffers: [{ name: 'words', bytesPerLine: 358 * 4 }]
    },
    4: { // Galaga (retrato 224x288; layout do compute nativo)
      width: 224, height: 288,
      buffers: [
        { name: 'state', bytes: 0x980 },  // vram + spr_ram1/2/3
        { name: 'gfx', bytes: 51648 },    // estático por jogo
        { name: 'misc', bytes: 20 }       // 5 u32 (ver shader)
      ]
    },
    5: { // Neo Geo (320x224; layout do compute nativo)
      width: 320, height: 224,
      buffers: [ // por quadro, via SAB
        { name: 'vram', bytes: 0x8800 * 2 },   // LSPC u16 LE
        { name: 'palette', bytes: 0x1000 * 4 }, // LUT RGBA u32
        { name: 'misc', bytes: 32 } // 8 u32: anim, c_len,
        // fix_len, has_l0, geração estática, c_pix_len,
        // l0_len, fix_changed
      ],
      // Buffers 3..5 do wasm são estáticos por geração
      // (c_pix/fix/l0, tamanhos variáveis por jogo): NÃO vão
      // no SAB; readStaticFromWasm + setStatic (ver topo).
      staticFrom: 3, staticCount: 3, miscIndex: 2, genWord: 4
    },
    6: { // Capcom CPS1 (384x224; 224x384 rotate270 do core)
      width: 384, height: 224,
      buffers: [ // por quadro, via SAB
        { name: 'gfxram', bytes: 0x20000 * 2 },  // u16 LE
        { name: 'palette', bytes: 0xC00 * 4 },   // LUT RGBA u32
        { name: 'obj', bytes: 0x400 * 2 },       // objetos u16
        { name: 'commands', bytes: 64 * 4 } // scroll/camadas/
        // ordem/prioridade/flip/rotate/bancos + geração (60)
      ],
      // Buffer 4 do wasm é a ROM gráfica ESTÁTICA por geração
      // (tamanho variável por jogo): NÃO vai no SAB;
      // readStaticFromWasm + setStatic (ver topo).
      staticFrom: 4, staticCount: 1, miscIndex: 3, genWord: 60
    },
    7: { // Konami (320/304/288x224 por placa, largura do core)
      width: 320, height: 224,
      buffers: [ // por quadro, via SAB
        { name: 'state', bytes: 0xBD00 }, // snapshot empacotado
        { name: 'scroll', bytes: 972 * 4 }, // scrolls i32
        { name: 'commands', bytes: 64 * 4 } // uniform 40 palavras
        // + geração (60), tiles_len (61), sprites_len (62),
        // board (63: 0 tmnt1, 1 tmnt2, 2 sunset, 3 xmen)
      ],
      // Buffers 3..4 do wasm são as ROMs gráficas ESTÁTICAS
      // por geração (tiles/sprites, tamanhos por jogo): NÃO
      // vão no SAB; readStaticFromWasm + setStatic (ver topo).
      staticFrom: 3, staticCount: 2, miscIndex: 2, genWord: 60
    },
    8: { // UMK3 (400x254; scanout/conversão de paleta)
      width: 400, height: 254,
      buffers: [ // por quadro, via SAB (289440 B)
        { name: 'indices', bytes: 254 * 400 * 2 }, // VRAM u16
        { name: 'palette', bytes: 0x8000 * 2 }, // paleta u16
        { name: 'lines', bytes: 254 * 4 * 4 }, // n|en,src,col,0
        { name: 'palLog', bytes: 2048 * 2 * 4 }, // log paleta
        { name: 'misc', bytes: 64 * 4 } // frame_w/h, log, cont.
      ]
    },
    10: { // Saturn (320/352/640/704 x 224..512; LineJob do
      // VDP2 serializado por linha + snapshots da linha 0 —
      // ver SATURN_WGSL; ~1,1 MiB/quadro no SAB)
      width: 704, maxHeight: 512,
      buffers: [
        { name: 'vram', bytes: 512 * 1024 },
        { name: 'cram', bytes: 4096 },
        { name: 'lut', bytes: 4096 },
        { name: 'fb', bytes: 512 * 1024 },
        { name: 'lines', bytesPerLine: 128 * 4 },
        { name: 'misc', bytes: 64 * 4 }
      ]
    },
    9: { // PS1 (256..640 x 240/480; primitivas gravadas +
      // VRAM persistente — módulo ps1-raster.js, estado
      // VARIÁVEL por quadro fora do SAB, fila postMessage
      // ordenada com ack; readStateFromWasm/packState daqui
      // não se aplicam, worker usa Ps1Raster.readStateFromWasm)
      width: 640, maxHeight: 480, buffers: [], variable: true
    },
    12: { // PSP (480x272; quadro gravado do GE + VRAM/pool/
      // CLUT persistentes — módulo psp-raster.js, estado
      // VARIÁVEL por quadro fora do SAB, fila postMessage
      // ordenada com ack; readStateFromWasm/packState daqui
      // não se aplicam, worker usa PspRaster.readStateFromWasm)
      width: 480, height: 272, buffers: [], variable: true
    }
  };

  function bufferBytes(spec, height) {
    // variableMaxBytes: capacidade máxima (reserva no SAB); o
    // tamanho real do quadro vem do comprimento empacotado
    // (unpackState deriva do total). Upload = tamanho real.
    if (spec.variableMaxBytes) return spec.variableMaxBytes;
    return spec.bytesPerLine ? spec.bytesPerLine * height : spec.bytes;
  }
  function stateBytes(kind, height) {
    var layout = STATE_LAYOUT[kind];
    if (!layout) return 0;
    var total = 0;
    for (var i = 0; i < layout.buffers.length; i++)
      total += bufferBytes(layout.buffers[i], height);
    return total;
  }
  function supportsKind(kind) { return !!STATE_LAYOUT[kind]; }

  /* Worker: lê o estado do último quadro do wasm (cópias; a
   * memória linear pode crescer e invalidar views). Retorna
   * null se o sistema atual não tem raster GPU ou o core é
   * antigo (sem os exports) — chamador cai p/ CPU declarado. */
  function readStateFromWasm(ex) {
    if (!ex || typeof ex.emu_gpu_raster_kind !== 'function') return null;
    var kind = ex.emu_gpu_raster_kind() | 0;
    if (!supportsKind(kind)) return null;
    if (STATE_LAYOUT[kind].variable) return null; // PS1/PSP: módulo próprio
    var width = ex.emu_gpu_raster_width() | 0;
    var height = ex.emu_gpu_raster_height() | 0;
    var count = ex.emu_gpu_raster_buffer_count() | 0;
    var layout = STATE_LAYOUT[kind];
    // Só os buffers por quadro: estáticos (Neo Geo c_pix/fix/
    // l0) são dezenas de MiB e vão por geração, fora do SAB.
    var perFrame = Math.min(count, layout.buffers.length);
    var buffers = [];
    for (var i = 0; i < perFrame; i++) {
      var ptr = ex.emu_gpu_raster_buffer_ptr(i) >>> 0;
      var len = ex.emu_gpu_raster_buffer_len(i) | 0;
      buffers.push(new Uint8Array(ex.memory.buffer, ptr, len).slice());
    }
    var state = { kind: kind, width: width, height: height,
                  buffers: buffers };
    if (layout.staticFrom != null) {
      state.staticGen = staticGenOf(state);
      state.staticLens = [];
      for (var j = 0; j < layout.staticCount; j++)
        state.staticLens.push(
          ex.emu_gpu_raster_buffer_len(layout.staticFrom + j) | 0);
    }
    return state;
  }

  /* Geração estática declarada no misc/comandos do estado
   * (Neo Geo/Capcom/Konami);
   * 0 = sistema sem buffers estáticos por geração. */
  function staticGenOf(state) {
    if (!state) return 0;
    if (state.staticGen) return state.staticGen;
    var layout = STATE_LAYOUT[state.kind];
    if (!layout || layout.staticFrom == null) return 0;
    var misc = state.buffers[layout.miscIndex];
    if (!misc || misc.length < (layout.genWord + 1) * 4) return 0;
    return new DataView(misc.buffer, misc.byteOffset,
      misc.length).getUint32(layout.genWord * 4, true);
  }

  /* Worker/single-thread: lê os buffers estáticos da geração
   * atual (Neo Geo: c_pix/fix/l0; Capcom: ROM gráfica;
   * Konami: ROMs de tiles/sprites).
   * Cópias transferíveis; quem
   * chama só faz isto quando staticGenOf mudou — em regime o
   * custo é zero e a ROM fica residente na GPU da main. */
  function readStaticFromWasm(ex) {
    if (!ex || typeof ex.emu_gpu_raster_kind !== 'function') return null;
    var kind = ex.emu_gpu_raster_kind() | 0;
    var layout = STATE_LAYOUT[kind];
    if (!layout || layout.staticFrom == null) return null;
    var miscPtr = ex.emu_gpu_raster_buffer_ptr(layout.miscIndex) >>> 0;
    var miscLen = ex.emu_gpu_raster_buffer_len(layout.miscIndex) | 0;
    var misc = new Uint8Array(ex.memory.buffer, miscPtr, miscLen);
    var gen = new DataView(misc.buffer, misc.byteOffset,
      misc.length).getUint32(layout.genWord * 4, true);
    var buffers = [];
    for (var j = 0; j < layout.staticCount; j++) {
      var idx = layout.staticFrom + j;
      var ptr = ex.emu_gpu_raster_buffer_ptr(idx) >>> 0;
      var len = ex.emu_gpu_raster_buffer_len(idx) | 0;
      buffers.push(len > 0
        ? new Uint8Array(ex.memory.buffer, ptr, len).slice()
        : new Uint8Array(0));
    }
    return { kind: kind, gen: gen, buffers: buffers };
  }

  /* Empacota o estado num Uint8Array destino (ex.: região do fb
   * no SAB), buffers em sequência sem padding. Retorna bytes. */
  function packState(dst, state) {
    var off = 0;
    for (var i = 0; i < state.buffers.length; i++) {
      dst.set(state.buffers[i], off);
      off += state.buffers[i].length;
    }
    return off;
  }

  /* Inverso do packState: views (sem cópia) sobre src. Quem
   * apresenta deve subir p/ a GPU antes do próximo quadro
   * sobrescrever o SAB — writeBuffer copia na hora, então o
   * uso normal (present no mesmo tick) é seguro. */
  /* width: largura real do quadro (Mega Drive 256/320); sem ela,
   * a largura nominal do layout (SNES/NES 256). */
  function unpackState(src, kind, height, width) {
    var layout = STATE_LAYOUT[kind];
    if (!layout) return null;
    var buffers = [], off = 0;
    // Buffer variável (OAM versionada do SNES): comprimento real
    // = total empacotado - soma dos fixos (ordem preservada).
    var fixed = 0;
    for (var j = 0; j < layout.buffers.length; j++) {
      if (!layout.buffers[j].variableMaxBytes)
        fixed += bufferBytes(layout.buffers[j], height);
    }
    for (var i = 0; i < layout.buffers.length; i++) {
      var spec = layout.buffers[i];
      var n = spec.variableMaxBytes
        ? Math.max(0, Math.min(spec.variableMaxBytes, src.length - fixed))
        : bufferBytes(spec, height);
      buffers.push(src.subarray(off, off + n));
      off += n;
    }
    var state = { kind: kind, width: width || layout.width,
                  height: height, buffers: buffers };
    if (layout.staticFrom != null) state.staticGen = staticGenOf(state);
    return state;
  }

  /* ---------------- Eixos independentes F9 / Shift+F9 ----------------
   * F9        = raster: CPU wasm <-> GPU WebGPU compute
   *             (prontos em RASTER_READY; demais na fila).
   *             Onde ainda não existe (sistema pendente ou sem
   *             WebGPU), F9 declara o motivo real e NÃO mexe em
   *             nada — nem no raster, nem na apresentação.
   * Shift+F9  = apresentação: automática -> Canvas2D -> WebGL1 ->
   *             WebGL2 -> WebGPU (só os suportados) -> automática.
   * Um eixo nunca altera o outro (provado em web/tests/
   * gpu-raster.test.js). Raster GPU apresentando em WebGL/Canvas
   * passa por readback (GPU->CPU) com custo medido e declarado no
   * overlay; apresentando em WebGPU não há readback. */
  var PRESENTER_LABEL = {
    webgpu: 'WebGPU', webgl2: 'WebGL2', webgl1: 'WebGL1',
    canvas2d: 'Canvas2D', auto: 'automática'
  };
  var PRESENTER_CYCLE = ['auto', 'canvas2d', 'webgl1', 'webgl2', 'webgpu'];

  /* opts: {kind, webgpu, webgpuReason} — webgpu = device WebGPU
   * disponível (independe do apresentador escolhido no outro
   * eixo: apresentação automática em WebGL2 NÃO bloqueia o raster
   * GPU, ele apresenta com readback declarado). webgpuReason =
   * diagnóstico real da casca (navigator.gpu ausente, sem
   * adaptador, device perdido, shader recusado...). Os motivos
   * são distintos e combinam quando os dois valem:
   *   code 'pending-system'  sistema na fila (próximo nomeado)
   *   code 'no-webgpu'       sistema pronto, sem WebGPU/device
   *   code 'pending+no-webgpu' os dois ao mesmo tempo */
  function rasterAvailability(opts) {
    opts = opts || {};
    /* Antes de escolher jogo não há sistema: o raster depende
     * do sistema/jogo, não é indisponível geral (print do Abner:
     * no SNES o raster GPU liga e apresenta em WebGPU). */
    if (opts.noGame || opts.system === null)
      return { available: false, code: 'no-game',
        reason: 'raster GPU depende do sistema/jogo (' +
          readyText() + ' prontos; escolha um jogo)' +
          (opts.webgpu ? '' : '; e sem WebGPU neste ' +
            'navegador/contexto (' +
            (opts.webgpuReason || 'sem device WebGPU') + ')') };
    var pending = !supportsKind(opts.kind);
    var noWebgpu = !opts.webgpu;
    if (pending && noWebgpu)
      return { available: false, code: 'pending+no-webgpu',
        reason: pendingReason() + '; e sem WebGPU neste ' +
          'navegador/contexto (' +
          (opts.webgpuReason || 'sem device WebGPU') + ')' };
    if (pending)
      return { available: false, code: 'pending-system',
        reason: pendingReason() };
    if (noWebgpu)
      return { available: false, code: 'no-webgpu',
        reason: 'raster GPU indisponível: ' +
          (opts.webgpuReason ||
            'sem WebGPU neste navegador/contexto') +
          ' — apresentação WebGL/Canvas não tem compute, ' +
          'raster segue CPU wasm' };
    return { available: true, code: 'ok', reason: '' };
  }

  /* Estado dos dois eixos. Padrão: raster GPU onde existe
   * (é o pedido), apresentação automática. */
  function initialAxes(opts) {
    var av = rasterAvailability(opts);
    return {
      raster: av.available ? 'gpu' : 'cpu',
      presenter: 'auto',
      rasterAvailable: av.available,
      rasterReason: av.reason,
      rasterCode: av.code
    };
  }

  /* F9: alterna SÓ o raster. Indisponível: devolve o mesmo
   * estado + notice p/ a UI declarar, sem tocar apresentação. */
  function toggleRaster(axes, opts) {
    var av = rasterAvailability(opts);
    if (!av.available) {
      return { axes: axes, changed: false, notice: av.reason };
    }
    var next = {
      raster: axes.raster === 'gpu' ? 'cpu' : 'gpu',
      presenter: axes.presenter,
      rasterAvailable: true, rasterReason: '', rasterCode: 'ok'
    };
    return { axes: next, changed: true,
      notice: 'raster: ' + rasterLabel(next) + ' [F9]' };
  }

  /* Shift+F9: cicla SÓ a apresentação entre automática e os
   * apresentadores suportados, na ordem do ciclo. */
  function cyclePresenter(axes, supported) {
    supported = supported || [];
    var options = PRESENTER_CYCLE.filter(function (id) {
      return id === 'auto' || supported.indexOf(id) >= 0;
    });
    var i = options.indexOf(axes.presenter);
    var nextPresenter = options[(i + 1) % options.length];
    var next = {
      raster: axes.raster,
      presenter: nextPresenter,
      rasterAvailable: axes.rasterAvailable,
      rasterReason: axes.rasterReason,
      rasterCode: axes.rasterCode
    };
    return { axes: next, changed: nextPresenter !== axes.presenter,
      notice: 'apresentação: ' + presenterLabel(next) + ' [Shift+F9]' };
  }

  function rasterLabel(axes) {
    return axes.raster === 'gpu'
      ? 'GPU WebGPU (compute)' : 'CPU wasm';
  }
  function presenterLabel(axes, activePresenter) {
    if (axes.presenter === 'auto')
      return 'automática' + (activePresenter
        ? ' (' + (PRESENTER_LABEL[activePresenter] || activePresenter) + ')'
        : '');
    return PRESENTER_LABEL[axes.presenter] || axes.presenter;
  }
  /* Rótulos dos botões/seletores separados da UI. */
  function axesLabels(axes, activePresenter) {
    return {
      rasterButton: 'F9 · raster ' + rasterLabel(axes) +
        (axes.rasterAvailable ? ''
          : axes.rasterCode === 'no-game' ? ' (depende do jogo)'
          : axes.rasterCode === 'pending-system' ||
            axes.rasterCode === 'pending+no-webgpu'
            ? ' (GPU pendente neste sistema)'
            : ' (GPU indisponível sem WebGPU)'),
      presenterButton: 'Shift+F9 · apresentação ' +
        presenterLabel(axes, activePresenter)
    };
  }
  /* Raster GPU + apresentador que não é WebGPU = readback. */
  function needsReadback(axes, activePresenter) {
    return axes.raster === 'gpu' && activePresenter !== 'webgpu';
  }

  /* Overlay: dois estados + emu+render+apres=total. readbackMs
   * (quando há) entra declarado dentro do render e nomeado. */
  function fmtMs(ms) {
    return (Math.round(ms * 100) / 100).toFixed(2).replace('.', ',');
  }
  function overlayText(o) {
    var total = o.emuMs + o.renderMs + o.apresMs;
    var lines = 'raster ' + rasterLabel(o.axes) +
      ' · apresentação ' + presenterLabel(o.axes, o.activePresenter) +
      '\n' +
      'emu ' + fmtMs(o.emuMs) + ' + render ' + fmtMs(o.renderMs) +
      ' + apres ' + fmtMs(o.apresMs) + ' = ' + fmtMs(total) + ' ms';
    var notes = [];
    if (o.renderKind) notes.push('render: ' + o.renderKind);
    if (o.readbackMs != null)
      notes.push('readback GPU->CPU ' + fmtMs(o.readbackMs) +
        ' ms (raster GPU apresentando fora do WebGPU)');
    if (notes.length) lines += ' (' + notes.join('; ') + ')';
    return lines;
  }

  /* ==================================================================
   * Shader NES (tileline) — port WGSL 1:1 de
   * src/frontend/android_shaders/tileline.glsl (compute GLES 3.1,
   * gerado de src/video/shaders/tileline.frag). Workgroup 64x4,
   * palavras das 4 linhas em workgroup memory. system: 0 NES,
   * 1 Mega Drive (export ligado no web_main, kind=3).
   * Bindings: 0 words (read), 1 fb (read_write), 2 uniform.
   * ================================================================== */
  var TILELINE_WGSL = /* wgsl */`
struct FrameInfo {
  system: u32,
  words_per_line: u32,
  frame_w: u32,
  frame_h: u32,
};
@group(0) @binding(0) var<storage, read> words: array<u32>;
@group(0) @binding(1) var<storage, read_write> fb: array<u32>;
@group(0) @binding(2) var<uniform> frame: FrameInfo;

var<workgroup> sh_words: array<array<u32, 358>, 4>;
var<private> sh_line: u32;

fn W(base: u32, i: u32) -> u32 { return sh_words[base][i]; }

fn argbPack(c: u32) -> u32 {
  return ((c >> 16u) & 0xFFu) | (((c >> 8u) & 0xFFu) << 8u) |
         ((c & 0xFFu) << 16u) | 0xFF000000u;
}

// ---------------- NES ----------------
// Linha: meta_w, colors[32] ARGB, bg[33] (lo|hi<<8|pal<<16),
// sprites[8] (lo|hi<<8|x<<16|attr<<24), ordem de prioridade.
fn nesPixel(base: u32, x: u32) -> u32 {
  let meta_w = W(base, 0u);
  let mask = meta_w & 0xFFu;
  let fine_x = (meta_w >> 8u) & 7u;
  let spr_count = (meta_w >> 16u) & 0xFFu;
  let show_bg = (meta_w & (1u << 24u)) != 0u;
  let show_spr = (meta_w & (1u << 25u)) != 0u;

  var bg_pal_idx = 0u;
  var bg_opaque = false;
  if (show_bg && !(x < 8u && (mask & 0x02u) == 0u)) {
    let sx = x + fine_x;
    let tile = W(base, 33u + (sx >> 3u));
    let bit = 7u - (sx & 7u);
    let pix = (((tile >> 8u) >> bit) & 1u) * 2u + ((tile >> bit) & 1u);
    if (pix != 0u) {
      bg_opaque = true;
      bg_pal_idx = ((tile >> 16u) & 3u) * 4u + pix;
    }
  }

  var spr_pal_idx = 0u;
  var spr_opaque = false;
  var spr_behind = false;
  if (show_spr && !(x < 8u && (mask & 0x04u) == 0u)) {
    for (var i = 0u; i < 8u; i++) {
      if (i >= spr_count) { break; }
      let s = W(base, 66u + i);
      let sx0 = (s >> 16u) & 0xFFu;
      if (x < sx0 || x >= sx0 + 8u) { continue; }
      let bit = 7u - (x - sx0);
      let pix = (((s >> 8u) >> bit) & 1u) * 2u + ((s >> bit) & 1u);
      if (pix == 0u) { continue; }
      spr_opaque = true;
      spr_behind = ((s >> 24u) & 0x20u) != 0u;
      spr_pal_idx = 16u + (((s >> 24u) & 3u) * 4u) + pix;
      break;
    }
  }

  var idx = 0u;
  if (spr_opaque && (!bg_opaque || !spr_behind)) { idx = spr_pal_idx; }
  else if (bg_opaque) { idx = bg_pal_idx; }
  return argbPack(W(base, 1u + idx));
}

// ---------------- Mega Drive (system=1) ----------------
fn cramWord(base: u32, i: u32) -> u32 {
  return (W(base, 2u + (i >> 1u)) >> ((i & 1u) * 16u)) & 0xFFFFu;
}

fn mdColor(base: u32, pal_idx: u32, bright: u32) -> u32 {
  let word = cramWord(base, pal_idx);
  let cr = (word >> 1u) & 7u;
  let cg = (word >> 5u) & 7u;
  let cb = (word >> 9u) & 7u;
  var lr = cr * 2u; var lg = cg * 2u; var lb = cb * 2u;
  if (bright == 1u) { lr = cr; lg = cg; lb = cb; }
  else if (bright == 2u) { lr = cr + 7u; lg = cg + 7u; lb = cb + 7u; }
  return ((lr * 583u) >> 5u) | (((lg * 583u) >> 5u) << 8u) |
         (((lb * 583u) >> 5u) << 16u) | 0xFF000000u;
}

fn mdPixel(base: u32, x: u32) -> u32 {
  let meta_w = W(base, 0u);
  let backdrop = ((meta_w >> 13u) & 3u) * 16u + ((meta_w >> 9u) & 0xFu);
  let sh = (meta_w & (1u << 15u)) != 0u;
  let display = (meta_w & (1u << 16u)) != 0u;
  let span_count = (meta_w >> 17u) & 0xFFu;
  if (!display) { return mdColor(base, backdrop, 0u); }

  var layer_idx = array<u32, 3>(0u, 0u, 0u);
  var layer_pal = array<u32, 3>(0u, 0u, 0u);
  var layer_prio = array<bool, 3>(false, false, false);
  var layer_present = array<bool, 3>(false, false, false);
  for (var i = 0u; i < span_count; i++) {
    let s0 = W(base, 34u + i * 2u);
    let x0 = s0 & 0x1FFu;
    let count = (s0 >> 9u) & 0x1Fu;
    if (x < x0 || x >= x0 + count) { continue; }
    let layer = (s0 >> 14u) & 3u;
    if (layer_present[layer]) { continue; }
    let offset = (s0 >> 19u) & 7u;
    let nibbles = W(base, 35u + i * 2u);
    let idx = (nibbles >> ((offset + (x - x0)) * 4u)) & 0xFu;
    if (idx == 0u) { continue; }
    layer_present[layer] = true;
    layer_idx[layer] = idx;
    layer_pal[layer] = (s0 >> 16u) & 3u;
    layer_prio[layer] = (s0 & (1u << 18u)) != 0u;
    if (layer_present[0] && layer_present[1] && layer_present[2]) { break; }
  }

  var tier = 0u;
  var winner = backdrop;
  var winner_idx = (meta_w >> 9u) & 0xFu;
  if (layer_present[0]) {
    tier = select(1u, 4u, layer_prio[0]);
    winner = layer_pal[0] * 16u + layer_idx[0];
    winner_idx = layer_idx[0];
  }
  let tier_a = select(2u, 5u, layer_prio[1]);
  if (layer_present[1] && tier_a > tier) {
    tier = tier_a;
    winner = layer_pal[1] * 16u + layer_idx[1];
    winner_idx = layer_idx[1];
  }

  if (layer_present[2]) {
    let s_idx = layer_idx[2];
    let s_pal = layer_pal[2];
    if (sh && s_pal == 3u && (s_idx == 14u || s_idx == 15u)) {
      return mdColor(base, winner, select(1u, 2u, s_idx == 14u));
    }
    let sprite_tier = select(3u, 6u, layer_prio[2]);
    if (sprite_tier > tier) {
      let bright = select(0u, 1u, sh && !layer_prio[2] && s_idx != 14u);
      return mdColor(base, s_pal * 16u + s_idx, bright);
    }
  }
  let bright = select(0u, 1u, sh && tier < 4u && winner_idx != 14u);
  return mdColor(base, winner, bright);
}

fn pixelMain(x: u32, y: u32) -> u32 {
  if (x >= frame.frame_w || y >= frame.frame_h) { return 0xFF000000u; }
  if (frame.system == 0u) { return nesPixel(sh_line, x); }
  return mdPixel(sh_line, x);
}

@compute @workgroup_size(64, 4)
fn main(@builtin(global_invocation_id) gid: vec3<u32>,
        @builtin(local_invocation_id) lid: vec3<u32>,
        @builtin(workgroup_id) wg: vec3<u32>) {
  let x = gid.x;
  let y = gid.y;
  let tid = lid.y * 64u + lid.x;
  sh_line = lid.y;
  let wpl = frame.words_per_line;
  let line0 = wg.y * 4u;
  for (var k = tid; k < 4u * wpl; k += 256u) {
    let line = line0 + k / wpl;
    let col = k - (k / wpl) * wpl;
    sh_words[k / wpl][col] =
      select(0u, words[line * wpl + col], line < frame.frame_h);
  }
  workgroupBarrier();
  if (x >= frame.frame_w || y >= frame.frame_h) { return; }
  fb[y * frame.frame_w + x] = pixelMain(x, y);
}
`;

  /* ==================================================================
   * Shader SNES — port WGSL 1:1 de
   * src/frontend/android_shaders/snes.glsl (compute GLES 3.1 com
   * caches em shared memory, gerado de
   * src/video/shaders/snes_scanline.frag). Reconstrói cada pixel
   * do estado por scanline + VRAM/OAM/CGRAM: mesma prioridade,
   * janelas, color math, mosaic, Mode 7 e limite de sprites do
   * renderer software (referência de equivalência).
   * Bindings: 0 vram, 1 oam, 2 cgram, 3 states (read),
   *           4 fb (read_write), 5 uniform {height,...}.
   * Workgroup 64x4 (4 scanlines); dispatch (4, ceil(height/4)).
   * ================================================================== */
  var SNES_WGSL = /* wgsl */`
struct FrameInfo {
  height: u32,
  reserved0: u32,
  reserved1: u32,
  reserved2: u32,
};
@group(0) @binding(0) var<storage, read> vram: array<u32>;
@group(0) @binding(1) var<storage, read> oam: array<u32>;
@group(0) @binding(2) var<storage, read> cgram: array<u32>;
@group(0) @binding(3) var<storage, read> states: array<u32>;
@group(0) @binding(4) var<storage, read_write> fb: array<u32>;
@group(0) @binding(5) var<uniform> frame: FrameInfo;

var<workgroup> sh_oam: array<array<u32, 136>, 4>; // versão de cada linha (w21)
var<workgroup> sh_cgram: array<array<u32, 128>, 4>;
var<workgroup> sh_state: array<array<u32, 22>, 4>; // +w21 oam_version
var<workgroup> sh_par: array<array<u32, 10>, 4>;
var<workgroup> sh_spr_count: array<i32, 4>;
var<workgroup> sh_spr: array<array<array<u32, 2>, 32>, 4>;
var<workgroup> sh_bg: array<array<u32, 256>, 4>;
var<private> spr_line: u32;

fn vramWord(i: u32) -> u32 {
  return (vram[(i & 0x7FFFu) >> 1u] >> ((i & 1u) * 16u)) & 0xFFFFu;
}
fn oamByte(i: u32) -> u32 {
  return (sh_oam[spr_line][i >> 2u] >> ((i & 3u) * 8u)) & 0xFFu;
}
fn cgramWord(i: u32) -> u32 {
  return (sh_cgram[spr_line][(i & 0xFFu) >> 1u] >> ((i & 1u) * 16u)) & 0xFFFFu;
}

fn W(i: u32) -> u32 { return sh_state[spr_line][i]; }
fn byteAt(word: u32, idx: u32) -> u32 { return (word >> (idx * 8u)) & 0xFFu; }

fn f_inidisp() -> u32 { return byteAt(W(0u), 0u); }
fn f_obsel() -> u32 { return byteAt(W(0u), 1u); }
fn f_bgmode() -> u32 { return byteAt(W(0u), 2u); }
fn f_mosaic() -> u32 { return byteAt(W(0u), 3u); }
fn f_bgsc(n: u32) -> u32 { return byteAt(W(1u), n); }
fn f_bgnba(n: u32) -> u32 { return byteAt(W(2u), n); }
fn f_hofs(n: u32) -> u32 {
  return (W(3u + (n >> 1u)) >> ((n & 1u) * 16u)) & 0xFFFFu;
}
fn f_vofs(n: u32) -> u32 {
  return (W(5u + (n >> 1u)) >> ((n & 1u) * 16u)) & 0xFFFFu;
}
fn f_m7sel() -> u32 { return byteAt(W(7u), 0u); }
fn f_w12sel() -> u32 { return byteAt(W(7u), 1u); }
fn f_w34sel() -> u32 { return byteAt(W(7u), 2u); }
fn f_wobjsel() -> u32 { return byteAt(W(7u), 3u); }
fn f_wh(n: u32) -> u32 { return byteAt(W(8u), n); }
fn f_wbglog() -> u32 { return byteAt(W(9u), 0u); }
fn f_wobjlog() -> u32 { return byteAt(W(9u), 1u); }
fn f_tm() -> u32 { return byteAt(W(9u), 2u); }
fn f_ts() -> u32 { return byteAt(W(9u), 3u); }
fn f_tmw() -> u32 { return byteAt(W(10u), 0u); }
fn f_tsw() -> u32 { return byteAt(W(10u), 1u); }
fn f_cgwsel() -> u32 { return byteAt(W(10u), 2u); }
fn f_cgadsub() -> u32 { return byteAt(W(10u), 3u); }
fn f_fixed() -> u32 { return W(11u) & 0xFFFFu; }
fn f_setini() -> u32 { return byteAt(W(11u), 2u); }
fn f_oam_priority() -> bool { return (W(11u) & 0x01000000u) != 0u; }
fn f_oam_addr() -> u32 { return W(12u) & 0xFFFFu; }
fn f_m7(i: u32) -> i32 { return i32(W(13u + i)); }

fn bppOf(mode: u32, n: u32) -> i32 {
  switch (mode * 4u + n) {
    case 0u, 1u, 2u, 3u: { return 2; }
    case 4u, 5u: { return 4; }
    case 6u: { return 2; }
    case 8u, 9u: { return 4; }
    case 12u: { return 8; }
    case 13u: { return 4; }
    case 16u: { return 8; }
    case 17u: { return 2; }
    case 20u: { return 4; }
    case 21u: { return 2; }
    case 24u: { return 4; }
    default: { return 0; }
  }
}

fn zOf(zm: u32, layer: u32, pri: i32) -> i32 {
  var packed = 0u;
  switch (zm * 5u + layer) {
    case 0u: { packed = 0x00B8u; }
    case 1u: { packed = 0x00A7u; }
    case 2u: { packed = 0x0052u; }
    case 3u: { packed = 0x0041u; }
    case 4u: { packed = 0xC963u; }
    case 5u: { packed = 0x0096u; }
    case 6u: { packed = 0x0085u; }
    case 7u: { packed = 0x0031u; }
    case 9u: { packed = 0xA742u; }
    case 10u: { packed = 0x0073u; }
    case 11u: { packed = 0x0051u; }
    case 14u: { packed = 0x8642u; }
    case 15u: { packed = 0x0073u; }
    case 16u: { packed = 0x0051u; }
    case 19u: { packed = 0x8642u; }
    case 20u: { packed = 0x0073u; }
    case 21u: { packed = 0x0051u; }
    case 24u: { packed = 0x8642u; }
    case 25u: { packed = 0x0073u; }
    case 26u: { packed = 0x0051u; }
    case 29u: { packed = 0x8642u; }
    case 30u: { packed = 0x0051u; }
    case 34u: { packed = 0x6432u; }
    case 35u: { packed = 0x0033u; }
    case 36u: { packed = 0x0051u; }
    case 39u: { packed = 0x7642u; }
    case 40u: { packed = 0x0096u; }
    case 41u: { packed = 0x0085u; }
    case 42u: { packed = 0x00B1u; }
    case 44u: { packed = 0xA742u; }
    default: { packed = 0u; }
  }
  return i32((packed >> (u32(pri) * 4u)) & 0xFu);
}

fn sprSize(sel: u32, big: u32) -> vec2<i32> {
  let wl = select(0x44544333u, 0x55665654u, big != 0u);
  let hl = select(0x55544333u, 0x56665654u, big != 0u);
  let sh = sel * 4u;
  return vec2<i32>(i32(1u << ((wl >> sh) & 0xFu)),
                   i32(1u << ((hl >> sh) & 0xFu)));
}

fn mapEntry(n: u32, tx: u32, ty: u32) -> u32 {
  let sc = f_bgsc(n);
  let base = (sc & 0xFCu) << 8u;
  var off = ((ty & 31u) << 5u) | (tx & 31u);
  if ((tx & 32u) != 0u && (sc & 1u) != 0u) { off += 0x400u; }
  if ((ty & 32u) != 0u && (sc & 2u) != 0u) {
    off += select(0x400u, 0x800u, (sc & 1u) != 0u);
  }
  return vramWord(base + off);
}

fn tilePixel(addr: u32, bpp: i32, fy: u32, fx: u32) -> u32 {
  let sh = 7u - fx;
  let p0 = vramWord(addr + fy);
  var c = (p0 >> sh) & 1u;
  c |= ((p0 >> (sh + 8u)) & 1u) << 1u;
  if (bpp >= 4) {
    let p1 = vramWord(addr + 8u + fy);
    c |= ((p1 >> sh) & 1u) << 2u;
    c |= ((p1 >> (sh + 8u)) & 1u) << 3u;
  }
  if (bpp == 8) {
    let p2 = vramWord(addr + 16u + fy);
    let p3 = vramWord(addr + 24u + fy);
    c |= ((p2 >> sh) & 1u) << 4u;
    c |= ((p2 >> (sh + 8u)) & 1u) << 5u;
    c |= ((p3 >> sh) & 1u) << 6u;
    c |= ((p3 >> (sh + 8u)) & 1u) << 7u;
  }
  return c;
}

fn directColor(c: u32, pal: u32) -> u32 {
  let r = ((c & 7u) << 2u) | ((pal & 1u) << 1u);
  let g = (((c >> 3u) & 7u) << 2u) | (pal & 2u);
  let b = (((c >> 6u) & 3u) << 3u) | (pal & 4u);
  return r | (g << 5u) | (b << 10u);
}

// Pixel de BG: x=índice CGRAM (-1 transparente, bit16 = cor
// direta), y=prioridade.
fn bgPixel(n: u32, mode: u32, v_line: u32, width: u32,
           x: u32) -> vec2<i32> {
  let bpp = bppOf(mode, n);
  let big = (f_bgmode() & (0x10u << n)) != 0u;
  let tile_w = select(8u, 16u, big || width == 512u);
  let tile_h = select(8u, 16u, big);
  let pal_base = select(0, i32(n) * 32, mode == 0u);
  let tile_base = f_bgnba(n) << 12u;
  let tile_words = u32(bpp) * 4u;
  var hs = f_hofs(n);
  let vs = f_vofs(n);
  let mos = select(1u, (f_mosaic() >> 4u) + 1u,
                   (f_mosaic() & (1u << n)) != 0u);
  var yy = v_line;
  if (mos > 1u) { yy = v_line - ((v_line - 1u) % mos); }
  let opt = mode == 2u || mode == 4u || mode == 6u;
  let hires_shift = select(0u, 1u, width == 512u);
  if (width == 512u) { hs <<= 1u; }

  var sx = x;
  if (mos > 1u) {
    let mx = sx >> hires_shift;
    sx = (mx - (mx % mos)) << hires_shift;
  }
  var lhs = hs;
  var lvs = vs;
  if (opt && ((sx + (hs & 7u)) >> 3u) >= 1u) {
    let col = ((sx + (hs & 7u)) >> 3u) - 1u;
    let ox = (f_hofs(2u) >> 3u) + col;
    let oy = f_vofs(2u) >> 3u;
    var eh = mapEntry(2u, ox, oy);
    var ev = 0u;
    if (mode == 4u) {
      if ((eh & 0x8000u) != 0u) { ev = eh; eh = 0u; }
    } else {
      ev = mapEntry(2u, ox, oy + 1u);
    }
    let bit = 0x2000u << n;
    if ((eh & bit) != 0u) {
      let nh = eh & 0x3FFu;
      lhs = select((nh & 0x3F8u) | (hs & 7u),
                   (nh << 1u) | (hs & 15u), hires_shift == 1u);
    }
    if ((ev & bit) != 0u) { lvs = ev & 0x3FFu; }
  }
  let px = sx + lhs;
  let py = yy + lvs;
  let entry = mapEntry(n, px >> select(3u, 4u, tile_w == 16u),
                          py >> select(3u, 4u, tile_h == 16u));
  let hflip = (entry & 0x4000u) != 0u;
  let vflip = (entry & 0x8000u) != 0u;
  var tile = entry & 0x3FFu;
  var fy = py & 7u;
  var fx = px & 7u;
  if (tile_w == 16u) {
    var subx = (px >> 3u) & 1u;
    if (hflip) { subx ^= 1u; }
    tile += subx;
  }
  if (tile_h == 16u) {
    var suby = (py >> 3u) & 1u;
    if (vflip) { suby ^= 1u; }
    tile += suby << 4u;
  }
  if (vflip) { fy = 7u - fy; }
  let t_addr = (tile_base + (tile & 0x3FFu) * tile_words) & 0x7FFFu;
  if (hflip) { fx = 7u - fx; }
  let c = tilePixel(t_addr, bpp, fy, fx);
  if (c == 0u) { return vec2<i32>(-1, 0); }
  let pal = (entry >> 10u) & 7u;
  var pix = 0;
  if (bpp == 8) {
    pix = select(i32(c), i32(0x10000u | directColor(c, pal)),
                 (f_cgwsel() & 1u) != 0u);
  } else if (bpp == 4) {
    pix = pal_base + i32(pal) * 16 + i32(c);
  } else {
    pix = pal_base + i32(pal) * 4 + i32(c);
  }
  return vec2<i32>(pix, i32((entry >> 13u) & 1u));
}

fn clip10(v: i32) -> i32 {
  if ((v & 0x2000) != 0) { return v | ~0x3FF; }
  return v & 0x3FF;
}

fn mode7Pixel(v_line: u32, extbg: bool, x: u32) -> vec2<i32> {
  var a = f_m7(0u); let b = f_m7(1u);
  let c = f_m7(2u); var d = f_m7(3u);
  if (a == 0 && b == 0 && c == 0 && d == 0) { a = 0x0100; d = 0x0100; }
  let cx = f_m7(4u); let cy = f_m7(5u);
  let large_map = (f_m7sel() & 0x80u) != 0u;
  let fill_tile0 = (f_m7sel() & 0x40u) != 0u;
  let mos = select(1u, (f_mosaic() >> 4u) + 1u,
                   (f_mosaic() & 1u) != 0u);
  var sy = i32(v_line);
  if (mos > 1u) { sy = i32(v_line - ((v_line - 1u) % mos)); }
  if ((f_m7sel() & 2u) != 0u) { sy = 255 - sy; }
  let hc = clip10(f_m7(6u) - cx);
  let vc = clip10(f_m7(7u) - cy);
  let basex = ((a * hc) & ~63) + ((b * sy) & ~63) +
              ((b * vc) & ~63) + (cx << 8u);
  let basey = ((c * hc) & ~63) + ((d * sy) & ~63) +
              ((d * vc) & ~63) + (cy << 8u);

  var sx = i32(x);
  if (mos > 1u) { sx = i32(x - (x % mos)); }
  if ((f_m7sel() & 1u) != 0u) { sx = 255 - sx; }
  var px = (basex + a * sx) >> 8u;
  var py = (basey + c * sx) >> 8u;
  var tile = 0u;
  if (!large_map) {
    px &= 0x3FF; py &= 0x3FF;
    tile = vramWord(u32(((py & ~7) << 4u) | (px >> 3u))) & 0xFFu;
  } else if (px < 0 || px > 0x3FF || py < 0 || py > 0x3FF) {
    if (fill_tile0) { tile = 0u; }
    else { return vec2<i32>(-1, 0); }
  } else {
    tile = vramWord(u32(((py & ~7) << 4u) | (px >> 3u))) & 0xFFu;
  }
  var col = (vramWord((tile << 6u) | (u32(py & 7) << 3u) |
                      u32(px & 7)) >> 8u) & 0xFFu;
  var pri = 0;
  if (extbg) { pri = i32(col >> 7u); col &= 0x7Fu; }
  if (col == 0u) { return vec2<i32>(-1, 0); }
  if ((f_cgwsel() & 1u) != 0u && !extbg) {
    return vec2<i32>(i32(0x10000u | directColor(col, 0u)), pri);
  }
  return vec2<i32>(i32(col), pri);
}

// (elegível 0/1, sx, w) — sem out param no WGSL.
fn spriteEligible(n: u32, sel: u32, v_line: u32) -> vec3<i32> {
  let hi = (oamByte(0x200u + (n >> 2u)) >> ((n & 3u) << 1u)) & 3u;
  let big = (hi >> 1u) & 1u;
  let size = sprSize(sel, big);
  let sy = oamByte(n * 4u + 1u);
  let row = (v_line - sy - 1u) & 0xFFu;
  var sx = i32(oamByte(n * 4u) | ((hi & 1u) << 8u));
  if (sx >= 256) { sx -= 512; }
  let ok = row < u32(size.y) && (sx == -256 || sx + size.x > 0);
  return vec3<i32>(select(0, 1, ok), sx, size.x);
}
`;

  var SNES_WGSL_2 = /* wgsl */`
fn buildLineParams(y: u32) {
  let mode = f_bgmode() & 7u;
  let zm = select(mode, 8u, mode == 1u && (f_bgmode() & 8u) != 0u);
  let hires = mode == 5u || mode == 6u;
  let force = y >= frame.height || (f_inidisp() & 0x80u) != 0u;
  let both = f_tm() | f_ts();
  var fast = 0u;
  if (!force && mode != 7u && !hires &&
      mode != 2u && mode != 4u && mode != 6u) {
    for (var n = 0u; n < 4u; n++) {
      if ((both & (1u << n)) == 0u) { continue; }
      if (bppOf(mode, n) == 0) { continue; }
      if ((f_mosaic() & (1u << n)) != 0u) { continue; }
      if ((f_bgmode() & (0x10u << n)) != 0u) { continue; }
      fast |= 1u << n;
    }
  }
  sh_par[spr_line][0] = mode | (zm << 8u) |
    select(0u, 0x10000u, hires) | select(0u, 0x20000u, force) |
    ((f_inidisp() & 15u) << 18u) | (fast << 24u);
  sh_par[spr_line][1] = f_tm() | (f_ts() << 8u) |
    (f_tmw() << 16u) | (f_tsw() << 24u);
  sh_par[spr_line][2] = f_cgwsel() | (f_cgadsub() << 8u) |
    (f_setini() << 16u) | (f_obsel() << 24u);
  sh_par[spr_line][3] = f_fixed();
  sh_par[spr_line][4] = f_wh(0u) | (f_wh(1u) << 8u) |
    (f_wh(2u) << 16u) | (f_wh(3u) << 24u);
  let sel0 = f_w12sel() & 15u;
  let sel1 = f_w12sel() >> 4u;
  let sel2 = f_w34sel() & 15u;
  let sel3 = f_w34sel() >> 4u;
  let sel4 = f_wobjsel() & 15u;
  let sel5 = f_wobjsel() >> 4u;
  sh_par[spr_line][5] = sel0 | (sel1 << 8u) | (sel2 << 16u) |
    (sel3 << 24u);
  sh_par[spr_line][6] = sel4 | (sel5 << 8u) |
    ((f_wbglog() & 3u) << 16u) |
    (((f_wbglog() >> 2u) & 3u) << 18u) |
    (((f_wbglog() >> 4u) & 3u) << 20u) |
    (((f_wbglog() >> 6u) & 3u) << 22u) |
    ((f_wobjlog() & 3u) << 24u) |
    (((f_wobjlog() >> 2u) & 3u) << 26u);
}

fn windowMaskFast(layer: u32, x: u32) -> bool {
  var sel = 0u;
  if (layer < 4u) {
    sel = (sh_par[spr_line][5] >> (layer * 8u)) & 0xFFu;
  } else {
    sel = (sh_par[spr_line][6] >> ((layer - 4u) * 8u)) & 0xFFu;
  }
  let logic = (sh_par[spr_line][6] >> (16u + layer * 2u)) & 3u;
  let e1 = (sel & 2u) != 0u;
  let e2 = (sel & 8u) != 0u;
  if (!e1 && !e2) { return false; }
  let wh = sh_par[spr_line][4];
  var in1 = x >= (wh & 0xFFu) && x <= ((wh >> 8u) & 0xFFu);
  if ((sel & 1u) != 0u) { in1 = !in1; }
  var in2 = x >= ((wh >> 16u) & 0xFFu) && x <= (wh >> 24u);
  if ((sel & 4u) != 0u) { in2 = !in2; }
  if (e1 && !e2) { return in1; }
  if (e2 && !e1) { return in2; }
  if (logic == 0u) { return in1 || in2; }
  if (logic == 1u) { return in1 && in2; }
  if (logic == 2u) { return in1 != in2; }
  return in1 == in2;
}

fn decodeBgTile(n: u32, y: u32, col_off: u32) {
  let mode = sh_par[spr_line][0] & 7u;
  let bpp = bppOf(mode, n);
  let pal_base = select(0, i32(n) * 32, mode == 0u);
  let tile_base = f_bgnba(n) << 12u;
  let tile_words = u32(bpp) * 4u;
  let hs = f_hofs(n);
  let py = y + 1u + f_vofs(n);
  let col = (hs >> 3u) + col_off;
  if ((col << 3u) >= hs + 256u) { return; }
  let entry = mapEntry(n, col, py >> 3u);
  let hflip = (entry & 0x4000u) != 0u;
  let vflip = (entry & 0x8000u) != 0u;
  let tile = entry & 0x3FFu;
  var fy = py & 7u;
  if (vflip) { fy = 7u - fy; }
  let t_addr = (tile_base + tile * tile_words) & 0x7FFFu;
  let p0 = vramWord(t_addr + fy);
  let p1 = select(0u, vramWord(t_addr + 8u + fy), bpp >= 4);
  let p2 = select(0u, vramWord(t_addr + 16u + fy), bpp == 8);
  let p3 = select(0u, vramWord(t_addr + 24u + fy), bpp == 8);
  let pal = (entry >> 10u) & 7u;
  let pri = (entry >> 13u) & 1u;
  for (var fxs = 0u; fxs < 8u; fxs++) {
    let sx = i32((col << 3u) + fxs) - i32(hs);
    if (sx < 0 || sx >= 256) { continue; }
    let fx = select(fxs, 7u - fxs, hflip);
    let sh = 7u - fx;
    var c = (p0 >> sh) & 1u;
    c |= ((p0 >> (sh + 8u)) & 1u) << 1u;
    if (bpp >= 4) {
      c |= ((p1 >> sh) & 1u) << 2u;
      c |= ((p1 >> (sh + 8u)) & 1u) << 3u;
    }
    if (bpp == 8) {
      c |= ((p2 >> sh) & 1u) << 4u;
      c |= ((p2 >> (sh + 8u)) & 1u) << 5u;
      c |= ((p3 >> sh) & 1u) << 6u;
      c |= ((p3 >> (sh + 8u)) & 1u) << 7u;
    }
    var code = 0u;
    if (c != 0u) {
      var pix = 0;
      if (bpp == 8) {
        pix = select(i32(c), i32(0x10000u | directColor(c, pal)),
                     (f_cgwsel() & 1u) != 0u);
      } else if (bpp == 4) {
        pix = pal_base + i32(pal) * 16 + i32(c);
      } else {
        pix = pal_base + i32(pal) * 4 + i32(c);
      }
      code = u32(pix + 1) | (pri << 18u);
    }
    sh_bg[spr_line][u32(sx)] = code;
  }
}

fn evalSpriteCandidate(y: u32, i: u32) {
  sh_bg[spr_line][i * 2u] = 0u;
  sh_bg[spr_line][i * 2u + 1u] = 0xFF00u; // inválido
  if (y >= frame.height) { return; }
  if ((f_inidisp() & 0x80u) != 0u) { return; }
  if (((f_tm() | f_ts()) & 0x10u) == 0u) { return; }
  let v_line = y + 1u;
  let sel = (f_obsel() >> 5u) & 7u;
  let first = select(0u, (f_oam_addr() >> 1u) & 127u, f_oam_priority());
  let n = (first + i) & 127u;
  let elig = spriteEligible(n, sel, v_line);
  if (elig.x == 0) { return; }
  var sx = elig.y;
  let w = elig.z;
  if (sx == -256) { sx = 0; }
  let ncols = w / 8;
  var cxi_first = 0;
  while (cxi_first < ncols && sx + cxi_first * 8 <= -8) { cxi_first++; }
  var cxi_last = ncols;
  while (cxi_last > cxi_first && sx + (cxi_last - 1) * 8 >= 256) {
    cxi_last--;
  }
  sh_bg[spr_line][i * 2u] = u32(sx + 256) |
    (u32(w) << 9u) | (oamByte(n * 4u + 3u) << 16u) |
    (oamByte(n * 4u + 1u) << 24u);
  sh_bg[spr_line][i * 2u + 1u] = oamByte(n * 4u + 2u) |
    (u32(cxi_first) << 16u) |
    (u32(cxi_last - cxi_first) << 24u);
}

fn compactSpriteLine() {
  var count = 0;
  for (var i = 0u; i < 128u && count < 32; i++) {
    let w1 = sh_bg[spr_line][i * 2u + 1u];
    if (((w1 >> 8u) & 0xFFu) == 0xFFu) { continue; }
    sh_spr[spr_line][count][0] = sh_bg[spr_line][i * 2u];
    sh_spr[spr_line][count][1] = w1;
    count++;
  }
  var tiles = 0u;
  for (var i = count - 1; i >= 0; i--) {
    sh_spr[spr_line][i][1] |= tiles << 8u;
    tiles += sh_spr[spr_line][i][1] >> 24u;
    if (tiles > 34u) { tiles = 34u; }
  }
  sh_spr_count[spr_line] = count;
}

fn spritePixel(v_line: u32, x: u32) -> vec2<i32> {
  let obsel = (sh_par[spr_line][2] >> 24u) & 0xFFu;
  let base = (obsel & 7u) << 13u;
  let gap = (((obsel >> 3u) & 3u) + 1u) << 12u;
  let count = sh_spr_count[spr_line];
  for (var i = 0; i < count; i++) {
    let w0 = sh_spr[spr_line][i][0];
    let sx = i32(w0 & 0x1FFu) - 256;
    let w = i32((w0 >> 9u) & 0x7Fu);
    if (i32(x) < sx || i32(x) >= sx + w) { continue; }
    let w1 = sh_spr[spr_line][i][1];
    let tiles_before = (w1 >> 8u) & 0xFFu;
    if (tiles_before >= 34u) { continue; }
    if ((w1 >> 24u) == 0u) { continue; }
    let cxi = (i32(x) - sx) >> 3u;
    var visible_before = cxi - i32((w1 >> 16u) & 0xFFu);
    if (visible_before < 0) { visible_before = 0; }
    if (tiles_before + u32(visible_before) >= 34u) { continue; }
    let attr = (w0 >> 16u) & 0xFFu;
    let sy = w0 >> 24u;
    let tile_num = w1 & 0xFFu;
    let ncols = w >> 3u;
    let y_gap = (v_line - sy - 1u) & 0xFFu;
    var row = y_gap;
    if ((attr & 0x80u) != 0u) {
      let uw = u32(w);
      row = select(uw * 3u - 1u - y_gap, uw - 1u - y_gap, y_gap < uw);
    }
    let table = select(base, base + gap, (attr & 1u) != 0u);
    let trow = ((tile_num >> 4u) + (row >> 3u)) & 15u;
    let fy = row & 7u;
    let col = select(u32(cxi), u32(ncols - 1 - cxi),
                     (attr & 0x40u) != 0u);
    let dx = sx + cxi * 8;
    let tcol = ((tile_num & 15u) + col) & 15u;
    let addr = (table + (((trow << 4u) | tcol) << 4u)) & 0x7FFFu;
    let pp = u32(i32(x) - dx);
    let fx = select(pp, 7u - pp, (attr & 0x40u) != 0u);
    let c = tilePixel(addr, 4, fy, fx);
    if (c != 0u) {
      return vec2<i32>(128 + i32((attr >> 1u) & 7u) * 16 + i32(c),
                       i32((attr >> 4u) & 3u));
    }
  }
  return vec2<i32>(-1, 0);
}

fn colorOf(p: i32) -> u32 {
  if ((p & 0x10000) != 0) { return u32(p) & 0x7FFFu; }
  return cgramWord(u32(p & 0xFF));
}

fn packColor(brightness: u32, c: u32) -> u32 {
  let r = (((c & 31u) * brightness * 1093u) >> 14u);
  let g = ((((c >> 5u) & 31u) * brightness * 1093u) >> 14u);
  let b = ((((c >> 10u) & 31u) * brightness * 1093u) >> 14u);
  return ((r << 3u) | (r >> 2u)) |
         (((g << 3u) | (g >> 2u)) << 8u) |
         (((b << 3u) | (b >> 2u)) << 16u) |
         0xFF000000u;
}
`;

  var SNES_WGSL_3 = /* wgsl */`
@compute @workgroup_size(64, 4)
fn main(@builtin(global_invocation_id) gid: vec3<u32>,
        @builtin(local_invocation_id) lid: vec3<u32>,
        @builtin(workgroup_id) wg: vec3<u32>) {
  let x = gid.x;
  let y = gid.y;
  let tid = lid.y * 64u + lid.x;
  spr_line = lid.y;
  { // paleta por linha: 4 fatias de 128 palavras, 256 threads x2
    let cg_line = wg.y * 4u + (tid >> 6u);
    let cg_idx = tid & 63u;
    sh_cgram[tid >> 6u][cg_idx] =
      select(0u, cgram[cg_line * 128u + cg_idx], cg_line < frame.height);
    sh_cgram[tid >> 6u][cg_idx + 64u] =
      select(0u, cgram[cg_line * 128u + cg_idx + 64u], cg_line < frame.height);
  }
  if (tid < 128u && (tid & 31u) < 22u) {
    let line = wg.y * 4u + (tid >> 5u);
    sh_state[tid >> 5u][tid & 31u] =
      select(0u, states[line * 32u + (tid & 31u)], line < frame.height);
  }
  workgroupBarrier();
  // OAM versionada: cada linha carrega a SUA versão (w21;
  // split Top Gear, 1 versão = mesmo conteúdo). 544 loads.
  for (var k = tid; k < 544u; k += 256u) {
    let ln = k / 136u;
    sh_oam[ln][k - ln * 136u] =
      oam[sh_state[ln][21] * 136u + (k - ln * 136u)];
  }
  workgroupBarrier();
  if (lid.x == 0u) { buildLineParams(y); }
  evalSpriteCandidate(y, lid.x);
  evalSpriteCandidate(y, lid.x + 64u);
  workgroupBarrier();
  if (lid.x == 0u) { compactSpriteLine(); }
  workgroupBarrier();

  let par0 = sh_par[spr_line][0];
  let par1 = sh_par[spr_line][1];
  let par2 = sh_par[spr_line][2];
  let mode = par0 & 7u;
  let zm = (par0 >> 8u) & 15u;
  let hires = (par0 & 0x10000u) != 0u;
  let force = (par0 & 0x20000u) != 0u;
  let brightness = (par0 >> 18u) & 15u;
  let bg_fast = (par0 >> 24u) & 15u;
  let tm = par1 & 0xFFu;
  let ts = (par1 >> 8u) & 0xFFu;
  let tmw = (par1 >> 16u) & 0xFFu;
  let tsw = (par1 >> 24u) & 0xFFu;
  let both = tm | ts;
  let width = select(256u, 512u, hires);
  let v_line = y + 1u;

  var main_z = 0; var main_col = cgramWord(0u); var main_lay = 5u;
  var sub_z = 0; var sub_col = sh_par[spr_line][3]; var sub_lay = 5u;

  for (var n = 0u; n < 4u; n++) {
    if (lid.x < 9u && (bg_fast & (1u << n)) != 0u) {
      decodeBgTile(n, y, wg.x * 8u + lid.x);
    }
    workgroupBarrier();
    let bit = 1u << n;
    if (!force && (both & bit) != 0u) {
      var skip = false;
      if (mode == 7u) {
        if (n != 0u && !(n == 1u && (par2 & 0x400000u) != 0u)) {
          skip = true;
        }
      } else if (bppOf(mode, n) == 0) { skip = true; }
      if (!skip) {
        let win = ((tmw | tsw) & bit) != 0u && windowMaskFast(n, x);
        let masked_main = (tmw & bit) != 0u && win;
        let masked_sub = (tsw & bit) != 0u && win;
        let on_main = (tm & bit) != 0u;
        let on_sub = (ts & bit) != 0u;
        if ((bg_fast & bit) != 0u) {
          let code = sh_bg[spr_line][x];
          if (code != 0u) {
            let z = zOf(zm, n, i32(code >> 18u));
            let want_main = on_main && z > main_z && !masked_main;
            let want_sub = on_sub && z > sub_z && !masked_sub;
            if (want_main || want_sub) {
              let col = colorOf(i32(code & 0x3FFFFu) - 1);
              if (want_main) { main_z = z; main_col = col; main_lay = n; }
              if (want_sub) { sub_z = z; sub_col = col; sub_lay = n; }
            }
          }
        } else if (hires) {
          let even = bgPixel(n, mode, v_line, width, x * 2u);
          if (even.x >= 0) {
            let z = zOf(zm, n, even.y);
            if (on_sub && z > sub_z && !masked_sub) {
              sub_z = z; sub_col = colorOf(even.x); sub_lay = n;
            }
          }
          let odd = bgPixel(n, mode, v_line, width, x * 2u + 1u);
          if (odd.x >= 0) {
            let z = zOf(zm, n, odd.y);
            if (on_main && z > main_z && !masked_main) {
              main_z = z; main_col = colorOf(odd.x); main_lay = n;
            }
          }
        } else {
          var pp = vec2<i32>(-1, 0);
          if (mode == 7u) { pp = mode7Pixel(v_line, n == 1u, x); }
          else { pp = bgPixel(n, mode, v_line, width, x); }
          if (pp.x >= 0) {
            let z = zOf(zm, n, pp.y);
            let want_main = on_main && z > main_z && !masked_main;
            let want_sub = on_sub && z > sub_z && !masked_sub;
            if (want_main || want_sub) {
              let col = colorOf(pp.x);
              if (want_main) { main_z = z; main_col = col; main_lay = n; }
              if (want_sub) { sub_z = z; sub_col = col; sub_lay = n; }
            }
          }
        }
      }
    }
    workgroupBarrier();
  }

  if (!force && (both & 0x10u) != 0u) {
    let pp = spritePixel(v_line, x);
    if (pp.x >= 0) {
      let lay = select(4u, 7u, pp.x < 192);
      let z = zOf(zm, 4u, pp.y);
      let win = ((tmw | tsw) & 0x10u) != 0u && windowMaskFast(4u, x);
      let want_main = (tm & 0x10u) != 0u && z > main_z &&
                      !((tmw & 0x10u) != 0u && win);
      let want_sub = (ts & 0x10u) != 0u && z > sub_z &&
                     !((tsw & 0x10u) != 0u && win);
      if (want_main || want_sub) {
        let col = cgramWord(u32(pp.x));
        if (want_main) { main_z = z; main_col = col; main_lay = lay; }
        if (want_sub) { sub_z = z; sub_col = col; sub_lay = lay; }
      }
    }
  }

  if (force) {
    fb[y * 256u + x] = 0xFF000000u;
    return;
  }
  let cgwsel = par2 & 0xFFu;
  let cgadsub = (par2 >> 8u) & 0xFFu;
  let in_win = (cgwsel & 0xF0u) != 0u && windowMaskFast(5u, x);
  let clip_mode = (cgwsel >> 6u) & 3u;
  let prevent_mode = (cgwsel >> 4u) & 3u;
  let use_sub = (cgwsel & 2u) != 0u;
  let subtract = (cgadsub & 0x80u) != 0u;
  let half_math = (cgadsub & 0x40u) != 0u;
  let avg_hires = hires && (ts & 0x1Fu) != 0u && !use_sub;

  var c = main_col;
  var clipped = false;
  if (clip_mode == 3u || (clip_mode == 2u && in_win) ||
      (clip_mode == 1u && !in_win)) {
    c = 0u; clipped = true;
  }
  var math_on = main_lay != 7u && (cgadsub & (1u << main_lay)) != 0u;
  if (math_on && (prevent_mode == 3u ||
                  (prevent_mode == 1u && !in_win) ||
                  (prevent_mode == 2u && in_win))) {
    math_on = false;
  }
  if (math_on) {
    var o = sh_par[spr_line][3];
    var h = half_math && !clipped;
    if (use_sub) {
      if (sub_lay == 5u) { h = false; }
      else { o = sub_col; }
    }
    var r = i32(c & 31u);
    var g = i32((c >> 5u) & 31u);
    var b = i32((c >> 10u) & 31u);
    let orr = i32(o & 31u);
    let og = i32((o >> 5u) & 31u);
    let ob = i32((o >> 10u) & 31u);
    if (subtract) {
      r -= orr; g -= og; b -= ob;
      if (h) { r >>= 1u; g >>= 1u; b >>= 1u; }
      r = max(r, 0); g = max(g, 0); b = max(b, 0);
    } else {
      r += orr; g += og; b += ob;
      if (h) { r >>= 1u; g >>= 1u; b >>= 1u; }
      r = min(r, 31); g = min(g, 31); b = min(b, 31);
    }
    c = u32(r | (g << 5u) | (b << 10u));
  }
  if (avg_hires) {
    let sc = sub_col;
    c = (((c & 31u) + (sc & 31u)) >> 1u) |
        (((((c >> 5u) & 31u) + ((sc >> 5u) & 31u)) >> 1u) << 5u) |
        (((((c >> 10u) & 31u) + ((sc >> 10u) & 31u)) >> 1u) << 10u);
  }
  fb[y * 256u + x] = packColor(brightness, c);
}
`;
  var SNES_SHADER = SNES_WGSL + SNES_WGSL_2 + SNES_WGSL_3;


  /* ==================================================================
   * Shader Galaga — port WGSL 1:1 de
   * src/systems/galaga/shaders/galaga.comp (compute SDL GPU do
   * Windows; o galaga.glsl do Android é gerado dele). Reconstrói
   * cada pixel da saída retrato 224x288 do snapshot do vblank
   * (VRAM + registradores de sprite) + gfx decodificado
   * (tiles/sprites/paleta/LUTs/estrelas): fundo, estrelas,
   * tilemap 36x28, 64 sprites na ordem (último por cima),
   * rotação paisagem->retrato (x,y)->(223-y,x). CPU
   * (machine.zig renderSoftware) é a referência de equivalência.
   * Bindings: 0 state, 1 gfx (read), 2 fb (read_write),
   *           3 uniform misc (star_ctl empacotado, star_scroll_x,
   *           flip_screen, star_count).
   * Workgroup 16x16 (igual ao .comp); dispatch 14x18.
   * ================================================================== */
  var GALAGA_WGSL = /* wgsl */`
struct FrameInfo {
  misc: vec4<u32>,
};
@group(0) @binding(0) var<storage, read> state: array<u32>;
@group(0) @binding(1) var<storage, read> gfx: array<u32>;
@group(0) @binding(2) var<storage, read_write> fb: array<u32>;
@group(0) @binding(3) var<uniform> frame: FrameInfo;

fn stateByte(i: u32) -> u32 {
  return (state[i >> 2u] >> ((i & 3u) * 8u)) & 0xFFu;
}
fn gfxByte(i: u32) -> u32 {
  return (gfx[i >> 2u] >> ((i & 3u) * 8u)) & 0xFFu;
}
fn paletteAt(i: u32) -> u32 {
  return gfx[(49152u >> 2u) + i];
}

@compute @workgroup_size(16, 16)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let out_x = i32(gid.x);
  let out_y = i32(gid.y);
  if (out_x >= 224 || out_y >= 288) { return; }
  // retrato -> nativo: ox = 223 - y, oy = x
  let x = out_y;
  let y = 223 - out_x;

  var color = 0xFF000000u;

  let star_ctl = frame.misc.x;
  let star_scroll = i32(frame.misc.y);
  let star_count = frame.misc.w;
  let set_a = (star_ctl >> 3u) & 1u;
  let set_b = ((star_ctl >> 4u) & 1u) | 2u;
  for (var i = 0u; i < star_count; i++) {
    let packed = gfx[(49152u >> 2u) + 96u + (512u >> 2u) + i];
    let sx = i32(packed & 0x1FFu);
    let sy = i32((packed >> 9u) & 0x1FFu);
    let col = (packed >> 18u) & 0x3Fu;
    let setv = (packed >> 24u) & 3u;
    if (setv != set_a && setv != set_b) { continue; }
    let px = ((sx + star_scroll) & 0xFF) + 16;
    let py = (112 + sy) & 0xFF;
    if (px == x && py == y) { color = paletteAt(32u + col); }
  }

  // tilemap 36x28
  let col = x / 8;
  let row = y / 8;
  let c = col - 2;
  let r = row + 2;
  let offs = select(c + (r << 5u), r + ((c & 0x1F) << 5u),
                    (c & 0x20) != 0);
  let idx = u32(offs & 0x3FF);
  let code = stateByte(idx);
  let attr = stateByte(idx + 0x400u);
  let tcolor = attr & 0x3Fu;
  let tile = (code & 0x7Fu) | select(0u, 0x80u, (attr & 0x80u) != 0u);
  let pen = gfxByte(tile * 64u + u32(y & 7) * 8u + u32(x & 7));
  let lut_off = 49152u + 96u * 4u;
  let pidx = gfxByte(lut_off + tcolor * 4u + pen);
  if (pidx != 0x1Fu) { color = paletteAt(pidx); }

  // sprites: 64 entradas, ordem crescente (último por cima)
  let flip_screen = frame.misc.z != 0u;
  for (var offs2 = 0u; offs2 < 0x80u; offs2 += 2u) {
    let sprite = stateByte(0x800u + offs2) & 0x7Fu;
    let scolor = stateByte(0x800u + offs2 + 1u) & 0x3Fu;
    let sx = i32(stateByte(0x880u + offs2 + 1u)) - 40
           + 0x100 * i32(stateByte(0x900u + offs2 + 1u) & 3u);
    var sy = 256 - i32(stateByte(0x880u + offs2)) + 1;
    let flags = stateByte(0x900u + offs2);
    var flipx = (flags & 1u) != 0u;
    var flipy = ((flags >> 1u) & 1u) != 0u;
    let sizex = i32((flags >> 2u) & 1u);
    let sizey = i32((flags >> 3u) & 1u);
    sy -= 16 * sizey;
    sy = (sy & 0xFF) - 32;
    if (flip_screen) { flipx = !flipx; flipy = !flipy; }
    let w = 16 * (sizex + 1);
    let h = 16 * (sizey + 1);
    if (x < sx || x >= sx + w || y < sy || y >= sy + h) { continue; }
    let lx = x - sx;
    let ly = y - sy;
    let cell_x = lx / 16;
    let cell_y = ly / 16;
    let gx = cell_x ^ (sizex * select(0, 1, flipx));
    let gy = cell_y ^ (sizey * select(0, 1, flipy));
    let scode = (sprite + u32(gy * 2 + gx)) & 0x7Fu;
    let src_x = select(lx & 15, 15 - (lx & 15), flipx);
    let src_y = select(ly & 15, 15 - (ly & 15), flipy);
    let spen = gfxByte(16384u + scode * 256u + u32(src_y) * 16u +
                       u32(src_x));
    let spidx = gfxByte(lut_off + 256u + scolor * 4u + spen);
    if (spidx != 0x0Fu) { color = paletteAt(spidx); }
  }

  fb[u32(out_y * 224 + out_x)] = color;
}
`;

  /* ==================================================================
   * Shader Neo Geo — port WGSL 1:1 de
   * src/frontend/android_shaders/neogeo.glsl (compute GLES 3.1,
   * gerado de src/systems/neogeo/shaders/neogeo.comp do
   * Windows). Reconstrói cada pixel 320x224 da VRAM do LSPC +
   * paleta LUT + C-ROM decodificada + fix ROM + tabela de
   * zoom: lista de sprites por scanline em workgroup memory
   * (chaining/sticky, limite 96/linha, shrink horizontal,
   * zoom vertical, animação automática), fix layer por cima.
   * CPU (lspc.zig) é a referência de equivalência.
   * Bindings: 0 vram, 1 pal, 2 cpix, 3 fix, 4 l0 (read),
   *           5 fb (read_write), 6 uniform {anim, c_len,
   *           fix_len, has_l0}. Workgroup 64x4; dispatch 5x56.
   * ================================================================== */
  var NEOGEO_WGSL = /* wgsl */`
struct FrameInfo {
  anim: u32,
  c_len: u32,
  fix_len: u32,
  has_l0: u32,
};
@group(0) @binding(0) var<storage, read> vram: array<u32>;
@group(0) @binding(1) var<storage, read> pal: array<u32>;
@group(0) @binding(2) var<storage, read> cpix: array<u32>;
@group(0) @binding(3) var<storage, read> fixrom: array<u32>;
@group(0) @binding(4) var<storage, read> l0rom: array<u32>;
@group(0) @binding(5) var<storage, read_write> fb: array<u32>;
@group(0) @binding(6) var<uniform> frame: FrameInfo;

var<workgroup> sh_scb: array<array<u32, 191>, 3>;
var<workgroup> sh_count: array<i32, 4>;
var<workgroup> sh_spr: array<array<array<u32, 3>, 96>, 4>;
var<workgroup> sh_fix: array<array<u32, 160>, 4>;
var<workgroup> sh_backdrop: u32;
var<private> ng_line: u32;

fn vramAt(i: u32) -> u32 {
  return (vram[i >> 1u] >> ((i & 1u) * 16u)) & 0xFFFFu;
}
fn byteAt(which: u32, i: u32) -> u32 {
  var w = 0u;
  if (which == 0u) { w = cpix[i >> 2u]; }
  else if (which == 1u) { w = fixrom[i >> 2u]; }
  else { w = l0rom[i >> 2u]; }
  return (w >> ((i & 3u) * 8u)) & 0xFFu;
}
fn scbAt(which: u32, i: u32) -> u32 {
  return (sh_scb[which][i >> 1u] >> ((i & 1u) * 16u)) & 0xFFFFu;
}
fn shrinkRow(hshrink: u32) -> u32 {
  switch (hshrink & 15u) {
    case 0u: { return 0x0100u; }
    case 1u: { return 0x0110u; }
    case 2u: { return 0x1110u; }
    case 3u: { return 0x1114u; }
    case 4u: { return 0x5114u; }
    case 5u: { return 0x5154u; }
    case 6u: { return 0x5554u; }
    case 7u: { return 0x5555u; }
    case 8u: { return 0x5755u; }
    case 9u: { return 0x575Du; }
    case 10u: { return 0xD75Du; }
    case 11u: { return 0xD7DDu; }
    case 12u: { return 0xF7DDu; }
    case 13u: { return 0xF7DFu; }
    case 14u: { return 0xFFDFu; }
    default: { return 0xFFFFu; }
  }
}

// Fase A (1 thread/linha): chaining + elegibilidade por linha,
// idênticos ao loop original (sprcount/break em >96, xpos fora
// da tela). Guarda i/xpos/hshrink/sprsize/srow/vshrink.
fn buildNeoLine(y: u32) {
  let line = y + 16u;
  var xpos = 0u; var ypos = 0u; var sprsize = 0u;
  var hshrink = 0x0Fu; var vshrink = 0xFFu;
  var sprcount = 0u;
  var count = 0;
  for (var i = 0u; i < 381u; i++) {
    let scb3 = scbAt(1u, i);
    if ((scb3 & 0x40u) != 0u) {
      xpos = (xpos + hshrink + 1u) & 0x1FFu;
    } else {
      xpos = (scbAt(2u, i) >> 7u) & 0x1FFu;
      ypos = (scb3 >> 7u) & 0x1FFu;
      sprsize = scb3 & 0x3Fu;
      vshrink = scbAt(0u, i) & 0xFFu;
    }
    hshrink = (scbAt(0u, i) >> 8u) & 0x0Fu;
    let srow = (line - (0x200u - ypos)) & 0x1FFu;
    if (sprsize == 0u || srow >= (sprsize << 4u)) { continue; }
    sprcount++;
    if (sprcount > 96u) { break; }
    if (xpos >= 320u && xpos < 0x1F1u) { continue; }
    sh_spr[ng_line][count][0] = i | (xpos << 9u) |
        (hshrink << 18u) | (sprsize << 22u);
    sh_spr[ng_line][count][1] = srow | (vshrink << 9u);
    count++;
  }
  sh_count[ng_line] = count;
}

// Fase B (threads da linha em paralelo): tile/attr/row_off de
// cada entrada, mesmas contas do loop original por pixel.
// e0: xpos|(shrink_row<<9)|(fpix_bit<<25)|(ftile_bit<<26)
// e1: row_off   e2: poffset
fn finishNeoEntry(idx: i32) {
  let a0 = sh_spr[ng_line][idx][0];
  let a1 = sh_spr[ng_line][idx][1];
  let i = a0 & 0x1FFu;
  let xpos = (a0 >> 9u) & 0x1FFu;
  let hshrink = (a0 >> 18u) & 15u;
  let sprsize = (a0 >> 22u) & 0x3Fu;
  let srow = a1 & 0x1FFu;
  let vshrink = (a1 >> 9u) & 0xFFu;
  var invert = srow > 0xFFu;
  var zrow = srow & 0xFFu;
  if (invert) { zrow ^= 0xFFu; }
  if (sprsize == 33u) {
    let span = (vshrink + 1u) << 1u;
    zrow %= span;
    if (zrow > vshrink) {
      zrow = span - 1u - zrow;
      invert = !invert;
    }
  }
  let zoom_entry = select(srow, byteAt(2u, (vshrink << 8u) + zrow),
                          frame.has_l0 != 0u);
  var sprite_y = zoom_entry & 0x0Fu;
  var tile = (zoom_entry >> 4u) & 0x1Fu;
  if (invert) {
    sprite_y ^= 0x0Fu;
    tile ^= 0x1Fu;
  }
  let tmap = (i << 6u) + (tile << 1u);
  if (tmap + 1u >= 0x7000u || frame.c_len == 0u) {
    // xpos=320: rel=(x-320)&0x1FF >= 192 p/ todo x<320,
    // pixel rejeita sem tocar nos outros campos. c_len=0:
    // sem C-ROM o CPU nem desenha sprite (lspc.zig).
    sh_spr[ng_line][idx][0] = 320u;
    sh_spr[ng_line][idx][1] = 0u;
    sh_spr[ng_line][idx][2] = 0u;
    return;
  }
  let attr = vramAt(tmap + 1u);
  var tnum = (vramAt(tmap) | ((attr & 0x00F0u) << 12u)) & 0xFFFFFu;
  let aabits = (attr >> 2u) & 3u;
  if (aabits == 1u) { tnum = (tnum & ~3u) | (frame.anim & 3u); }
  else if (aabits >= 2u) { tnum = (tnum & ~7u) | (frame.anim & 7u); }
  let poffset = (attr >> 4u) & 0x0FF0u;
  let vflip = (attr & 2u) != 0u;
  let toff = tnum << 7u;
  let c_pow2 = (frame.c_len & (frame.c_len - 1u)) == 0u;
  let toffset = select(toff % frame.c_len,
                       toff & (frame.c_len - 1u), c_pow2);
  let ty = select(sprite_y, 0x0Fu - sprite_y, vflip);
  let row_off = (toffset << 1u) + (ty << 3u);
  sh_spr[ng_line][idx][0] = xpos | (shrinkRow(hshrink) << 9u) |
      select(1u << 26u, 1u << 25u, (attr & 1u) != 0u);
  sh_spr[ng_line][idx][1] = row_off;
  sh_spr[ng_line][idx][2] = poffset;
}

// Fix layer por tile (thread tx 0..39): 8 pixels decodificados
// p/ sh_fix empacotado 2 por palavra (0=transparente, senão
// índice paleta+1). Mesmo mapeamento do loop original.
fn decodeFixTile(y: u32, tx: u32) {
  // Fileiras visíveis 2..29 das 32 (scanline ativa 16..239;
  // lspc.zig fix_first_row). Sem o +2 o HUD cai 16 px e sobra
  // tarja vazia no topo da partida do Metal Slug.
  let tyy = (y >> 3u) + 2u;
  let entry = vramAt(0x7000u + tyy + (tx << 5u));
  let base = (entry & 0x0FFFu) << 5u;
  let pal_base = (entry >> 8u) & 0xF0u;
  for (var k = 0u; k < 4u; k++) {
    var pair = 0u;
    if (base + 32u <= frame.fix_len) {
      var pair_off = 8u;
      if (k == 0u) { pair_off = 0x10u; }
      else if (k == 1u) { pair_off = 0x18u; }
      else if (k == 2u) { pair_off = 0u; }
      let packed = byteAt(1u, base + (y & 7u) + pair_off);
      let ci0 = packed & 0x0Fu;
      let ci1 = packed >> 4u;
      if (ci0 != 0u) { pair |= pal_base + ci0 + 1u; }
      if (ci1 != 0u) { pair |= (pal_base + ci1 + 1u) << 16u; }
    }
    sh_fix[ng_line][tx * 4u + k] = pair;
  }
}

@compute @workgroup_size(64, 4)
fn main(@builtin(global_invocation_id) gid: vec3<u32>,
        @builtin(local_invocation_id) lid: vec3<u32>) {
  let x = gid.x;
  let y = gid.y;
  let tid = lid.y * 64u + lid.x;
  ng_line = lid.y;
  // SCB (0x8000/0x8200/0x8400, 381 palavras cada) p/ workgroup:
  // 573 palavras u32 carregadas cooperativamente.
  for (var k = tid; k < 573u; k += 256u) {
    let which = k / 191u;
    let idx = k - which * 191u;
    sh_scb[which][idx] = vram[(0x8000u >> 1u) +
        which * (0x200u >> 1u) + idx];
  }
  if (tid == 0u) { sh_backdrop = pal[0xFFFu]; }
  workgroupBarrier();
  if (lid.x == 0u) { buildNeoLine(y); }
  workgroupBarrier();
  let count = sh_count[ng_line];
  for (var idx = i32(lid.x); idx < count; idx += 64) {
    finishNeoEntry(idx);
  }
  if (lid.x < 40u) { decodeFixTile(y, lid.x); }
  workgroupBarrier();
  if (x >= 320u || y >= 224u) { return; }
  var color = sh_backdrop;
  for (var idx = 0; idx < count; idx++) {
    let e0 = sh_spr[ng_line][idx][0];
    let rel = (x - (e0 & 0x1FFu)) & 0x1FFu;
    if (rel >= 16u) { continue; }
    let shrink_row = (e0 >> 9u) & 0xFFFFu;
    var drawpos = 0u;
    for (var pp = 0u; pp < 16u; pp++) {
      if (((shrink_row >> pp) & 1u) == 0u) { continue; }
      if (drawpos == rel) {
        let fpix = select(0u, 7u, (e0 & (1u << 25u)) != 0u);
        let ftile = select(0u, 8u, (e0 & (1u << 26u)) != 0u);
        let half_off = select((8u ^ ftile) << 4u, ftile << 4u,
                              pp < 8u);
        let ci = byteAt(0u, sh_spr[ng_line][idx][1] +
            half_off + ((pp & 7u) ^ fpix));
        if (ci != 0u) {
          color = pal[sh_spr[ng_line][idx][2] + ci];
        }
        break;
      }
      drawpos++;
    }
  }
  let fix_pair = sh_fix[ng_line][x >> 1u];
  let fix_code = select(fix_pair >> 16u, fix_pair & 0xFFFFu,
                        (x & 1u) == 0u);
  if (fix_code != 0u) { color = pal[fix_code - 1u]; }
  fb[y * 320u + x] = color;
}
`;

  /* ==================================================================
   * Shader Capcom CPS1 — port WGSL 1:1 de
   * src/frontend/android_shaders/capcom.glsl (compute GLES 3.1,
   * gerado de src/systems/capcom/shaders/capcom.comp do
   * Windows + otimização Android: camadas decodificadas por
   * tile/linha e lista de sprites do segmento em workgroup
   * memory, overflow >128 cai no spritesPixel original).
   * Reconstrói cada pixel 384x224 (224x384 rotate270) do
   * snapshot do vblank (gfxram + paleta LUT + objetos) +
   * comandos (scroll1/2/3 com row scroll, ordem de camadas
   * CPS-B, passe de prioridade alta pela priority_mask,
   * flip/rotate, mapeador de bancos) + ROM gráfica estática
   * por geração. CPU (machine.zig renderSoftware) é a
   * referência de equivalência.
   * Bindings: 0 gfxram, 1 pal, 2 obj, 3 gfx (read), 4 fb
   * (read_write), 5 uniform comandos (64 u32 do pacote
   * Android buildCapcom; palavra 60 = geração estática, só
   * p/ a casca — o shader não lê). Workgroup 64x4 no espaço
   * nativo 384x224; dispatch 6x56.
   * ================================================================== */
  var CAPCOM_WGSL = /* wgsl */`
struct FrameInfo {
  scroll_base: vec4<i32>,   // xyz = bases scroll1..3, w = other_base
  scroll_x: vec4<i32>,      // xyz, w = video_control
  scroll_y: vec4<i32>,      // xyz, w = row_offs
  layer_on: vec4<u32>,      // xyz 0/1, w = ordem (2 bits/camada)
  priority_mask: vec4<u32>, // 4 máscaras
  misc: vec4<u32>,          // x=flip, y=rotate270, z=gfx_len, w=range_count
  bank_sizes: vec4<u32>,
  ranges: array<vec4<u32>, 8>, // x=type_mask, y=start, z=end, w=bank
  tail: vec4<u32>,          // x=geração estática (casca), y=gfx_len, z=w, w=h
};
@group(0) @binding(0) var<storage, read> gfxram: array<u32>;
@group(0) @binding(1) var<storage, read> pal: array<u32>;
@group(0) @binding(2) var<storage, read> obj: array<u32>;
@group(0) @binding(3) var<storage, read> gfx: array<u32>;
@group(0) @binding(4) var<storage, read_write> fb: array<u32>;
@group(0) @binding(5) var<uniform> frame: FrameInfo;

var<workgroup> sh_desc: array<array<u32, 3>, 256>;
var<workgroup> sh_spr_count: array<i32, 4>;
var<workgroup> sh_spr_overflow: array<u32, 4>;
var<workgroup> sh_spr: array<array<array<u32, 2>, 128>, 4>;
var<workgroup> sh_layer: array<array<array<u32, 64>, 3>, 4>;
var<workgroup> sh_order: u32;
var<workgroup> sh_fliprot: u32;
var<private> cap_line: u32;
var<private> lid_x: u32;
var<private> pen_g: u32;
var<private> prio_g: u32;

fn gfxramAt(i: u32) -> u32 {
  return (gfxram[i >> 1u] >> ((i & 1u) * 16u)) & 0xFFFFu;
}
fn objAt(i: u32) -> u32 {
  return (obj[i >> 1u] >> ((i & 1u) * 16u)) & 0xFFFFu;
}
fn gfxByte(i: i32) -> u32 {
  let ui = u32(i);
  return (gfx[ui >> 2u] >> ((ui & 3u) * 8u)) & 0xFFu;
}

// Pixel planar (igual ao Pixel do C#): fora da ROM = 15.
fn planarPixel(idx_in: i32, x: i32) -> i32 {
  let idx = idx_in & ~3;
  if (idx < 0 || idx + 3 >= i32(frame.misc.z)) { return 15; }
  let word = gfx[u32(idx) >> 2u];
  let s = u32(7 - (x & 7));
  return i32((((word >> (24u + s)) & 1u) << 3u) |
             (((word >> (16u + s)) & 1u) << 2u) |
             (((word >> (8u + s)) & 1u) << 1u) |
             ((word >> s) & 1u));
}
fn pixel16(code: i32, x: i32, y: i32) -> i32 {
  return planarPixel(code * 128 + y * 8 + select(0, 4, x >= 8), x);
}

// Mapeador de bancos gráficos (igual ao Mapper do C#).
fn bankSize(j: u32) -> i32 {
  switch (j) {
    case 0u: { return i32(frame.bank_sizes.x); }
    case 1u: { return i32(frame.bank_sizes.y); }
    case 2u: { return i32(frame.bank_sizes.z); }
    default: { return i32(frame.bank_sizes.w); }
  }
}
fn mapper(type_mask: u32, code_in: i32) -> i32 {
  var shift = 3;
  if (type_mask == 1u) { shift = 1; }
  else if (type_mask == 2u) { shift = 0; }
  else if (type_mask == 4u) { shift = 1; }
  let code = code_in << u32(shift);
  for (var i = 0u; i < frame.misc.w; i++) {
    let r = frame.ranges[i];
    if ((r.x & type_mask) == 0u || code < i32(r.y) ||
        code > i32(r.z)) { continue; }
    var b = 0;
    for (var j = 0u; j < r.w; j++) { b += bankSize(j); }
    let bank_size = bankSize(r.w);
    return (b + (code & (bank_size - 1))) >> u32(shift);
  }
  return -1;
}

fn scrollBase(li: i32) -> i32 {
  if (li == 0) { return frame.scroll_base.x; }
  if (li == 1) { return frame.scroll_base.y; }
  return frame.scroll_base.z;
}
fn scrollX(li: i32) -> i32 {
  if (li == 0) { return frame.scroll_x.x; }
  if (li == 1) { return frame.scroll_x.y; }
  return frame.scroll_x.z;
}
fn scrollY(li: i32) -> i32 {
  if (li == 0) { return frame.scroll_y.x; }
  if (li == 1) { return frame.scroll_y.y; }
  return frame.scroll_y.z;
}
fn layerOn(li: i32) -> u32 {
  if (li == 0) { return frame.layer_on.x; }
  if (li == 1) { return frame.layer_on.y; }
  return frame.layer_on.z;
}
fn prioMask(i: u32) -> u32 {
  switch (i) {
    case 0u: { return frame.priority_mask.x; }
    case 1u: { return frame.priority_mask.y; }
    case 2u: { return frame.priority_mask.z; }
    default: { return frame.priority_mask.w; }
  }
}

// Um pixel da camada de tiles (layer 1..3). high=true: só marca
// prio pela máscara de prioridade, como o DrawTiles(high) do C#.
// pen/prio nos privados pen_g/prio_g (sem inout no WGSL).
fn tilePixel(layer: i32, high: bool, bx: i32, by: i32) {
  if (layer < 1 || layer > 3) { return; }
  let li = layer - 1;
  if (layerOn(li) == 0u) { return; }
  let ts = 8 << u32(li);
  let map_size = 64 * ts;
  var type_mask = 8u;
  if (li == 0) { type_mask = 2u; } else if (li == 1) { type_mask = 4u; }
  var color_base = 0x60;
  if (li == 0) { color_base = 0x20; }
  else if (li == 1) { color_base = 0x40; }
  let row_scroll = li == 1 && (frame.scroll_x.w & 1) != 0;
  let my = (by + scrollY(li)) & (map_size - 1);
  let row = my / ts;
  let ty = my % ts;
  var sx = scrollX(li);
  if (row_scroll) {
    sx += i32(gfxramAt(u32((frame.scroll_base.w +
        ((by + frame.scroll_y.w) & 0x3FF)) & 0x1FFFF)));
  }
  let mx = (bx + sx) & (map_size - 1);
  let col = mx / ts;
  let tx = mx % ts;
  var idx = 0;
  if (li == 0) { idx = (row & 0x1F) + ((col & 0x3F) << 5u) + ((row & 0x20) << 6u); }
  else if (li == 1) { idx = (row & 0x0F) + ((col & 0x3F) << 4u) + ((row & 0x30) << 6u); }
  else { idx = (row & 0x07) + ((col & 0x3F) << 3u) + ((row & 0x38) << 6u); }
  let sbase = scrollBase(li);
  let raw = gfxramAt(u32((sbase + 2 * idx) & 0x1FFFF));
  let attr = gfxramAt(u32((sbase + 2 * idx + 1) & 0x1FFFF));
  var code = mapper(type_mask, i32(raw));
  if (li == 0 && code >= 0) { code = (code << 1u) | ((idx >> 5u) & 1); }
  if (code < 0) { return; }
  let px = select(tx, ts - 1 - tx, (attr & 0x20u) != 0u);
  let py = select(ty, ts - 1 - ty, (attr & 0x40u) != 0u);
  var pix = 0;
  if (li == 0) {
    pix = planarPixel((code >> 1u) * 64 + py * 8 + (code & 1) * 4, px);
  } else if (li == 1) { pix = pixel16(code, px, py); }
  else { pix = planarPixel(code * 512 + py * 16 + (px >> 3u) * 4, px); }
  if (high) {
    let mask = prioMask((attr >> 7u) & 3u);
    if (((mask >> u32(pix)) & 1u) != 0u) { prio_g |= 1u; }
  } else if (pix != 15) {
    pen_g = u32((i32(attr & 0x1Fu) + color_base) * 16 + pix);
  }
}

fn spriteTilePixel(code: i32, col: u32, fx: bool, fy: bool,
                   sx: i32, sy: i32, bx: i32, by: i32) {
  let px = bx - sx;
  let py = by - sy;
  if (px < 0 || px > 15 || py < 0 || py > 15) { return; }
  let pix = pixel16(code, select(px, 15 - px, fx),
                    select(py, 15 - py, fy));
  if (pix == 15) { return; }
  if (prio_g != 1u) { pen_g = col * 16u + u32(pix); }
  prio_g = 31u;
}

fn spritesPixel(bx: i32, by: i32) {
  var last = 0x400 - 4;
  for (var off = 0; off < 0x400; off += 4) {
    if ((objAt(u32(off + 3)) & 0xFF00u) == 0xFF00u) {
      last = off - 4; break;
    }
  }
  for (var i = last; i >= 0; i -= 4) {
    let x = i32(objAt(u32(i)));
    let y = i32(objAt(u32(i + 1)));
    let raw_code = objAt(u32(i + 2));
    let attr = objAt(u32(i + 3));
    let col = attr & 0x1Fu;
    let fx = (attr & 0x20u) != 0u;
    let fy = (attr & 0x40u) != 0u;
    let code = mapper(1u, i32(raw_code));
    if (code < 0) { continue; }
    if ((attr & 0xFF00u) != 0u) {
      let nx = i32(((attr & 0x0F00u) >> 8u) + 1u);
      let ny = i32(((attr & 0xF000u) >> 12u) + 1u);
      for (var nys = 0; nys < ny; nys++) {
        let sy = (y + nys * 16) & 0x1FF;
        let yi = select(nys, ny - 1 - nys, fy);
        for (var nxs = 0; nxs < nx; nxs++) {
          let sx = (x + nxs * 16) & 0x1FF;
          let xi = select(nxs, nx - 1 - nxs, fx);
          spriteTilePixel((code & ~0xF) + ((code + xi) & 0xF) +
                          0x10 * yi, col, fx, fy, sx, sy, bx, by);
        }
      }
    } else {
      spriteTilePixel(code, col, fx, fy, x & 0x1FF, y & 0x1FF,
                      bx, by);
    }
  }
}

// ---- Android: camadas decodificadas por tile/linha
// + lista de sprites da linha/segmento em workgroup ----
// sh_layer: 0=inválido, senão 1|(pix<<1)|(pen<<5)|(maskbit<<16)
fn planarWord(idx_in: i32) -> u32 {
  let idx = idx_in & ~3;
  if (idx < 0 || idx + 3 >= i32(frame.misc.z)) { return 0xFFFFFFFFu; }
  return gfx[u32(idx) >> 2u];
}
fn pixFromWord(word: u32, px: i32) -> i32 {
  let bit = u32(7 - (px & 7));
  return i32((((word >> (24u + bit)) & 1u) << 3u) |
             (((word >> (16u + bit)) & 1u) << 2u) |
             (((word >> (8u + bit)) & 1u) << 1u) |
             ((word >> bit) & 1u));
}

fn decodeCapLayer(li: i32, by: i32, seg_bx: i32) {
  let ts = 8 << u32(li);
  let tiles = 64 / ts + 1;
  if (i32(lid_x) >= tiles) { return; }
  if (layerOn(li) == 0u) { return; }
  let map_size = 64 * ts;
  var type_mask = 8u;
  if (li == 0) { type_mask = 2u; } else if (li == 1) { type_mask = 4u; }
  var color_base = 0x60;
  if (li == 0) { color_base = 0x20; }
  else if (li == 1) { color_base = 0x40; }
  let row_scroll = li == 1 && (frame.scroll_x.w & 1) != 0;
  let my = (by + scrollY(li)) & (map_size - 1);
  let row = my / ts;
  let ty = my % ts;
  var sx = scrollX(li);
  if (row_scroll) {
    sx += i32(gfxramAt(u32((frame.scroll_base.w +
        ((by + frame.scroll_y.w) & 0x3FF)) & 0x1FFFF)));
  }
  let mx0 = (seg_bx + sx) & (map_size - 1);
  let col0 = mx0 / ts;
  let bx_start = seg_bx - (mx0 & (ts - 1));
  let col = (col0 + i32(lid_x)) & 63;
  let tile_bx = bx_start + i32(lid_x) * ts;
  var idx = 0;
  if (li == 0) { idx = (row & 0x1F) + ((col & 0x3F) << 5u) + ((row & 0x20) << 6u); }
  else if (li == 1) { idx = (row & 0x0F) + ((col & 0x3F) << 4u) + ((row & 0x30) << 6u); }
  else { idx = (row & 0x07) + ((col & 0x3F) << 3u) + ((row & 0x38) << 6u); }
  let sbase = scrollBase(li);
  let raw = gfxramAt(u32((sbase + 2 * idx) & 0x1FFFF));
  let attr = gfxramAt(u32((sbase + 2 * idx + 1) & 0x1FFFF));
  var code = mapper(type_mask, i32(raw));
  if (li == 0 && code >= 0) { code = (code << 1u) | ((idx >> 5u) & 1); }
  if (code < 0) { return; }
  let py = select(ty, ts - 1 - ty, (attr & 0x40u) != 0u);
  let mask = prioMask((attr >> 7u) & 3u);
  var cached_idx = -999999;
  var cached_word = 0u;
  for (var tx = 0; tx < ts; tx++) {
    let bx = tile_bx + tx;
    if (bx < seg_bx || bx >= seg_bx + 64) { continue; }
    let px = select(tx, ts - 1 - tx, (attr & 0x20u) != 0u);
    var pidx = 0;
    if (li == 0) { pidx = (code >> 1u) * 64 + py * 8 + (code & 1) * 4; }
    else if (li == 1) {
      pidx = code * 128 + py * 8 + select(0, 4, px >= 8);
    } else { pidx = code * 512 + py * 16 + (px >> 3u) * 4; }
    if (pidx != cached_idx) {
      cached_idx = pidx;
      cached_word = planarWord(pidx);
    }
    let pix = pixFromWord(cached_word, px);
    let pen = u32((i32(attr & 0x1Fu) + color_base) * 16 + pix);
    let maskbit = (mask >> u32(pix)) & 1u;
    sh_layer[cap_line][u32(li)][u32(bx - seg_bx)] =
        1u | (u32(pix) << 1u) | (pen << 5u) | (maskbit << 16u);
  }
}

fn appendCapSprite(count: i32, sx: i32, sy: i32, col: u32,
                   fx: bool, fy: bool, code: i32) {
  sh_spr[cap_line][u32(count)][0] = u32(sx) | (u32(sy) << 9u) |
      (col << 18u) | select(0u, 1u << 23u, fx) |
      select(0u, 1u << 24u, fy);
  sh_spr[cap_line][u32(count)][1] = u32(code);
}

// Lista de tiles de sprite da linha+segmento, na ordem do loop
// original (objetos do último p/ o primeiro, nys/nxs crescentes).
fn buildCapSprites(by: i32, seg_bx: i32) {
  var last_idx = 255;
  for (var i = 0; i < 256; i++) {
    if ((sh_desc[u32(i)][1] & 0xFF00u) == 0xFF00u) {
      last_idx = i - 1;
      break;
    }
  }
  var count = 0;
  sh_spr_overflow[cap_line] = 0u;
  for (var i = last_idx; i >= 0; i--) {
    let code = i32(sh_desc[u32(i)][2]);
    if (code < 0) { continue; }
    let attr = sh_desc[u32(i)][1];
    let x = i32(sh_desc[u32(i)][0] & 0xFFFFu);
    let y = i32(sh_desc[u32(i)][0] >> 16u);
    let col = attr & 0x1Fu;
    let fx = (attr & 0x20u) != 0u;
    let fy = (attr & 0x40u) != 0u;
    if ((attr & 0xFF00u) != 0u) {
      let nx = i32(((attr & 0x0F00u) >> 8u) + 1u);
      let ny = i32(((attr & 0xF000u) >> 12u) + 1u);
      for (var nys = 0; nys < ny; nys++) {
        let sy = (y + nys * 16) & 0x1FF;
        let py = by - sy;
        if (py < 0 || py > 15) { continue; }
        let yi = select(nys, ny - 1 - nys, fy);
        for (var nxs = 0; nxs < nx; nxs++) {
          let sx = (x + nxs * 16) & 0x1FF;
          if (sx < seg_bx - 15 || sx > seg_bx + 63) { continue; }
          if (count >= 128) {
            sh_spr_overflow[cap_line] = 1u;
            sh_spr_count[cap_line] = count;
            return;
          }
          let xi = select(nxs, nx - 1 - nxs, fx);
          appendCapSprite(count, sx, sy, col, fx, fy,
              (code & ~0xF) + ((code + xi) & 0xF) + 0x10 * yi);
          count++;
        }
      }
    } else {
      let sy = y & 0x1FF;
      let py = by - sy;
      let sx = x & 0x1FF;
      if (py < 0 || py > 15) { continue; }
      if (sx < seg_bx - 15 || sx > seg_bx + 63) { continue; }
      if (count >= 128) {
        sh_spr_overflow[cap_line] = 1u;
        sh_spr_count[cap_line] = count;
        return;
      }
      appendCapSprite(count, sx, sy, col, fx, fy, code);
      count++;
    }
  }
  sh_spr_count[cap_line] = count;
}

@compute @workgroup_size(64, 4)
fn main(@builtin(global_invocation_id) gid: vec3<u32>,
        @builtin(local_invocation_id) lid: vec3<u32>,
        @builtin(workgroup_id) wg: vec3<u32>) {
  let fx0 = gid.x; // 0..383 visível
  let fy0 = gid.y; // 0..223 visível
  let tid = lid.y * 64u + lid.x;
  cap_line = lid.y;
  lid_x = lid.x;
  let flip = frame.misc.x != 0u;
  let rot = frame.misc.y != 0u;
  let seg_fx = i32(wg.x) * 64;
  let seg_bx = select(seg_fx + 64, 384 - seg_fx, flip);
  let bx = select(i32(fx0) + 64, 447 - i32(fx0), flip);
  let by = select(i32(fy0) + 16, 239 - i32(fy0), flip);
  // Descritores de objeto cooperativos (mapper 1x/objeto) +
  // zera cache de camadas do segmento.
  {
    let off = tid * 4u;
    let ox = objAt(off);
    let oy = objAt(off + 1u);
    let raw_code = objAt(off + 2u);
    let attr = objAt(off + 3u);
    sh_desc[tid][0] = ox | (oy << 16u);
    sh_desc[tid][1] = attr;
    sh_desc[tid][2] = u32(mapper(1u, i32(raw_code)));
  }
  sh_layer[cap_line][0][lid.x] = 0u;
  sh_layer[cap_line][1][lid.x] = 0u;
  sh_layer[cap_line][2][lid.x] = 0u;
  if (tid == 0u) {
    sh_order = frame.layer_on.w;
    sh_fliprot = select(0u, 1u, flip) | select(0u, 2u, rot);
  }
  workgroupBarrier();
  decodeCapLayer(0, by, seg_bx);
  decodeCapLayer(1, by, seg_bx);
  decodeCapLayer(2, by, seg_bx);
  if (lid.x == 63u) { buildCapSprites(by, seg_bx); }
  workgroupBarrier();

  pen_g = 0xBFFu;
  prio_g = 0u;
  let seg_idx = u32(bx - seg_bx);
  for (var step = 0; step < 4; step++) {
    let layer = i32((sh_order >> u32(step * 2)) & 3u);
    if (layer == 0) {
      if (step > 0) {
        let prev = i32((sh_order >> u32((step - 1) * 2)) & 3u);
        if (prev >= 1 && prev <= 3) {
          let w = sh_layer[cap_line][u32(prev - 1)][seg_idx];
          if (w != 0u && (w & 0x10000u) != 0u) { prio_g |= 1u; }
        }
      }
      if (sh_spr_overflow[cap_line] != 0u) {
        spritesPixel(bx, by);
      } else {
        let count = sh_spr_count[cap_line];
        for (var i = 0; i < count; i++) {
          let e0 = sh_spr[cap_line][u32(i)][0];
          let sx = i32(e0 & 0x1FFu);
          let px = bx - sx;
          if (px < 0 || px > 15) { continue; }
          let sy = i32((e0 >> 9u) & 0x1FFu);
          let py = by - sy;
          let sfx = (e0 & (1u << 23u)) != 0u;
          let sfy = (e0 & (1u << 24u)) != 0u;
          let pix = pixel16(i32(sh_spr[cap_line][u32(i)][1]),
              select(px, 15 - px, sfx), select(py, 15 - py, sfy));
          if (pix == 15) { continue; }
          if (prio_g != 1u) {
            pen_g = ((e0 >> 18u) & 0x1Fu) * 16u + u32(pix);
          }
          prio_g = 31u;
        }
      }
    } else if (layer >= 1 && layer <= 3) {
      let w = sh_layer[cap_line][u32(layer - 1)][seg_idx];
      if (w != 0u && ((w >> 1u) & 0xFu) != 15u) {
        pen_g = (w >> 5u) & 0x7FFu;
      }
    }
  }
  let ow = select(384u, 224u, rot);
  let ox = select(fx0, fy0, rot);
  let oy = select(fy0, 383u - fx0, rot);
  fb[oy * ow + ox] = pal[pen_g];
}
`;


  /* ==================================================================
   * Shaders Konami — port WGSL 1:1 dos compute do Windows
   * (src/systems/konami/shaders/konami.comp = TMNT1/K051960,
   * konami245.comp = TMNT2/Sunset K053245, konami247.comp =
   * X-Men K053247; um pipeline por família, como no Windows —
   * shader único ficava grande demais p/ o lavapipe). O Android
   * só tem o TMNT1 (android_shaders/konami.glsl, gerado do
   * konami.comp com listas por linha); aqui o layout de estado
   * é o do raster_pack.zig compartilhado (estado 0xBD00 +
   * scrolls 972 i32 + comandos/uniform 64 u32 por quadro;
   * ROMs de tiles/sprites estáticas por geração, residentes).
   * Reconstrói cada pixel do snapshot do vblank: camadas
   * K052109 (scroll/row/column/mixed, bancos, flip global) +
   * sprites (TMNT1: 128 por prioridade com zoom/sombra;
   * placas novas: descritores resolvidos na CPU em
   * raster_pack, ordem de desenho, prioridade/sombra/dimming
   * por placa). CPU (machine.zig renderSoftware) é a
   * referência de equivalência. Bindings: 0 estado, 1 scrolls,
   * 2 tiles (estático), 3 sprites (estático), 4 fb
   * (read_write), 5 uniform comandos (palavra 60 = geração
   * estática, só p/ a casca — o shader não lê o tail).
   * Workgroup 16x16, dispatch 20x14 (320x224; placas novas
   * guardam pos.x < out_width 304/288 e escrevem fb empacotado
   * na largura de saída).
   * ================================================================== */
  var KONAMI_COMMON_WGSL = /* wgsl */`
struct FrameInfo {
  banks: vec4<u32>,       // char_banks[0..3]
  misc: vec4<u32>,        // x=address_map y=tile_flip z=priority w=shadow_config
  misc2: vec4<u32>,       // x=sprite_control
  mode: vec4<u32>,        // x=board(0 tmnt1,1 tmnt2,2 sunset,3 xmen)
                          // y=out_width z=visible_x w=background_pen
  layers: vec4<u32>,      // xyz=layer_order w=sprite_color_base
  layer_prio: vec4<i32>,  // xyz=layer_priorities w=priority_shadows
  color_bases: vec4<u32>, // xyz=layer color bases w=tile_count
  dim: vec4<i32>,         // x=dim_groups y=shadow_factor
                          // z=desc_count w=registers6_247
  ctrl245: vec4<i32>,     // x=registers[5] y=offset_x z=offset_y w=sprites/128
  ctrl247: vec4<i32>,     // x=control[5] y=global_x z=global_y
  tail: array<vec4<u32>, 6>, // geração/lens/board (casca)
};
@group(0) @binding(0) var<storage, read> state: array<u32>;
@group(0) @binding(1) var<storage, read> scroll: array<i32>;
@group(0) @binding(2) var<storage, read> tiles: array<u32>;
@group(0) @binding(3) var<storage, read> sprites: array<u32>;
@group(0) @binding(4) var<storage, read_write> fb: array<u32>;
@group(0) @binding(5) var<uniform> frame: FrameInfo;

// state: tile_ram[0x6000] | sprite_buffer[0x400] | palette[0x800]
//        | sorted[128] i32 (0x6C00) | palette_full[0x1000] (0x6E00)
//        | spr245_buffer[0x800] (0x7E00) | sorted245[128] i32 (0x8600)
//        | spr247_ram[0x1000] (0x8800) | sorted247[256] i32 (0x9800)
//        | dim_table[256] (0x9C00) | descritores[256]x16 i32 (0x9D00)
fn stateByte(i: u32) -> u32 {
  return (state[i >> 2u] >> ((i & 3u) * 8u)) & 0xFFu;
}
fn tileRam(i: u32) -> u32 { return stateByte(i); }
fn spriteBuf(i: u32) -> u32 { return stateByte(0x6000u + i); }
fn paletteRam(i: u32) -> u32 { return stateByte(0x6400u + i); }
fn sortedAt(i: u32) -> i32 { return i32(state[(0x6C00u >> 2u) + i]); }
fn paletteFull(i: u32) -> u32 { return stateByte(0x6E00u + i); }
fn dimTable(i: u32) -> u32 { return stateByte(0x9C00u + i); }
fn descAt(sprite: i32, field: i32) -> i32 {
  return i32(state[(0x9D00u >> 2u) + u32(sprite * 16 + field)]);
}
fn tilesByte(i: i32) -> u32 {
  let ui = u32(i);
  return (tiles[ui >> 2u] >> ((ui & 3u) * 8u)) & 0xFFu;
}
fn spritesByte(i: i32) -> u32 {
  let ui = u32(i);
  return (sprites[ui >> 2u] >> ((ui & 3u) * 8u)) & 0xFFu;
}
fn bankAt(i: i32) -> i32 {
  switch (i) {
    case 0: { return i32(frame.banks.x); }
    case 1: { return i32(frame.banks.y); }
    case 2: { return i32(frame.banks.z); }
    default: { return i32(frame.banks.w); }
  }
}
fn layerOrderAt(i: i32) -> i32 {
  switch (i) {
    case 0: { return i32(frame.layers.x); }
    case 1: { return i32(frame.layers.y); }
    default: { return i32(frame.layers.z); }
  }
}
fn colorBaseAt(layer: i32) -> i32 {
  switch (layer) {
    case 0: { return i32(frame.color_bases.x); }
    case 1: { return i32(frame.color_bases.y); }
    default: { return i32(frame.color_bases.z); }
  }
}
fn expand5(v: u32) -> u32 { return (v << 3u) | (v >> 2u); }

// ---- K052109 (TMNT1) ----
fn layerPen(layer: i32, x: i32, y: i32) -> i32 {
  let scroll_x = scroll[layer];
  let scroll_y = scroll[3 + layer];
  let mode = scroll[6 + layer];
  let base_y = y + scroll_y;
  var row_scroll = scroll_x;
  if (layer != 0 && mode == 1) {
    row_scroll = scroll[12 + layer * 256 + (base_y & 0xFF)];
  } else if (layer != 0 && mode == 3) {
    let mixed = scroll[9 + layer];
    let row_height = 256 / mixed;
    let row_index = (y / row_height) % mixed;
    row_scroll = scroll[12 + layer * 256 + row_index];
  }
  let x_bias = select(90, 96, layer == 0);
  var sx = x + x_bias + row_scroll;
  var sy = base_y;
  if (layer != 0 && mode == 2) {
    let column = (sx >> 3u) & 0x3F;
    sy = y + scroll[12 + 768 + layer * 64 + column];
  } else if (layer != 0 && mode == 3) {
    let scroll_xi = -(row_scroll & ~7);
    let column = ((sx + scroll_xi) >> 3u) & 0x3F;
    sy = y + scroll[12 + 768 + layer * 64 + column];
  }
  let global_flip = (frame.misc.y & 1u) != 0u;
  if (global_flip) {
    sy = (32 * 8 - 1) - sy;
    sx = (64 * 8 - 1) - sx;
  }
  sy = sy & 0xFF;
  sx = sx & 0x1FF;
  let tile = (sy >> 3u) * 64 + (sx >> 3u);
  let attr = i32(tileRam(u32(layer * 0x800 + tile)));
  let bank = bankAt((attr & 0x0C) >> 2u);
  var color_attr = attr;
  if ((frame.misc.x & 0x40u) == 0u) {
    color_attr = (color_attr & 0xF3) | ((bank & 3) << 2u);
  }
  var code = i32(tileRam(u32(0x2000 + layer * 0x800 + tile))) |
             (i32(tileRam(u32(0x4000 + layer * 0x800 + tile))) << 8u);
  code = code | ((color_attr & 0x03) << 8u) | ((color_attr & 0x10) << 6u) |
         ((color_attr & 0x0C) << 9u) | ((bank >> 2u) << 13u);
  let color_base = select(select(40, 32, layer == 1), 0, layer == 0);
  let color = color_base + ((color_attr & 0xE0) >> 5u);
  var flip_y = (frame.misc.y & 4u) != 0u && (color_attr & 2) != 0;
  var px = sx & 7;
  var py = sy & 7;
  if (global_flip) {
    px = 7 - px;
    flip_y = !flip_y;
  }
  if (flip_y) { py = 7 - py; }
  let tile_count = 0x100000 / 32;
  code = code % tile_count;
  if (code < 0) { code = code + tile_count; }
  let addr = code * 32 + py * 4;
  let bit = u32(7 - px);
  let pen = i32((((tilesByte(addr + 3) >> bit) & 1u) << 3u) |
                (((tilesByte(addr + 2) >> bit) & 1u) << 2u) |
                (((tilesByte(addr + 1) >> bit) & 1u) << 1u) |
                ((tilesByte(addr + 0) >> bit) & 1u));
  return color * 16 + pen;
}

// ---- placas novas: camada K052109 com base/cor da placa ----
fn layerPenNew(layer: i32, x: i32, y: i32) -> i32 {
  let scroll_x = scroll[layer];
  let scroll_y = scroll[3 + layer];
  let mode = scroll[6 + layer];
  let base_y = y + scroll_y;
  var row_scroll = scroll_x;
  if (layer != 0 && mode == 1) {
    row_scroll = scroll[12 + layer * 256 + (base_y & 0xFF)];
  } else if (layer != 0 && mode == 3) {
    let mixed = scroll[9 + layer];
    let row_height = 256 / mixed;
    let row_index = (y / row_height) % mixed;
    row_scroll = scroll[12 + layer * 256 + row_index];
  }
  let x_bias = select(90, 96, layer == 0);
  var sx = x + x_bias + row_scroll;
  var sy = base_y;
  if (layer != 0 && mode == 2) {
    let column = (sx >> 3u) & 0x3F;
    sy = y + scroll[12 + 768 + layer * 64 + column];
  } else if (layer != 0 && mode == 3) {
    let scroll_xi = -(row_scroll & ~7);
    let column = ((sx + scroll_xi) >> 3u) & 0x3F;
    sy = y + scroll[12 + 768 + layer * 64 + column];
  }
  let global_flip = (frame.misc.y & 1u) != 0u;
  if (global_flip) {
    sy = (32 * 8 - 1) - sy;
    sx = (64 * 8 - 1) - sx;
  }
  sy = sy & 0xFF;
  sx = sx & 0x1FF;
  let tile = (sy >> 3u) * 64 + (sx >> 3u);
  let attr = i32(tileRam(u32(layer * 0x800 + tile)));
  let bank = bankAt((attr & 0x0C) >> 2u);
  var color_attr = attr;
  if ((frame.misc.x & 0x40u) == 0u) {
    color_attr = (color_attr & 0xF3) | ((bank & 3) << 2u);
  }
  var code = i32(tileRam(u32(0x2000 + layer * 0x800 + tile))) |
             (i32(tileRam(u32(0x4000 + layer * 0x800 + tile))) << 8u);
  let xmen = frame.mode.x == 3u;
  if (!xmen) {
    code = code | ((color_attr & 0x03) << 8u) |
           ((color_attr & 0x10) << 6u) |
           ((color_attr & 0x0C) << 9u) | ((bank >> 2u) << 13u);
  }
  let color_base = colorBaseAt(layer);
  var color: i32;
  if (xmen) {
    color = color_base + select((color_attr & 0x7C) >> 2u,
                                (color_attr & 0xF0) >> 4u, layer == 0);
  } else {
    color = color_base + ((color_attr & 0xE0) >> 5u);
  }
  var flip_y = (frame.misc.y & 4u) != 0u && (color_attr & 2) != 0;
  var px = sx & 7;
  var py = sy & 7;
  if (global_flip) {
    px = 7 - px;
    flip_y = !flip_y;
  }
  if (flip_y) { py = 7 - py; }
  let tile_count = i32(frame.color_bases.w);
  if (tile_count <= 0) { return color * 16; }
  code = code % tile_count;
  if (code < 0) { code = code + tile_count; }
  let addr = code * 32 + py * 4;
  let bit = u32(7 - px);
  let pen = i32((((tilesByte(addr + 3) >> bit) & 1u) << 3u) |
                (((tilesByte(addr + 2) >> bit) & 1u) << 2u) |
                (((tilesByte(addr + 1) >> bit) & 1u) << 1u) |
                ((tilesByte(addr + 0) >> bit) & 1u));
  return color * 16 + pen;
}
`;

  var KONAMI_WGSL = KONAMI_COMMON_WGSL + /* wgsl */`
// ---- K051960 (TMNT1) ----
const x_offset = array<i32, 8>(0, 1, 4, 5, 16, 17, 20, 21);
const y_offset = array<i32, 8>(0, 2, 8, 10, 32, 34, 40, 42);
const group_width = array<i32, 8>(1, 2, 1, 2, 4, 2, 4, 8);
const group_height = array<i32, 8>(1, 1, 2, 2, 2, 4, 4, 8);
const zoom_y_table = array<i32, 64>(
  0x00, 0x01, 0x03, 0x05, 0x07, 0x09, 0x0a, 0x0c,
  0x0e, 0x0f, 0x11, 0x12, 0x14, 0x15, 0x16, 0x18,
  0x19, 0x1a, 0x1c, 0x1d, 0x1e, 0x1f, 0x20, 0x21,
  0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x28, 0x29,
  0x2a, 0x2b, 0x2c, 0x2d, 0x2e, 0x2e, 0x2f, 0x30,
  0x31, 0x31, 0x32, 0x33, 0x34, 0x34, 0x35, 0x36,
  0x36, 0x37, 0x38, 0x38, 0x39, 0x39, 0x3a, 0x3b,
  0x3b, 0x3c, 0x3c, 0x3d, 0x3d, 0x3e, 0x3e, 0x3f);

fn drawSprites(pen_in: i32, x: i32, y: i32) -> i32 {
  var pen = pen_in;
  let flip_screen = (frame.misc2.x & 0x08u) != 0u;
  let shadow_config = i32(frame.misc.w);
  for (var pri = 0; pri < 128; pri++) {
    let off = sortedAt(u32(pri));
    if (off < 0) { continue; }
    let o = u32(off);
    var code = i32(spriteBuf(o + 2u)) +
               ((i32(spriteBuf(o + 1u)) & 0x1F) << 8u);
    let raw_color = i32(spriteBuf(o + 3u));
    let shadow = (shadow_config & 4) == 0 &&
      ((shadow_config & 2) != 0 || (raw_color & 0x80) != 0);
    code = code | ((raw_color & 0x10) << 9u);
    let color = 16 + (raw_color & 0x0F);
    let size = (i32(spriteBuf(o + 1u)) & 0xE0) >> 5u;
    let w = group_width[size];
    let h = group_height[size];
    if (w >= 2) { code = code & ~1; }
    if (h >= 2) { code = code & ~2; }
    if (w >= 4) { code = code & ~4; }
    if (h >= 4) { code = code & ~8; }
    if (w >= 8) { code = code & ~16; }
    if (h >= 8) { code = code & ~32; }
    var ox = (256 * i32(spriteBuf(o + 6u)) +
              i32(spriteBuf(o + 7u))) & 0x01FF;
    var oy = 256 - ((256 * i32(spriteBuf(o + 4u)) +
              i32(spriteBuf(o + 5u))) & 0x01FF);
    var flip_x = (spriteBuf(o + 6u) & 0x02u) != 0u;
    var flip_y = (spriteBuf(o + 4u) & 0x02u) != 0u;
    var zoom_x = (i32(spriteBuf(o + 6u)) & 0xFC) >> 2u;
    zoom_x = (0x10000 / 128) * (128 - zoom_x);
    var zoom_y = (i32(spriteBuf(o + 4u)) & 0xFC) >> 2u;
    zoom_y = 128 - zoom_y_table[zoom_y];
    for (var i = 0; i < 3; i++) {
      if (h <= (1 << u32(i))) { zoom_y = (zoom_y + 1) / 2; }
    }
    zoom_y = zoom_y * (8 / h);
    zoom_y = (0x10000 / 128) * zoom_y;
    if (flip_screen) {
      ox = 512 - ((zoom_x * w) >> 12u) - ox;
      oy = 256 - ((zoom_y * h) >> 12u) - oy;
      flip_x = !flip_x;
      flip_y = !flip_y;
    }
    // Rejeição rápida pela caixa envolvente (com wrap X).
    let total_w = (zoom_x * w + (1 << 11u)) >> 12u;
    let total_h = (zoom_y * h + (1 << 11u)) >> 12u;
    let dx = (x + 96 - ox) & 0x1FF;
    if (dx >= total_w && total_w <= 512) {
      if (x + 96 - ox < 0 || x + 96 - ox >= total_w) { continue; }
    }
    if (y - oy < 0 || y - oy >= total_h) { continue; }
    for (var ty = 0; ty < h; ty++) {
      let sy = oy + ((zoom_y * ty + (1 << 11u)) >> 12u);
      let zh = (oy + ((zoom_y * (ty + 1) + (1 << 11u)) >> 12u)) - sy;
      if (y < sy || y >= sy + zh || zh <= 0) { continue; }
      for (var tx = 0; tx < w; tx++) {
        let sx = ox + ((zoom_x * tx + (1 << 11u)) >> 12u);
        let zw = (ox + ((zoom_x * (tx + 1) + (1 << 11u)) >> 12u)) - sx;
        if (zw <= 0) { continue; }
        let dest_x = (sx & 0x1FF) - 96;
        if (x < dest_x || x >= dest_x + zw) { continue; }
        var c = code +
          x_offset[select(tx, w - 1 - tx, flip_x)] +
          y_offset[select(ty, h - 1 - ty, flip_y)];
        let tile_count = 0x200000 / 128;
        c = c % tile_count;
        if (c < 0) { c = c + tile_count; }
        let tile_base = c * 128;
        var spy = ((y - sy) * 16) / zh;
        if (flip_y) { spy = 15 - spy; }
        var spx = ((x - dest_x) * 16) / zw;
        if (flip_x) { spx = 15 - spx; }
        let row_offset = tile_base +
          select(64 + (spy - 8) * 4, spy * 4, spy < 8);
        let byte_offset = row_offset + select(32, 0, spx < 8);
        let bit = u32(7 - (spx & 7));
        let spen = i32(
          (((spritesByte(byte_offset + 3) >> bit) & 1u) << 3u) |
          (((spritesByte(byte_offset + 2) >> bit) & 1u) << 2u) |
          (((spritesByte(byte_offset + 1) >> bit) & 1u) << 1u) |
          ((spritesByte(byte_offset + 0) >> bit) & 1u));
        if (spen == 0) { continue; }
        if (shadow && spen == 15) { pen = pen | 0x8000; }
        else { pen = color * 16 + spen; }
      }
    }
  }
  return pen;
}

@compute @workgroup_size(16, 16)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let pos_x = i32(gid.x);
  let pos_y = i32(gid.y) + i32(frame.misc2.y);
  if (pos_x >= 320 || pos_y >= 224) { return; }
  let x = pos_x;
  let y = pos_y + 16;
  var pen = layerPen(2, x, y);
  let priority = i32(frame.misc.z);
  if ((priority & 1) != 0) { pen = drawSprites(pen, x, y); }
  let p1 = layerPen(1, x, y);
  if ((p1 & 0xF) != 0) { pen = p1; }
  if ((priority & 1) == 0) { pen = drawSprites(pen, x, y); }
  let p0 = layerPen(0, x, y);
  if ((p0 & 0xF) != 0) { pen = p0; }
  let offset = u32(pen & 0x03FF) << 1u;
  let color = (paletteRam(offset) << 8u) | paletteRam(offset + 1u);
  var r = expand5(color & 0x1Fu);
  var g = expand5((color >> 5u) & 0x1Fu);
  var b = expand5((color >> 10u) & 0x1Fu);
  if ((pen & 0x8000) != 0) {
    r = r * 3u / 4u;
    g = g * 3u / 4u;
    b = b * 3u / 4u;
  }
  fb[pos_y * 320 + pos_x] = 0xFF000000u | (b << 16u) | (g << 8u) | r;
}
`;

  var KONAMI245_WGSL = KONAMI_COMMON_WGSL + /* wgsl */`
// ---- K053245 (TMNT2/Sunset), espelho de sprites2.zig ----
var<private> k_pen: i32;
var<private> k_prio: i32;
var<private> k_shadow: i32;

fn decode245(code_in: i32, x: i32, y: i32) -> i32 {
  let tile_count = frame.ctrl245.w; // sprites/128
  if (tile_count <= 0) { return 0; }
  var code = code_in % tile_count;
  if (code < 0) { code = code + tile_count; }
  let bit_offset = select(y + 8, y, y < 8) * 32 +
                   select(x + 248, x, x < 8);
  let bit = u32(7 - (bit_offset & 7));
  let byte_offset = code * 128 + (bit_offset >> 3u);
  let pen = i32((((spritesByte(byte_offset + 3) >> bit) & 1u) << 3u) |
                (((spritesByte(byte_offset + 2) >> bit) & 1u) << 2u) |
                (((spritesByte(byte_offset + 1) >> bit) & 1u) << 1u) |
                ((spritesByte(byte_offset + 0) >> bit) & 1u));
  return pen;
}

fn drawSprites245(x: i32, y: i32) {
  // Descritores resolvidos na CPU (raster_pack), ordem de desenho.
  for (var s = 0; s < frame.dim.z; s++) {
    let origin_x = descAt(s, 0);
    let origin_y = descAt(s, 1);
    let zoom_x = descAt(s, 2);
    let zoom_y = descAt(s, 3);
    let tile_columns = descAt(s, 4);
    let tile_rows = descAt(s, 5);
    if (x < origin_x || y < origin_y ||
        x >= origin_x + ((zoom_x * tile_columns + (1 << 11u)) >> 12u) ||
        y >= origin_y + ((zoom_y * tile_rows + (1 << 11u)) >> 12u)) {
      continue;
    }
    let code = descAt(s, 6);
    let color = descAt(s, 7);
    let priority_mask = descAt(s, 8);
    let flip_x = descAt(s, 9) != 0;
    let flip_y = descAt(s, 10) != 0;
    let mirror_x = descAt(s, 11) != 0;
    let mirror_y = descAt(s, 12) != 0;
    let spr_shadow = descAt(s, 13) != 0;
    for (var tile_y = 0; tile_y < tile_rows; tile_y++) {
      let tile_screen_y = origin_y +
        ((zoom_y * tile_y + (1 << 11u)) >> 12u);
      let tile_height = origin_y +
        ((zoom_y * (tile_y + 1) + (1 << 11u)) >> 12u) - tile_screen_y;
      if (tile_height <= 0) { continue; }
      if (y < tile_screen_y || y >= tile_screen_y + tile_height) {
        continue;
      }
      for (var tile_x = 0; tile_x < tile_columns; tile_x++) {
        let tile_screen_x = origin_x +
          ((zoom_x * tile_x + (1 << 11u)) >> 12u);
        let tile_width = origin_x +
          ((zoom_x * (tile_x + 1) + (1 << 11u)) >> 12u) - tile_screen_x;
        if (tile_width <= 0) { continue; }
        if (x < tile_screen_x || x >= tile_screen_x + tile_width) {
          continue;
        }
        var tile_code = code;
        var tile_flip_x: bool;
        if (mirror_x) {
          if ((!flip_x) != (2 * tile_x < tile_columns)) {
            tile_code = tile_code + tile_columns - tile_x - 1;
            tile_flip_x = true;
          } else {
            tile_code = tile_code + tile_x;
            tile_flip_x = false;
          }
        } else {
          tile_code = tile_code +
            select(tile_x, tile_columns - 1 - tile_x, flip_x);
          tile_flip_x = flip_x;
        }
        var tile_flip_y: bool;
        if (mirror_y) {
          if ((!flip_y) != (2 * tile_y >= tile_rows)) {
            tile_code = tile_code + 8 * (tile_rows - tile_y - 1);
            tile_flip_y = true;
          } else {
            tile_code = tile_code + 8 * tile_y;
            tile_flip_y = false;
          }
        } else {
          tile_code = tile_code +
            8 * select(tile_y, tile_rows - 1 - tile_y, flip_y);
          tile_flip_y = flip_y;
        }
        tile_code = (tile_code & 0x3F) | (code & ~0x3F);
        let priority_code = k_prio & 0x1F;
        if (priority_code == 31) { continue; }
        var source_y = ((y - tile_screen_y) * 16) / tile_height;
        if (tile_flip_y) { source_y = 15 - source_y; }
        var source_x = ((x - tile_screen_x) * 16) / tile_width;
        if (tile_flip_x) { source_x = 15 - source_x; }
        let spen = decode245(tile_code, source_x, source_y);
        if (spen == 0) { continue; }
        let passes = (priority_mask & (1 << u32(priority_code))) == 0;
        if (spr_shadow && spen == 15) {
          if ((k_prio & 0x80) == 0 && passes) {
            k_shadow = 1;
            k_prio = k_prio | select(0x80, 0xC0, frame.layer_prio.w != 0);
          }
        } else {
          if (passes) {
            k_pen = color * 16 + spen;
            k_shadow = select(0, 1, (k_prio & 0xC0) == 0xC0);
          }
          k_prio = 31;
        }
      }
    }
  }
}

@compute @workgroup_size(16, 16)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let pos_x = i32(gid.x);
  let pos_y = i32(gid.y) + i32(frame.misc2.y);
  if (pos_x >= i32(frame.mode.y) || pos_y >= 224) { return; }
  let x = i32(frame.mode.z) + pos_x;
  let y = pos_y + 16;
  k_pen = i32(frame.mode.w);
  k_prio = 0;
  k_shadow = 0;
  for (var pass_i = 0; pass_i < 3; pass_i++) {
    let p = layerPenNew(layerOrderAt(pass_i), x, y);
    if ((p & 0xF) != 0) {
      k_pen = p;
      k_prio = k_prio | (1 << u32(pass_i));
    }
  }
  drawSprites245(x, y);
  let palette_index = u32(k_pen & 0x07FF);
  let offset = palette_index << 1u;
  let color = (paletteFull(offset) << 8u) | paletteFull(offset + 1u);
  var r = expand5(color & 0x1Fu);
  var g = expand5((color >> 5u) & 0x1Fu);
  var b = expand5((color >> 10u) & 0x1Fu);
  if (frame.mode.x != 3u) {
    let group = (palette_index >> 8u) & 7u;
    if ((frame.dim.x & (1 << group)) != 0) {
      r = dimTable(r);
      g = dimTable(g);
      b = dimTable(b);
    }
    if (k_shadow != 0) {
      r = min(255u, (r * u32(frame.dim.y)) >> 8u);
      g = min(255u, (g * u32(frame.dim.y)) >> 8u);
      b = min(255u, (b * u32(frame.dim.y)) >> 8u);
    }
  }
  fb[pos_y * i32(frame.mode.y) + pos_x] =
    0xFF000000u | (b << 16u) | (g << 8u) | r;
}
`;

  var KONAMI247_WGSL = KONAMI_COMMON_WGSL + /* wgsl */`
// ---- K053247 (X-Men), espelho de sprites2.zig ----
const tile_x_table = array<i32, 8>(0, 1, 4, 5, 16, 17, 20, 21);
const tile_y_table = array<i32, 8>(0, 2, 8, 10, 32, 34, 40, 42);
const pixel_x_table = array<i32, 16>(
  8, 12, 0, 4, 24, 28, 16, 20, 40, 44, 32, 36, 56, 60, 48, 52);
var<private> k_pen: i32;
var<private> k_prio: i32;
var<private> k_shadow: i32;

fn decode247(code_in: i32, x: i32, y: i32) -> i32 {
  let tile_count = frame.ctrl245.w;
  if (tile_count <= 0) { return 0; }
  var code = code_in % tile_count;
  if (code < 0) { code = code + tile_count; }
  let bit_address = code * 1024 + y * 64 + pixel_x_table[x];
  var pen = 0;
  for (var plane = 0; plane < 4; plane++) {
    let bit = bit_address + plane;
    let byte_v = spritesByte(bit >> 3u);
    pen = pen | (i32((byte_v >> u32(7 - (bit & 7))) & 1u) <<
                 u32(3 - plane));
  }
  return pen;
}

fn drawSprites247(x: i32, y: i32) {
  for (var s = 0; s < frame.dim.z; s++) {
    let ox = descAt(s, 0);
    let oy = descAt(s, 1);
    let zoom_x = descAt(s, 2);
    let zoom_y = descAt(s, 3);
    let columns = descAt(s, 4);
    let rows = descAt(s, 5);
    if (x < ox || y < oy ||
        x >= ox + ((zoom_x * columns + 0x800) >> 12u) ||
        y >= oy + ((zoom_y * rows + 0x800) >> 12u)) { continue; }
    let code = descAt(s, 6);
    let color = descAt(s, 7);
    let priority_mask = descAt(s, 8);
    let flip_x = descAt(s, 9) != 0;
    let flip_y = descAt(s, 10) != 0;
    let mirror_x = descAt(s, 11) != 0;
    let mirror_y = descAt(s, 12) != 0;
    let shadow_code = descAt(s, 13);
    let x_align = descAt(s, 14);
    let y_align = descAt(s, 15);
    for (var ty = 0; ty < rows; ty++) {
      let sy = oy + ((zoom_y * ty + 0x800) >> 12u);
      let tile_height = oy + ((zoom_y * (ty + 1) + 0x800) >> 12u) - sy;
      if (tile_height <= 0) { continue; }
      if (y < sy || y >= sy + tile_height) { continue; }
      for (var tx = 0; tx < columns; tx++) {
        let sx = ox + ((zoom_x * tx + 0x800) >> 12u);
        let tile_width = ox + ((zoom_x * (tx + 1) + 0x800) >> 12u) - sx;
        if (tile_width <= 0) { continue; }
        if (x < sx || x >= sx + tile_width) { continue; }
        var tile_code_x: i32;
        var tile_flip_x: bool;
        if (mirror_x) {
          if ((!flip_x) != ((tx << 1u) < columns)) {
            tile_code_x = tile_x_table[(columns - 1 - tx + x_align) & 7];
            tile_flip_x = true;
          } else {
            tile_code_x = tile_x_table[(tx + x_align) & 7];
            tile_flip_x = false;
          }
        } else if (flip_x) {
          tile_code_x = tile_x_table[(columns - 1 - tx + x_align) & 7];
          tile_flip_x = true;
        } else {
          tile_code_x = tile_x_table[(tx + x_align) & 7];
          tile_flip_x = false;
        }
        var tile_code_y: i32;
        var tile_flip_y: bool;
        if (mirror_y) {
          if ((!flip_y) != ((ty << 1u) >= rows)) {
            tile_code_y = tile_y_table[(rows - 1 - ty + y_align) & 7];
            tile_flip_y = true;
          } else {
            tile_code_y = tile_y_table[(ty + y_align) & 7];
            tile_flip_y = false;
          }
        } else if (flip_y) {
          tile_code_y = tile_y_table[(rows - 1 - ty + y_align) & 7];
          tile_flip_y = true;
        } else {
          tile_code_y = tile_y_table[(ty + y_align) & 7];
          tile_flip_y = false;
        }
        if (k_prio > 7 ||
            (priority_mask & (1 << u32(k_prio))) != 0) { continue; }
        var source_y = ((y - sy) * 16) / tile_height;
        if (tile_flip_y) { source_y = 15 - source_y; }
        var source_x = ((x - sx) * 16) / tile_width;
        if (tile_flip_x) { source_x = 15 - source_x; }
        let spen = decode247(code + tile_code_x + tile_code_y,
                             source_x, source_y);
        if (spen == 0) { continue; }
        if (shadow_code != 0 && spen == 15) {
          k_shadow = 1;
        } else {
          k_pen = color * 16 + spen;
          k_shadow = 0;
        }
      }
    }
  }
}

@compute @workgroup_size(16, 16)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let pos_x = i32(gid.x);
  let pos_y = i32(gid.y) + i32(frame.misc2.y);
  if (pos_x >= i32(frame.mode.y) || pos_y >= 224) { return; }
  let x = i32(frame.mode.z) + pos_x;
  let y = pos_y + 16;
  k_pen = i32(frame.mode.w);
  k_prio = 0;
  k_shadow = 0;
  for (var pass_i = 0; pass_i < 3; pass_i++) {
    let p = layerPenNew(layerOrderAt(pass_i), x, y);
    if ((p & 0xF) != 0) {
      k_pen = p;
      k_prio = k_prio | (1 << u32(pass_i));
    }
  }
  drawSprites247(x, y);
  let palette_index = u32(k_pen & 0x07FF);
  let offset = palette_index << 1u;
  let color = (paletteFull(offset) << 8u) | paletteFull(offset + 1u);
  var r = expand5(color & 0x1Fu);
  var g = expand5((color >> 5u) & 0x1Fu);
  var b = expand5((color >> 10u) & 0x1Fu);
  if (k_shadow != 0) {
    r = r * 3u / 5u;
    g = g * 3u / 5u;
    b = b * 3u / 5u;
  }
  fb[pos_y * i32(frame.mode.y) + pos_x] =
    0xFF000000u | (b << 16u) | (g << 8u) | r;
}
`;

  /* UMK3 — scanout/conversão de paleta (compute 16x16,
   * dispatch 25x16 cobre 400x254). O guest (TMS34010 + DMA)
   * já desenhou índices de paleta de 15 bits na VRAM; o core
   * capturou os índices como escaneados por linha e parou a
   * conversão CPU. Aqui: índice -> paleta (snapshot do
   * vsblnk, corrigida pelo log de escritas no visível: vale
   * a entrada de menor linha-limite >= y) -> RGBA igual ao
   * toRgba do core; preto fora de frame_w/frame_h, da linha
   * desabilitada ou além de n (igual ao renderLine +
   * recorte do renderSoftware). u16 empacotados em pares LE
   * nos u32 dos buffers. */
  var UMK3_WGSL = /* wgsl */`
struct Misc {
  frame_w: u32, frame_h: u32, pal_log_count: u32,
  pal_log_overflow: u32, rest: array<u32, 60>,
};
@group(0) @binding(0) var<storage, read> indices: array<u32>;
@group(0) @binding(1) var<storage, read> palette: array<u32>;
@group(0) @binding(2) var<storage, read> lines: array<u32>;
@group(0) @binding(3) var<storage, read> pal_log: array<u32>;
@group(0) @binding(4) var<storage, read_write> fb: array<u32>;
@group(0) @binding(5) var<uniform> misc: Misc;

fn u16At(buf: ptr<storage, array<u32>, read>, i: u32) -> u32 {
  let w = (*buf)[i >> 1u];
  return select(w & 0xffffu, w >> 16u, (i & 1u) == 1u);
}
fn toRgba(c: u32) -> u32 {
  var r = (c >> 10u) & 31u;
  var g = (c >> 5u) & 31u;
  var b = c & 31u;
  r = (r << 3u) | (r >> 2u);
  g = (g << 3u) | (g >> 2u);
  b = (b << 3u) | (b >> 2u);
  return 0xff000000u | (b << 16u) | (g << 8u) | r;
}

@compute @workgroup_size(16, 16)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let x = gid.x;
  let y = gid.y;
  if (x >= 400u || y >= 254u) { return; }
  var color = 0xff000000u;
  if (x < misc.frame_w && y < misc.frame_h) {
    let line_state = lines[y * 4u];
    let n = line_state & 0xffffu;
    let enabled = (line_state >> 16u) != 0u;
    if (enabled && x < n) {
      let p = u16At(&indices, y * 400u + x) & 0x7fffu;
      var c = u16At(&palette, p);
      var best = 0xffffffffu;
      let count = min(misc.pal_log_count, 2048u);
      for (var i = 0u; i < count; i++) {
        let e = pal_log[i * 2u];
        let limit = e >> 16u;
        if ((e & 0xffffu) == p && y <= limit && limit < best) {
          best = limit;
          c = pal_log[i * 2u + 1u] & 0xffffu;
        }
      }
      color = toRgba(c);
    }
  }
  fb[y * 400u + x] = color;
}
`;

  /* Apresentação: escala nearest do fb rasterizado na GPU p/
   * textura + blit texel-exato (mesmo padrão do apresentador
   * WebGPU do app.js; aqui a fonte é o fb do raster, sem upload
   * de framebuffer da CPU). */
  /* Saturn (kind=10): VDP2 (NBG0-3 + RBG0 rotação) + sprite
   * do FB do VDP1, port 1:1 do runBand/sample* de
   * src/systems/saturn/vdp2.zig sobre o LineJob serializado
   * por linha (packLineJob, 128 u32/linha) + snapshots de
   * VRAM/CRAM/LUT de paleta/FB fotografados na linha 0 pelo
   * core. Nativo/Android não têm raster VDP1/VDP2 na GPU (só
   * upload+present do fb CPU) — o desenho aqui é do estado,
   * como o SNES; o FB do VDP1 sobe pronto porque quem desenha
   * os sprites é o VDP1 emulado (lista de comandos), e a
   * composição/prioridade/cálculo de cor é deste shader.
   * Limite declarado: escrita em VRAM/CRAM/FB no meio do
   * quadro ativo vale no quadro seguinte (snapshot linha 0);
   * registradores por linha valem na hora via LineJob. */
  var SATURN_WGSL = /* wgsl */`
struct Params { width: u32, height: u32, words: u32, fbLen: u32 };
@group(0) @binding(0) var<storage, read> vram: array<u32>;
@group(0) @binding(1) var<storage, read> cram: array<u32>;
@group(0) @binding(2) var<storage, read> lut: array<u32>;
@group(0) @binding(3) var<storage, read> sprFb: array<u32>;
@group(0) @binding(4) var<storage, read> lines: array<u32>;
@group(0) @binding(5) var<storage, read_write> outFb: array<u32>;
@group(0) @binding(6) var<uniform> params: Params;

fn vram8(a: u32) -> u32 {
  let addr = a & 0x7FFFFu;
  return (vram[addr >> 2u] >> ((addr & 3u) * 8u)) & 0xFFu;
}
fn vram16(a: u32) -> u32 {
  let addr = a & 0x7FFFEu;
  return (vram8(addr) << 8u) | vram8(addr + 1u);
}
fn vram32(a: u32) -> u32 {
  return (vram16(a) << 16u) | vram16(a + 2u);
}
fn cram16(a: u32) -> u32 {
  let addr = a & 0xFFEu;
  let w = cram[addr >> 2u];
  let lo = (w >> ((addr & 3u) * 8u)) & 0xFFu;
  let hi = (w >> (((addr + 1u) & 3u) * 8u)) & 0xFFu;
  return (lo << 8u) | hi;
}
fn paletteColor(i: u32) -> u32 {
  let idx = i & 0x7FFu;
  return (lut[idx >> 1u] >> ((idx & 1u) * 16u)) & 0xFFFFu;
}
fn fb8(a: u32) -> u32 {
  return (sprFb[a >> 2u] >> ((a & 3u) * 8u)) & 0xFFu;
}
fn fb16(a: u32) -> u32 {
  return (fb8(a) << 8u) | fb8(a + 1u);
}

struct Cfg {
  enabled: bool, transparent: bool, char16: bool, depth: u32,
  bitmap: bool, bitmapSize: u32, bitmapPalette: u32,
  planeSize: u32, mapOffset: u32, pn1: bool, pnCnsm: bool,
  isRbg: bool, screenOver: u32, priority: u32, ccRatio: u32,
  ccEnable: bool, pnCharSupp: u32, pnPalSupp: u32,
  craOffset: u32, nameMask: u32, charMask: u32,
  mapRegs: vec4<u32>, scrollX: i32, scrollY: i32,
  zoomX: u32, zoomY: u32, wrapX: u32, wrapY: u32,
  sfPrMode: u32, sfCcMode: u32, sfCode: u32,
  pnPr: bool, pnCc: bool,
};
fn loadCfg(base: u32, idx: u32) -> Cfg {
  let o = base + 16u + idx * 8u;
  let w0 = lines[o]; let w1 = lines[o + 1u]; let w2 = lines[o + 2u];
  var c: Cfg;
  c.enabled = (w0 & 1u) != 0u;
  c.transparent = (w0 & 2u) != 0u;
  c.char16 = (w0 & 4u) != 0u;
  c.depth = (w0 >> 3u) & 7u;
  c.bitmap = (w0 & 64u) != 0u;
  c.bitmapSize = (w0 >> 7u) & 3u;
  c.bitmapPalette = (w0 >> 9u) & 7u;
  c.planeSize = (w0 >> 12u) & 3u;
  c.mapOffset = (w0 >> 14u) & 3u;
  c.pn1 = (w0 & 0x10000u) != 0u;
  c.pnCnsm = (w0 & 0x20000u) != 0u;
  c.isRbg = (w0 & 0x40000u) != 0u;
  c.screenOver = (w0 >> 19u) & 3u;
  c.priority = (w0 >> 21u) & 7u;
  c.ccRatio = (w0 >> 24u) & 31u;
  c.ccEnable = (w0 & 0x20000000u) != 0u;
  c.pnCharSupp = w1 & 31u;
  c.pnPalSupp = (w1 >> 5u) & 7u;
  c.craOffset = (w1 >> 8u) & 7u;
  c.nameMask = (w1 >> 11u) & 0xFFu;
  c.charMask = (w1 >> 19u) & 0xFFu;
  c.mapRegs = vec4<u32>(w2 & 63u, (w2 >> 6u) & 63u,
                        (w2 >> 12u) & 63u, (w2 >> 18u) & 63u);
  c.scrollX = bitcast<i32>(lines[o + 3u]);
  c.scrollY = bitcast<i32>(lines[o + 4u]);
  c.zoomX = lines[o + 5u];
  c.zoomY = lines[o + 6u];
  c.wrapX = lines[o + 7u] & 0x7FFu;
  c.wrapY = lines[o + 7u] >> 16u;
  c.sfPrMode = w0 >> 30u;
  c.sfCcMode = (w1 >> 29u) & 3u;
  c.pnPr = (w1 & 0x80000000u) != 0u;
  c.sfCode = w2 >> 24u;
  c.pnCc = (lines[o + 7u] & 0x8000u) != 0u;
  return c;
}
fn pageTiles(c: Cfg) -> u32 { return select(64u, 32u, c.char16); }
fn pageBytes(c: Cfg) -> u32 {
  let entry = select(4u, 2u, c.pn1);
  return pageTiles(c) * pageTiles(c) * entry;
}
fn planeBytes(c: Cfg) -> u32 {
  let px = select(1u, 2u, (c.planeSize & 1u) != 0u);
  let py = select(1u, 2u, (c.planeSize & 2u) != 0u);
  return pageBytes(c) * px * py;
}
fn upperMask(c: Cfg) -> u32 {
  var shift = 0u;
  if (!c.pn1) { shift |= 1u; }
  if (!c.char16) { shift |= 2u; }
  return 0x1FFu >> shift;
}
fn planeShift(c: Cfg) -> u32 {
  if (c.planeSize == 0u) { return 0u; }
  if (c.planeSize == 1u) { return 1u; }
  return 2u;
}
fn unitsPerCell(c: Cfg) -> u32 {
  var t = array<u32, 8>(1u, 2u, 4u, 4u, 8u, 0u, 0u, 0u);
  return t[c.depth & 7u];
}

struct Pixel {
  color: u32, priority: u32, layer: u32, valid: bool,
  ccRatio: u32, ccEnable: bool,
};
fn noPixel() -> Pixel {
  return Pixel(0u, 0u, 6u, false, 0u, false);
}
fn rgb888to555(r: u32, g: u32, b: u32) -> u32 {
  return 0x8000u | ((r >> 3u) << 10u) | ((g >> 3u) << 5u) | (b >> 3u);
}

fn priorityMax(c: Cfg) -> u32 {
  if (c.sfPrMode == 0u) { return c.priority; }
  return c.priority | 1u;
}
/* Funções especiais SFPRMD/SFCCMD (manual 11.2/12.2),
   espelho do effPixel do vdp2.zig. */
fn effPixel(c: Cfg, color: u32, pr: bool, cc: bool,
            code: u32) -> Pixel {
  var priority = c.priority;
  if (c.sfPrMode == 1u) {
    priority = (priority & ~1u) | select(0u, 1u, pr);
  } else if (c.sfPrMode == 2u) {
    let hit = pr && ((c.sfCode >> (code & 0xFu)) & 1u) != 0u;
    priority = (priority & ~1u) | select(0u, 1u, hit);
  }
  var ccEnable = c.ccEnable;
  if (c.sfCcMode == 1u) { ccEnable = ccEnable && cc; }
  else if (c.sfCcMode == 2u) {
    ccEnable = ccEnable && cc &&
      ((c.sfCode >> (code & 0xFu)) & 1u) != 0u;
  } else if (c.sfCcMode == 3u) {
    ccEnable = ccEnable && (color & 0x8000u) != 0u;
  }
  return Pixel(color, priority, 0u, true, c.ccRatio, ccEnable);
}

fn sampleChar(c: Cfg, charNum: u32, palette: u32,
              inX: u32, inY: u32, pr: bool, cc: bool) -> Pixel {
  let subCell = (inY >> 3u) * 2u + (inX >> 3u);
  let cellX = inX & 7u;
  let cellY = inY & 7u;
  let charBase = ((charNum + subCell * unitsPerCell(c)) * 32u) & 0x7FFFFu;
  let bankBit = 1u << ((charBase >> 17u) & 3u);
  if ((c.charMask & bankBit) == 0u) {
    if (!c.transparent) { return noPixel(); }
    return Pixel(paletteColor(c.craOffset << 8u), c.priority,
                 0u, true, c.ccRatio, c.ccEnable);
  }
  let pixelOff = cellY * 8u + cellX;
  let cra = c.craOffset << 8u;
  var color = 0u;
  var dotCode = 0u;
  if (c.depth == 4u) {
    let entry = vram32(charBase + pixelOff * 4u);
    if (!c.transparent && (entry & 0x80000000u) == 0u) {
      return noPixel();
    }
    color = rgb888to555(entry & 0xFFu, (entry >> 8u) & 0xFFu,
                        (entry >> 16u) & 0xFFu);
  } else if (c.depth == 3u) {
    let entry = vram16(charBase + pixelOff * 2u);
    if (!c.transparent && (entry & 0x8000u) == 0u) {
      return noPixel();
    }
    color = entry | 0x8000u;
  } else if (c.depth == 2u) {
    let code = vram16(charBase + pixelOff * 2u) & 0x7FFu;
    if (!c.transparent && code == 0u) { return noPixel(); }
    dotCode = code;
    color = paletteColor(cra + code);
  } else if (c.depth == 1u) {
    let code = vram8(charBase + pixelOff);
    if (!c.transparent && code == 0u) { return noPixel(); }
    dotCode = code;
    color = paletteColor(cra | ((palette & 0x70u) << 4u) | code);
  } else {
    let packed = vram8(charBase + cellY * 4u + (cellX >> 1u));
    var code = packed & 0xFu;
    if ((cellX & 1u) == 0u) { code = packed >> 4u; }
    if (!c.transparent && code == 0u) { return noPixel(); }
    dotCode = code;
    color = paletteColor(cra | (palette << 4u) | code);
  }
  return effPixel(c, color, pr, cc, dotCode);
}

fn sampleBitmap(c: Cfg, px: i32, py: i32, bw: i32) -> Pixel {
  let base = c.mapOffset * 0x20000u;
  let pixelIndex = u32(py * bw + px);
  var craPal = c.bitmapPalette;
  if (c.isRbg) { craPal = 0u; }
  let cra = (c.craOffset + craPal) << 8u;
  var color = 0u;
  var dotCode = 0u;
  if (c.depth == 4u) {
    let entry = vram32(base + pixelIndex * 4u);
    if (!c.transparent && (entry & 0x80000000u) == 0u) {
      return noPixel();
    }
    color = rgb888to555(entry & 0xFFu, (entry >> 8u) & 0xFFu,
                        (entry >> 16u) & 0xFFu);
  } else if (c.depth == 3u) {
    let entry = vram16(base + pixelIndex * 2u);
    if (!c.transparent && (entry & 0x8000u) == 0u) {
      return noPixel();
    }
    color = entry | 0x8000u;
  } else if (c.depth == 1u) {
    let code = vram8(base + pixelIndex);
    if (!c.transparent && code == 0u) { return noPixel(); }
    dotCode = code;
    color = paletteColor(cra | code);
  } else {
    if (c.depth == 2u && !c.isRbg) { return noPixel(); }
    let packed = vram8(base + (pixelIndex >> 1u));
    var code = packed & 0xFu;
    if ((pixelIndex & 1u) == 0u) { code = packed >> 4u; }
    if (!c.transparent && code == 0u) { return noPixel(); }
    dotCode = code;
    color = paletteColor(cra | code);
  }
  return effPixel(c, color, c.pnPr, c.pnCc, dotCode);
}

struct Pattern {
  charNum: u32, palette: u32, flipH: bool, flipV: bool,
  pr: bool, cc: bool,
};
fn decodePattern(c: Cfg, patternAddr: u32) -> Pattern {
  var p = Pattern(0u, 0u, false, false, c.pnPr, c.pnCc);
  if (!c.pn1) {
    let data = vram32(patternAddr);
    p.charNum = data & 0x7FFFu;
    p.palette = (data >> 16u) & 0x7Fu;
    p.flipH = (data & 0x40000000u) != 0u;
    p.flipV = (data & 0x80000000u) != 0u;
    p.pr = (data & 0x20000000u) != 0u;
    p.cc = (data & 0x10000000u) != 0u;
  } else {
    let w = vram16(patternAddr);
    let spcn = c.pnCharSupp;
    if (c.pnCnsm) {
      if (!c.char16) {
        p.charNum = (w & 0xFFFu) + ((spcn & 0x1Cu) << 10u);
      } else {
        p.charNum = ((w & 0xFFFu) << 2u) + (spcn & 3u) +
                    ((spcn & 0x10u) << 10u);
      }
    } else {
      if (!c.char16) {
        p.charNum = (w & 0x3FFu) + (spcn << 10u);
      } else {
        p.charNum = ((w & 0x3FFu) << 2u) + (spcn & 3u) +
                    ((spcn & 0x1Cu) << 10u);
      }
      p.flipH = (w & 0x400u) != 0u;
      p.flipV = (w & 0x800u) != 0u;
    }
    if (c.depth == 1u) {
      p.palette = ((w >> 12u) & 7u) << 4u;
    } else if (c.depth == 0u) {
      p.palette = ((w >> 12u) & 0xFu) + (c.pnPalSupp << 4u);
    } else {
      p.palette = (w >> 12u) & 7u;
    }
  }
  return p;
}

fn sampleBgAt(c: Cfg, pxIn: i32, pyIn: i32) -> Pixel {
  if (c.bitmap) {
    var bw = 512;
    if (c.bitmapSize >= 2u) { bw = 1024; }
    var bh = 256;
    if ((c.bitmapSize & 1u) != 0u) { bh = 512; }
    if (c.isRbg && c.screenOver >= 2u &&
        (pxIn < 0 || pyIn < 0 || pxIn >= 512 || pyIn >= bh)) {
      return noPixel();
    }
    return sampleBitmap(c, ((pxIn % bw) + bw) % bw,
                        ((pyIn % bh) + bh) % bh, bw);
  }
  if (c.depth > 4u) { return noPixel(); }
  let sourceX = bitcast<u32>(pxIn) & c.wrapX;
  let sourceY = bitcast<u32>(pyIn) & c.wrapY;
  var cellShift = 3u;
  if (c.char16) { cellShift = 4u; }
  let cellMask = (1u << cellShift) - 1u;
  let tileX = sourceX >> cellShift;
  let tileY = sourceY >> cellShift;
  var inX = sourceX & cellMask;
  var inY = sourceY & cellMask;
  var ps = 6u;
  if (c.char16) { ps = 5u; }
  var page = 0u;
  var plane = 0u;
  if ((c.planeSize & 1u) != 0u) {
    page = (tileX >> ps) & 1u;
    plane = (tileX >> (ps + 1u)) & 1u;
  } else {
    plane = (tileX >> ps) & 1u;
  }
  if ((c.planeSize & 2u) != 0u) {
    page |= (tileY >> (ps - 1u)) & 2u;
    plane |= (tileY >> ps) & 2u;
  } else {
    plane |= (tileY >> (ps - 1u)) & 2u;
  }
  let xOff = tileX & (pageTiles(c) - 1u);
  let yOff = tileY & (pageTiles(c) - 1u);
  let planeNumber = (c.mapOffset << 6u) | c.mapRegs[plane];
  let planeBase = (((planeNumber & upperMask(c)) >> planeShift(c)) *
                    planeBytes(c)) & 0x7FFFFu;
  let entryBytes = select(4u, 2u, c.pn1);
  let patternAddr = (planeBase + page * pageBytes(c) +
    (yOff * pageTiles(c) + xOff) * entryBytes) & 0x7FFFFu;
  let nameBankBit = 1u << ((patternAddr >> 17u) & 3u);
  if ((c.nameMask & nameBankBit) == 0u) {
    if (!c.transparent) { return noPixel(); }
    return Pixel(paletteColor(c.craOffset << 8u), c.priority,
                 0u, true, c.ccRatio, c.ccEnable);
  }
  let pat = decodePattern(c, patternAddr);
  if (pat.flipH) { inX = cellMask - inX; }
  if (pat.flipV) { inY = cellMask - inY; }
  return sampleChar(c, pat.charNum, pat.palette, inX, inY, pat.pr, pat.cc);
}

fn sampleBg(c: Cfg, x: u32, y: u32) -> Pixel {
  if (!c.enabled || c.priority == 0u || c.depth > 4u) {
    return noPixel();
  }
  let bgX = c.scrollX + i32(x) * i32(c.zoomX);
  let bgY = c.scrollY + i32(y) * i32(c.zoomY);
  return sampleBgAt(c, bgX >> 16u, bgY >> 16u);
}

/* rotMul do Zig: trunc((i64)a*b >> 16), sem i64 no WGSL. */
fn rotMul(a: i32, b: i32) -> i32 {
  var ua = bitcast<u32>(a);
  if (a < 0) { ua = 0u - ua; }
  var ub = bitcast<u32>(b);
  if (b < 0) { ub = 0u - ub; }
  let al = ua & 0xFFFFu; let ah = ua >> 16u;
  let bl = ub & 0xFFFFu; let bh = ub >> 16u;
  let p0 = al * bl; let p1 = al * bh;
  let p2 = ah * bl; let p3 = ah * bh;
  let t = (p0 >> 16u) + (p1 & 0xFFFFu) + (p2 & 0xFFFFu);
  var lo = (p0 & 0xFFFFu) | ((t & 0xFFFFu) << 16u);
  var hi = p3 + (p1 >> 16u) + (p2 >> 16u) + (t >> 16u);
  if ((a < 0) != (b < 0)) {
    hi = 0u - hi - select(0u, 1u, lo != 0u);
    lo = 0u - lo;
  }
  return bitcast<i32>((lo >> 16u) | (hi << 16u));
}

struct Coeff {
  enabled: bool, oneWord: bool, mode: u32, inCram: bool,
  perDot: bool, bankGranted: u32, base: u32,
  dkast: i32, dkax: i32,
};
fn loadCoeff(base: u32, param: u32) -> Coeff {
  let o = base + 72u + param * 4u;
  let w = lines[o];
  return Coeff((w & 1u) != 0u, (w & 2u) != 0u, (w >> 2u) & 3u,
               (w & 16u) != 0u, (w & 32u) != 0u, (w >> 6u) & 15u,
               lines[o + 1u], bitcast<i32>(lines[o + 2u]),
               bitcast<i32>(lines[o + 3u]));
}
fn coeffReadRaw(ct: Coeff, x: u32, y: u32) -> u32 {
  if (!ct.enabled) { return 0u; }
  var acc = ct.base + bitcast<u32>(ct.dkast * i32(y));
  if (ct.perDot) { acc += bitcast<u32>(ct.dkax * i32(x)); }
  var index = acc >> 10u;
  if (!ct.oneWord) { index <<= 1u; }
  if (ct.inCram) {
    index &= 0x3FFu;
    let word = cram16(0x800u + index * 2u);
    if (ct.oneWord) {
      var value = (word & 0x7FFFu) << 6u;
      if ((value & 0x100000u) != 0u) { value |= 0xFFE00000u; }
      return (value & 0xFFFFFFu) | ((word & 0x8000u) << 16u);
    }
    let low = cram16(0x800u + ((index + 1u) & 0x3FFu) * 2u);
    return (word << 16u) | low;
  }
  index &= 0x3FFFFu;
  if (ct.perDot &&
      ((ct.bankGranted >> ((index >> 16u) & 3u)) & 1u) == 0u) {
    return 0u;
  }
  if (ct.oneWord) {
    let word = vram16(index * 2u);
    var value = (word & 0x7FFFu) << 6u;
    if ((value & 0x100000u) != 0u) { value |= 0xFFE00000u; }
    return (value & 0xFFFFFFu) | ((word & 0x8000u) << 16u);
  }
  return (vram16(index * 2u) << 16u) | vram16((index + 1u) * 2u);
}

struct Window { x0: u32, x1: u32, y0: u32, y1: u32,
                lineEnabled: bool, lineAddr: u32, xShift: u32 };
fn loadWindow(base: u32, idx: u32) -> Window {
  let o = base + 98u + idx * 6u;
  let f = lines[o + 5u];
  return Window(lines[o], lines[o + 1u], lines[o + 2u],
                lines[o + 3u], (f & 1u) != 0u, lines[o + 4u],
                (f >> 1u) & 1u);
}
fn inWindow(win: Window, x: u32, y: u32) -> bool {
  if (y < win.y0 || y > win.y1) { return false; }
  var x0 = win.x0;
  var x1 = win.x1;
  if (win.lineEnabled) {
    let line = vram32(win.lineAddr + y * 4u);
    x0 = ((line >> 16u) & 0x3FFu) >> win.xShift;
    x1 = (line & 0x3FFu) >> win.xShift;
  }
  return x >= x0 && x <= x1;
}
fn windowAllows(bits: u32, w0: Window, w1: Window,
                x: u32, y: u32) -> bool {
  let w0en = (bits & 2u) != 0u;
  let w1en = (bits & 8u) != 0u;
  if (!w0en && !w1en) { return true; }
  let orLogic = (bits & 0x80u) != 0u;
  var passOk = !orLogic;
  if (w0en) {
    let inside = inWindow(w0, x, y);
    var term = !inside;
    if ((bits & 1u) != 0u) { term = inside; }
    if (orLogic) { passOk = passOk || term; } else { passOk = passOk && term; }
  }
  if (w1en) {
    let inside = inWindow(w1, x, y);
    var term = !inside;
    if ((bits & 4u) != 0u) { term = inside; }
    if (orLogic) { passOk = passOk || term; } else { passOk = passOk && term; }
  }
  return passOk;
}
fn rotationParameterB(w0: Window, w1: Window, x: u32, y: u32,
                      controlIn: u32) -> bool {
  let control = controlIn & 0x8Fu;
  let logicAnd = (control & 0x80u) != 0u;
  var result = logicAnd;
  for (var w = 0u; w < 2u; w++) {
    var enableBit = 8u;
    var areaBit = 4u;
    var win = w1;
    if (w == 0u) { enableBit = 2u; areaBit = 1u; win = w0; }
    var term = logicAnd;
    if ((control & enableBit) != 0u) {
      term = inWindow(win, x, y) != ((control & areaBit) != 0u);
    }
    if (logicAnd) { result = result && term; }
    else { result = result || term; }
  }
  return result;
}

fn sampleRbgTile(base: u32, param: u32, c: Cfg,
                 planeX: i32, planeY: i32) -> Pixel {
  var cellPixels = 8u;
  if (c.char16) { cellPixels = 16u; }
  let pt = pageTiles(c);
  let entryBytes = select(4u, 2u, c.pn1);
  let pagesX = select(1u, 2u, (c.planeSize & 1u) != 0u);
  let pagesY = select(1u, 2u, (c.planeSize & 2u) != 0u);
  let pagePixels = pt * cellPixels;
  let planeW = pagesX * pagePixels;
  let planeH = pagesY * pagePixels;
  var fieldW = 4u * planeW;
  var fieldH = 4u * planeH;
  if (c.screenOver == 3u) { fieldW = pagePixels; fieldH = pagePixels; }
  var mappedX = 0u;
  var mappedY = 0u;
  if (c.screenOver >= 2u) {
    if (planeX < 0 || planeY < 0 ||
        planeX >= i32(fieldW) || planeY >= i32(fieldH)) {
      return noPixel();
    }
    mappedX = u32(planeX);
    mappedY = u32(planeY);
  } else {
    mappedX = u32(((planeX % i32(fieldW)) + i32(fieldW)) % i32(fieldW));
    mappedY = u32(((planeY % i32(fieldH)) + i32(fieldH)) % i32(fieldH));
  }
  let planeIndex = (mappedY / planeH) * 4u + (mappedX / planeW);
  let localX = mappedX % planeW;
  let localY = mappedY % planeH;
  let tileX = localX / cellPixels;
  let tileY = localY / cellPixels;
  var inX = localX % cellPixels;
  var inY = localY % cellPixels;
  let page = (tileX / pt) + (tileY / pt) * pagesX;
  let pnWord = lines[base + 64u + param * 4u + planeIndex / 4u];
  let planeNumber = (pnWord >> ((planeIndex % 4u) * 8u)) & 0xFFu;
  let planeBase = (((planeNumber & upperMask(c)) >> planeShift(c)) *
                    planeBytes(c)) & 0x7FFFFu;
  let patternAddr = (planeBase + page * pageBytes(c) +
    ((tileY % pt) * pt + (tileX % pt)) * entryBytes) & 0x7FFFFu;
  let pat = decodePattern(c, patternAddr);
  if (pat.flipH) { inX = cellPixels - 1u - inX; }
  if (pat.flipV) { inY = cellPixels - 1u - inY; }
  var pix = sampleChar(c, pat.charNum, pat.palette, inX, inY, pat.pr, pat.cc);
  if (!pix.valid) { return pix; }
  pix.layer = 4u;
  return pix;
}

fn sampleRotation(base: u32, w0: Window, w1: Window, xIn: u32) -> Pixel {
  let cfg0 = loadCfg(base, 4u);
  if (!cfg0.enabled || cfg0.priority == 0u || cfg0.depth > 4u) {
    return noPixel();
  }
  let flags = lines[base + 1u];
  let doubleDensity = (flags & 4u) != 0u;
  let rotWord = lines[base + 92u];
  let rpmd = rotWord & 3u;
  let mosaic = (rotWord & 4u) != 0u;
  let mosaicW = (rotWord >> 8u) & 0xFFu;
  let mosaicH = (rotWord >> 16u) & 0xFFu;
  var x = xIn;
  var y = lines[base + 93u];
  if (mosaic) {
    x -= x % mosaicW;
    y -= y % mosaicH;
  }
  var param = 0u;
  if (rpmd == 1u) { param = 1u; }
  if (rpmd == 2u) {
    if ((coeffReadRaw(loadCoeff(base, 0u), x, y) &
         0x80000000u) != 0u) { param = 1u; }
  } else if (rpmd == 3u) {
    var wy = y;
    if (doubleDensity) { wy = y >> 1u; }
    if (rotationParameterB(w0, w1, x, wy, lines[base + 5u])) {
      param = 1u;
    }
  }
  let c = loadCfg(base, 4u + param);
  var kx = bitcast<i32>(lines[base + 94u + param * 2u]);
  var ky = bitcast<i32>(lines[base + 95u + param * 2u]);
  let ao = base + 80u + param * 6u;
  let dx = bitcast<i32>(lines[ao]);
  let dy = bitcast<i32>(lines[ao + 1u]);
  var xp = bitcast<i32>(lines[ao + 2u]);
  let yp = bitcast<i32>(lines[ao + 3u]);
  let xsp = bitcast<i32>(lines[ao + 4u]);
  let ysp = bitcast<i32>(lines[ao + 5u]);
  let ct = loadCoeff(base, param);
  if (ct.enabled) {
    let raw = coeffReadRaw(ct, x, y);
    if ((raw & 0x80000000u) != 0u) { return noPixel(); }
    var value = bitcast<i32>(raw & 0xFFFFFFu);
    if ((value & 0x800000) != 0) {
      value |= bitcast<i32>(0xFF000000u);
    }
    if (ct.mode == 0u) { kx = value; ky = value; }
    else if (ct.mode == 1u) { kx = value; }
    else if (ct.mode == 2u) { ky = value; }
    else { xp = value << 8u; }
  }
  let sx = i32(x);
  let planeX = (rotMul(kx, xsp) + xp +
                sx * rotMul(kx, dx)) >> 16u;
  let planeY = (rotMul(ky, ysp) + yp +
                sx * rotMul(ky, dy)) >> 16u;
  if (c.bitmap) {
    var pix = sampleBgAt(c, planeX, planeY);
    if (pix.valid) { pix.layer = 4u; }
    return pix;
  }
  return sampleRbgTile(base, param, c, planeX, planeY);
}

fn sampleSprite(base: u32, fbPixel: u32) -> Pixel {
  if (fbPixel == 0u) { return noPixel(); }
  let w = lines[base + 12u];
  let spriteType = w & 15u;
  let mixed = (w & 16u) != 0u;
  let shift = (w >> 5u) & 31u;
  let prioMask = (w >> 10u) & 7u;
  let colorMask = (w >> 13u) & 0x7FFu;
  let cramOffset = lines[base + 13u];
  let prios = lines[base + 14u];
  if (mixed && (fbPixel & 0x8000u) != 0u) {
    let pri = prios & 7u;
    if (pri == 0u) { return noPixel(); }
    return Pixel(fbPixel, pri, 5u, true, 0u, false);
  }
  var pix = fbPixel;
  if ((spriteType & 8u) != 0u) {
    pix &= 0xFFu;
    if (pix == 0u) { return noPixel(); }
  }
  let pidx = (pix >> shift) & prioMask;
  let pri = (prios >> (pidx * 3u)) & 7u;
  let code = pix & colorMask;
  if (code == 0u || pri == 0u) { return noPixel(); }
  return Pixel(paletteColor(cramOffset + code), pri, 5u,
               true, 0u, false);
}

fn mixRgb(top: u32, bottom: u32, ratio: u32) -> u32 {
  let t = 31u - ratio;
  let r = (((top >> 10u) & 31u) * t +
           ((bottom >> 10u) & 31u) * ratio) / 31u;
  let g = (((top >> 5u) & 31u) * t +
           ((bottom >> 5u) & 31u) * ratio) / 31u;
  let b = ((top & 31u) * t + (bottom & 31u) * ratio) / 31u;
  return 0x8000u | (r << 10u) | (g << 5u) | b;
}
fn rgb555ToRgba(v: u32) -> u32 {
  var r = (v & 31u) << 3u;
  var g = ((v >> 5u) & 31u) << 3u;
  var b = ((v >> 10u) & 31u) << 3u;
  r |= r >> 5u; g |= g >> 5u; b |= b >> 5u;
  return r | (g << 8u) | (b << 16u) | 0xFF000000u;
}
fn rankOf(layer: u32) -> u32 {
  if (layer == 5u) { return 0u; }
  if (layer <= 3u) { return layer + 1u; }
  if (layer == 4u) { return 5u; }
  return 6u;
}

@compute @workgroup_size(64, 4)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let x = gid.x;
  let y = gid.y;
  if (x >= params.width || y >= params.height) { return; }
  let base = y * params.words;
  let flags = lines[base + 1u];
  if ((flags & 1u) != 0u) {
    outFb[y * params.width + x] = 0xFF000000u;
    return;
  }
  let w0 = loadWindow(base, 0u);
  let w1 = loadWindow(base, 1u);
  let orderWord = lines[base + 2u];
  let back = orderWord & 0xFFFFu;
  let orderCount = (orderWord >> 16u) & 0xFFu;
  let orderBits = orderWord >> 24u;
  var best = Pixel(back, 0u, 6u, true, 0u, false);
  var second = noPixel();
  for (var oi = 0u; oi < orderCount; oi++) {
    let i = (orderBits >> (oi * 2u)) & 3u;
    let c = loadCfg(base, i);
    if (best.layer != 6u && !best.ccEnable &&
        priorityMax(c) < best.priority) { break; }
    if (best.layer != 6u && best.ccEnable && second.valid &&
        priorityMax(c) < second.priority) { break; }
    let winBits = (lines[base + 3u] >> (i * 8u)) & 0xFFu;
    if ((winBits & 0x0Au) != 0u &&
        !windowAllows(winBits, w0, w1, x, y)) { continue; }
    var cand = sampleBg(c, x, y);
    if (!cand.valid) { continue; }
    cand.layer = i;
    if (cand.priority > best.priority ||
        (cand.priority == best.priority &&
         rankOf(cand.layer) < rankOf(best.layer))) {
      second = best;
      best = cand;
    } else if (cand.priority > second.priority ||
        (cand.priority == second.priority && second.valid &&
         rankOf(cand.layer) < rankOf(second.layer))) {
      second = cand;
    }
  }
  let rbgCfg = loadCfg(base, 4u);
  let rbgWinBits = lines[base + 4u] & 0xFFu;
  if (rbgCfg.enabled && rbgCfg.priority != 0u &&
      (priorityMax(rbgCfg) > best.priority ||
       (best.ccEnable && priorityMax(rbgCfg) > second.priority)) &&
      windowAllows(rbgWinBits, w0, w1, x, y)) {
    var cand = sampleRotation(base, w0, w1, x);
    if (cand.valid) {
      cand.layer = 4u;
      if (cand.priority > best.priority ||
          (cand.priority == best.priority &&
           rankOf(cand.layer) < rankOf(best.layer))) {
        second = best;
        best = cand;
      } else if (cand.priority > second.priority ||
          (cand.priority == second.priority && second.valid &&
           rankOf(cand.layer) < rankOf(second.layer))) {
        second = cand;
      }
    }
  }
  if ((flags & 32u) != 0u) {
    let maxPri = (lines[base + 12u] >> 24u) & 7u;
    if (maxPri >= best.priority ||
        (best.ccEnable && maxPri > second.priority)) {
      let hiRes = (flags & 2u) != 0u;
      let doubleDensity = (flags & 4u) != 0u;
      let sprite8 = (flags & 8u) != 0u;
      let weave = (flags & 16u) != 0u;
      var fx = x;
      if (hiRes && !sprite8) { fx = x / 2u; }
      var fy = y;
      if (doubleDensity && !weave) { fy = y / 2u; }
      var maxFx = 512u;
      if (sprite8) { maxFx = 1024u; }
      var maxFy = 256u;
      if (weave) { maxFy = 512u; }
      if (fx < maxFx && fy < maxFy) {
        var v = 0u;
        if (sprite8) {
          v = 0xFF00u | fb8(fy * 1024u + fx);
        } else {
          v = fb16((fy * 512u + fx) * 2u);
        }
        if (v != 0u) {
          let cand = sampleSprite(base, v);
          if (cand.valid) {
            if (cand.priority > best.priority ||
                (cand.priority == best.priority &&
                 rankOf(cand.layer) < rankOf(best.layer))) {
              second = best;
              best = cand;
            } else if (cand.priority > second.priority ||
                (cand.priority == second.priority &&
                 second.valid &&
                 rankOf(cand.layer) < rankOf(second.layer))) {
              second = cand;
            }
          }
        }
      }
    }
  }
  var color = best.color;
  if (best.ccEnable && second.valid && best.layer != 6u) {
    color = mixRgb(best.color, second.color, best.ccRatio);
  }
  var rgba = rgb555ToRgba(color);
  var screenBit = 5u;
  if (best.layer <= 3u) { screenBit = best.layer; }
  else if (best.layer == 4u) { screenBit = 4u; }
  else if (best.layer == 5u) { screenBit = 6u; }
  let clofEnable = (lines[base + 4u] >> 8u) & 0x7Fu;
  let clofSelect = (lines[base + 4u] >> 16u) & 0x7Fu;
  if ((clofEnable & (1u << screenBit)) != 0u) {
    var clofSet = 0u;
    if ((clofSelect & (1u << screenBit)) != 0u) { clofSet = 1u; }
    let r = clamp(i32(rgba & 0xFFu) +
      bitcast<i32>(lines[base + 6u + clofSet * 3u]), 0, 255);
    let g = clamp(i32((rgba >> 8u) & 0xFFu) +
      bitcast<i32>(lines[base + 7u + clofSet * 3u]), 0, 255);
    let b = clamp(i32((rgba >> 16u) & 0xFFu) +
      bitcast<i32>(lines[base + 8u + clofSet * 3u]), 0, 255);
    rgba = u32(r) | (u32(g) << 8u) | (u32(b) << 16u) |
           0xFF000000u;
  }
  outFb[y * params.width + x] = rgba;
}
`;


  var PRESENT_WGSL = /* wgsl */`
struct Params {
  srcW: u32, srcH: u32, dstW: u32, dstH: u32,
  rectX: u32, rectY: u32, rectW: u32, rectH: u32,
};
@group(0) @binding(0) var<storage, read> fb: array<u32>;
@group(0) @binding(1) var outTex: texture_storage_2d<rgba8unorm, write>;
@group(0) @binding(2) var<uniform> params: Params;

@compute @workgroup_size(8, 8)
fn csMain(@builtin(global_invocation_id) gid: vec3<u32>) {
  let x = gid.x;
  let y = gid.y;
  if (x >= params.dstW || y >= params.dstH) { return; }
  if (x < params.rectX || y < params.rectY ||
      x >= params.rectX + params.rectW ||
      y >= params.rectY + params.rectH) {
    textureStore(outTex, vec2<i32>(i32(x), i32(y)),
                 vec4<f32>(0.0, 0.0, 0.0, 1.0));
    return;
  }
  let sx = ((x - params.rectX) * params.srcW) / params.rectW;
  let sy = ((y - params.rectY) * params.srcH) / params.rectH;
  let packed = fb[sy * params.srcW + sx]; // stride = largura do sistema
  let r = f32(packed & 0xffu) / 255.0;
  let g = f32((packed >> 8u) & 0xffu) / 255.0;
  let b = f32((packed >> 16u) & 0xffu) / 255.0;
  textureStore(outTex, vec2<i32>(i32(x), i32(y)), vec4<f32>(r, g, b, 1.0));
}

@group(0) @binding(0) var blitTex: texture_2d<f32>;

@vertex
fn vsMain(@builtin(vertex_index) idx: u32) -> @builtin(position) vec4<f32> {
  var pos = array<vec2<f32>, 3>(
    vec2<f32>(-1.0, -1.0), vec2<f32>(3.0, -1.0), vec2<f32>(-1.0, 3.0));
  return vec4<f32>(pos[idx], 0.0, 1.0);
}

@fragment
fn fsMain(@builtin(position) frag: vec4<f32>) -> @location(0) vec4<f32> {
  return textureLoad(blitTex, vec2<i32>(i32(frag.x), i32(frag.y)), 0);
}
`;

  function viewportRect(srcW, srcH, dstW, dstH, stretch) {
    if (stretch) return { x: 0, y: 0, w: dstW, h: dstH };
    var scale = Math.min(dstW / srcW, dstH / srcH);
    var w = Math.min(dstW, Math.max(1, Math.round(srcW * scale)));
    var h = Math.min(dstH, Math.max(1, Math.round(srcH * scale)));
    return {
      x: Math.floor((dstW - w) / 2), y: Math.floor((dstH - h) / 2),
      w: w, h: h
    };
  }

  var FB_BYTES = 704 * 512 * 4; // maior quadro: Saturn 704x512
  // (Capcom 384x224/rotate270 224x384, Mega Drive H40
  // 320x240, Galaga 224x288 e SNES/NES 256x240 cabem)

  function GpuRaster(device, context, format) {
    this.device = device;
    this.context = context || null;   // null = só raster (teste)
    this.format = format || null;
    this.lost = false;
    this.gpuMs = 0;          // EMA do timestamp GPU (0 = sem dado)
    this._querySamples = 0;  // 2 primeiras amostras = compilação, fora
    this.queryBusy = false;
    this.outTexture = null; this.outW = 0; this.outH = 0;
    this._init();
  }

  /* Cria sobre device/contexto existentes (o apresentador
   * WebGPU do app) ou standalone num canvas. Lança Error pt-BR
   * se WebGPU/shader falhar — chamador declara e cai p/ CPU. */
  GpuRaster.create = async function (opts) {
    opts = opts || {};
    var device = opts.device, context = opts.context, format = opts.format;
    if (!device) {
      var gpu = opts.gpu || (typeof navigator !== 'undefined' && navigator.gpu);
      if (!gpu) throw new Error('navigator.gpu ausente neste navegador');
      var adapter = await gpu.requestAdapter({ powerPreference: 'high-performance' });
      if (!adapter) throw new Error('sem adaptador WebGPU');
      var wantTs = adapter.features && adapter.features.has('timestamp-query');
      device = await adapter.requestDevice({
        requiredFeatures: wantTs ? ['timestamp-query'] : []
      });
      if (opts.canvas) {
        context = opts.canvas.getContext('webgpu');
        if (!context) throw new Error('canvas sem contexto webgpu');
        format = gpu.getPreferredCanvasFormat();
        context.configure({ device: device, format: format, alphaMode: 'opaque' });
      }
    }
    var gr = new GpuRaster(device, context, format);
    await gr._checkShaders();
    return gr;
  };

  GpuRaster.prototype._shader = function (code, label) {
    var mod = this.device.createShaderModule({ code: code, label: label });
    this._modules.push(mod);
    return mod;
  };

  GpuRaster.prototype._init = function () {
    var d = this.device;
    this._modules = [];
    var self = this;
    if (d.lost && d.lost.then) d.lost.then(function () { self.lost = true; });

    this.fbBuffer = d.createBuffer({
      size: FB_BYTES,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
    });
    // Buffers de estado por sistema (tamanhos fixos do contrato;
    // states SNES no máximo 240 linhas).
    function stateBuf(bytes) {
      return d.createBuffer({
        size: bytes,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
      });
    }
    this.snesBuffers = [stateBuf(65536), stateBuf(240 * 544), stateBuf(240 * 512), // oam: teto de versões
                        stateBuf(240 * 128)];
    this.snesUniform = d.createBuffer({
      size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
    // tileline NES (74/linha) e Mega Drive (358/linha): um buffer
    // só, dimensionado pelo maior (MD 240x358 u32 = 343 KiB).
    this.tileBuffers = [stateBuf(240 * 358 * 4)];
    this.tileUniform = d.createBuffer({
      size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
    // Galaga: state do vblank (0x980 B, sobe todo quadro) +
    // gfx estático por jogo (51648 B, só re-sobe quando a
    // geração do misc muda — token do Android/Windows).
    this.galagaBuffers = [stateBuf(0x980), stateBuf(51648)];
    this.galagaUniform = d.createBuffer({
      size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
    this.galagaGfxGen = 0; // geração do gfx já na GPU (0 = nenhuma)
    // Neo Geo: VRAM+paleta por quadro; C-ROM/fix/zoom
    // estáticos por geração, residentes (setStatic recria os
    // buffers no tamanho do jogo e remonta o bind group).
    this.neogeoBuffers = [stateBuf(0x8800 * 2), stateBuf(0x1000 * 4)];
    this.neogeoStaticBuffers = [stateBuf(16), stateBuf(16),
                                stateBuf(16)];
    this.neogeoStaticCaps = [16, 16, 16];
    this.neogeoStaticGen = 0; // 0 = nenhuma geração na GPU
    this.neogeoUniform = d.createBuffer({
      size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
    // Capcom CPS1: gfxram+paleta+objetos por quadro; ROM
    // gráfica estática por geração, residente (setStatic
    // recria o buffer no tamanho do jogo e remonta o bind
    // group); comandos 64 u32 vão direto no uniform.
    this.capcomBuffers = [stateBuf(0x20000 * 2), stateBuf(0xC00 * 4),
                          stateBuf(0x400 * 2)];
    this.capcomStaticBuffers = [stateBuf(16)];
    this.capcomStaticCaps = [16];
    this.capcomStaticGen = 0; // 0 = nenhuma geração na GPU
    this.capcomUniform = d.createBuffer({
      size: 64 * 4,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
    // Konami: estado+scrolls por quadro; ROMs de tiles/sprites
    // estáticas por geração, residentes (setStatic recria os
    // buffers no tamanho do jogo e remonta os bind groups);
    // comandos 64 u32 vão direto no uniform. Um pipeline por
    // família de placa (TMNT1/245/247), como no Windows.
    this.konamiBuffers = [stateBuf(0xBD00), stateBuf(972 * 4)];
    this.konamiStaticBuffers = [stateBuf(16), stateBuf(16)];
    this.konamiStaticCaps = [16, 16];
    this.konamiStaticGen = 0; // 0 = nenhuma geração na GPU
    this.konamiUniform = d.createBuffer({
      size: 64 * 4,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
    // UMK3: índices+paleta+linhas+log por quadro (sem
    // estáticos); misc 64 u32 vai direto no uniform.
    this.umk3Buffers = [stateBuf(254 * 400 * 2),
                        stateBuf(0x8000 * 2),
                        stateBuf(254 * 4 * 4),
                        stateBuf(2048 * 2 * 4)];
    this.umk3Uniform = d.createBuffer({
      size: 64 * 4,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });

    var snesMod = this._shader(SNES_SHADER, 'snes-raster');
    this.snesPipeline = d.createComputePipeline({
      layout: 'auto', compute: { module: snesMod, entryPoint: 'main' }
    });
    this.snesBindGroup = d.createBindGroup({
      layout: this.snesPipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: this.snesBuffers[0] } },
        { binding: 1, resource: { buffer: this.snesBuffers[1] } },
        { binding: 2, resource: { buffer: this.snesBuffers[2] } },
        { binding: 3, resource: { buffer: this.snesBuffers[3] } },
        { binding: 4, resource: { buffer: this.fbBuffer } },
        { binding: 5, resource: { buffer: this.snesUniform } }
      ]
    });

    var tileMod = this._shader(TILELINE_WGSL, 'tileline-raster');
    this.tilePipeline = d.createComputePipeline({
      layout: 'auto', compute: { module: tileMod, entryPoint: 'main' }
    });
    this.tileBindGroup = d.createBindGroup({
      layout: this.tilePipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: this.tileBuffers[0] } },
        { binding: 1, resource: { buffer: this.fbBuffer } },
        { binding: 2, resource: { buffer: this.tileUniform } }
      ]
    });

    var galagaMod = this._shader(GALAGA_WGSL, 'galaga-raster');
    this.galagaPipeline = d.createComputePipeline({
      layout: 'auto', compute: { module: galagaMod, entryPoint: 'main' }
    });
    this.galagaBindGroup = d.createBindGroup({
      layout: this.galagaPipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: this.galagaBuffers[0] } },
        { binding: 1, resource: { buffer: this.galagaBuffers[1] } },
        { binding: 2, resource: { buffer: this.fbBuffer } },
        { binding: 3, resource: { buffer: this.galagaUniform } }
      ]
    });

    var neogeoMod = this._shader(NEOGEO_WGSL, 'neogeo-raster');
    this.neogeoPipeline = d.createComputePipeline({
      layout: 'auto', compute: { module: neogeoMod, entryPoint: 'main' }
    });
    this._neogeoBindGroup();

    var capcomMod = this._shader(CAPCOM_WGSL, 'capcom-raster');
    this.capcomPipeline = d.createComputePipeline({
      layout: 'auto', compute: { module: capcomMod, entryPoint: 'main' }
    });
    this._capcomBindGroup();

    var konamiMods = [
      this._shader(KONAMI_WGSL, 'konami-raster'),
      this._shader(KONAMI245_WGSL, 'konami245-raster'),
      this._shader(KONAMI247_WGSL, 'konami247-raster')
    ];
    this.konamiPipelines = konamiMods.map(function (mod) {
      return d.createComputePipeline({
        layout: 'auto', compute: { module: mod, entryPoint: 'main' }
      });
    });
    this._konamiBindGroups();

    var umk3Mod = this._shader(UMK3_WGSL, 'umk3-raster');
    this.umk3Pipeline = d.createComputePipeline({
      layout: 'auto', compute: { module: umk3Mod, entryPoint: 'main' }
    });
    this.umk3BindGroup = d.createBindGroup({
      layout: this.umk3Pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: this.umk3Buffers[0] } },
        { binding: 1, resource: { buffer: this.umk3Buffers[1] } },
        { binding: 2, resource: { buffer: this.umk3Buffers[2] } },
        { binding: 3, resource: { buffer: this.umk3Buffers[3] } },
        { binding: 4, resource: { buffer: this.fbBuffer } },
        { binding: 5, resource: { buffer: this.umk3Uniform } }
      ]
    });

    // Saturn: snapshots VRAM/CRAM/LUT/FB + linhas (128 u32 x
    // 512) por quadro; misc 64 u32 vai no uniform (só os 4
    // primeiros: width/height/words/fb_len do estado).
    this.saturnBuffers = [stateBuf(512 * 1024), stateBuf(4096),
                          stateBuf(4096), stateBuf(512 * 1024),
                          stateBuf(512 * 128 * 4)];
    this.saturnUniform = d.createBuffer({
      size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
    var saturnMod = this._shader(SATURN_WGSL, 'saturn-raster');
    this.saturnPipeline = d.createComputePipeline({
      layout: 'auto', compute: { module: saturnMod, entryPoint: 'main' }
    });
    this.saturnBindGroup = d.createBindGroup({
      layout: this.saturnPipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: this.saturnBuffers[0] } },
        { binding: 1, resource: { buffer: this.saturnBuffers[1] } },
        { binding: 2, resource: { buffer: this.saturnBuffers[2] } },
        { binding: 3, resource: { buffer: this.saturnBuffers[3] } },
        { binding: 4, resource: { buffer: this.saturnBuffers[4] } },
        { binding: 5, resource: { buffer: this.fbBuffer } },
        { binding: 6, resource: { buffer: this.saturnUniform } }
      ]
    });

    if (this.context && this.format) {
      var presMod = this._shader(PRESENT_WGSL, 'gpu-raster-present');
      this.scalePipeline = d.createComputePipeline({
        layout: 'auto', compute: { module: presMod, entryPoint: 'csMain' }
      });
      this.blitPipeline = d.createRenderPipeline({
        layout: 'auto',
        vertex: { module: presMod, entryPoint: 'vsMain' },
        fragment: {
          module: presMod, entryPoint: 'fsMain',
          targets: [{ format: this.format }]
        },
        primitive: { topology: 'triangle-list' }
      });
      this.presentUniform = d.createBuffer({
        size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
      });
    }

    // Timestamp GPU opcional (ms de render de verdade, amostrado
    // sem sincronizar o laço; sem a feature, renderMs = submit).
    this.querySet = null;
    if (d.features && d.features.has('timestamp-query')) {
      try {
        this.querySet = d.createQuerySet({ type: 'timestamp', count: 2 });
        this.queryBuffer = d.createBuffer({
          size: 16,
          usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC
        });
        this.queryReadBuffer = d.createBuffer({
          size: 16,
          usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST
        });
      } catch (e) { this.querySet = null; }
    }
  };

  GpuRaster.prototype._neogeoBindGroup = function () {
    this.neogeoBindGroup = this.device.createBindGroup({
      layout: this.neogeoPipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: this.neogeoBuffers[0] } },
        { binding: 1, resource: { buffer: this.neogeoBuffers[1] } },
        { binding: 2, resource: { buffer: this.neogeoStaticBuffers[0] } },
        { binding: 3, resource: { buffer: this.neogeoStaticBuffers[1] } },
        { binding: 4, resource: { buffer: this.neogeoStaticBuffers[2] } },
        { binding: 5, resource: { buffer: this.fbBuffer } },
        { binding: 6, resource: { buffer: this.neogeoUniform } }
      ]
    });
  };

  GpuRaster.prototype._capcomBindGroup = function () {
    this.capcomBindGroup = this.device.createBindGroup({
      layout: this.capcomPipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: this.capcomBuffers[0] } },
        { binding: 1, resource: { buffer: this.capcomBuffers[1] } },
        { binding: 2, resource: { buffer: this.capcomBuffers[2] } },
        { binding: 3, resource: { buffer: this.capcomStaticBuffers[0] } },
        { binding: 4, resource: { buffer: this.fbBuffer } },
        { binding: 5, resource: { buffer: this.capcomUniform } }
      ]
    });
  };

  GpuRaster.prototype._konamiBindGroups = function () {
    var self = this;
    this.konamiBindGroups = this.konamiPipelines.map(function (pipeline) {
      return self.device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: self.konamiBuffers[0] } },
          { binding: 1, resource: { buffer: self.konamiBuffers[1] } },
          { binding: 2,
            resource: { buffer: self.konamiStaticBuffers[0] } },
          { binding: 3,
            resource: { buffer: self.konamiStaticBuffers[1] } },
          { binding: 4, resource: { buffer: self.fbBuffer } },
          { binding: 5, resource: { buffer: self.konamiUniform } }
        ]
      });
    });
  };

  /* Buffers estáticos por geração (Neo Geo c_pix/fix/l0;
   * Capcom ROM gráfica; Konami ROMs de tiles/sprites):
   * sobe 1x e fica residente; quadro cuja geração difere é
   * recusado em rasterize (a casca pula declarado até chegar
   * — nunca desenha com ROM de outro jogo/banco). Retorna
   * bytes subidos (0 se a geração já estava na GPU). */
  GpuRaster.prototype.setStatic = function (kind, gen, buffers) {
    var slot = kind === KIND.neogeo
      ? { bufs: this.neogeoStaticBuffers, caps: this.neogeoStaticCaps,
          gen: 'neogeoStaticGen', count: 3,
          rebind: this._neogeoBindGroup }
      : kind === KIND.capcom
      ? { bufs: this.capcomStaticBuffers, caps: this.capcomStaticCaps,
          gen: 'capcomStaticGen', count: 1,
          rebind: this._capcomBindGroup }
      : kind === KIND.konami
      ? { bufs: this.konamiStaticBuffers, caps: this.konamiStaticCaps,
          gen: 'konamiStaticGen', count: 2,
          rebind: this._konamiBindGroups }
      : null;
    if (!slot)
      throw new Error('setStatic: kind sem estáticos (' + kind + ')');
    if (gen && gen === this[slot.gen]) return 0;
    var d = this.device, uploaded = 0, resized = false;
    for (var i = 0; i < slot.count; i++) {
      var data = buffers[i] || new Uint8Array(0);
      var need = Math.max(16, (data.length + 3) & ~3);
      if (need > slot.caps[i]) {
        slot.bufs[i].destroy();
        slot.bufs[i] = d.createBuffer({
          size: need,
          usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
        });
        slot.caps[i] = need;
        resized = true;
      }
      if (data.length) {
        // writeBuffer exige múltiplo de 4: completa com zeros
        // (o shader só lê dentro dos tamanhos do misc/comandos).
        var padded = data.length === need ? data
          : (function () { var b = new Uint8Array(need);
              b.set(data); return b; })();
        d.queue.writeBuffer(slot.bufs[i], 0, padded);
        uploaded += data.length;
      }
    }
    if (resized) slot.rebind.call(this);
    this[slot.gen] = gen;
    return uploaded;
  };

  /* Geração estática já residente p/ o kind (0 = nenhuma). */
  GpuRaster.prototype.staticGenFor = function (kind) {
    if (kind === KIND.neogeo) return this.neogeoStaticGen;
    if (kind === KIND.capcom) return this.capcomStaticGen;
    if (kind === KIND.konami) return this.konamiStaticGen;
    return 0;
  };

  GpuRaster.prototype._checkShaders = async function () {
    for (var i = 0; i < this._modules.length; i++) {
      var mod = this._modules[i];
      if (!mod.getCompilationInfo) continue;
      var info = await mod.getCompilationInfo();
      var errors = info.messages.filter(function (m) { return m.type === 'error'; });
      if (errors.length)
        throw new Error('shader WGSL do raster GPU não compilou: ' +
          errors[0].message);
    }
  };

  /* Sobe o estado e dispara o compute do raster (sem apresentar).
   * Retorna {renderMs, renderKind, uploadBytes}: renderMs é o
   * timestamp GPU amostrado (EMA) quando disponível, senão o
   * tempo de CPU do upload+submit — nomeado em renderKind p/ o
   * overlay não vender submit como tempo de GPU. */
  GpuRaster.prototype.rasterize = function (state) {
    if (this.lost) throw new Error('dispositivo WebGPU perdido');
    var d = this.device;
    var t0 = performance.now();
    var uploads = [], pipeline, bindGroup, gx, gy, uploadBytes = 0;
    if (state.kind === KIND.snes) {
      var buffers = this.snesBuffers; pipeline = this.snesPipeline;
      bindGroup = this.snesBindGroup; gx = 4;
      gy = Math.ceil(state.height / 4);
      d.queue.writeBuffer(this.snesUniform, 0,
        new Uint32Array([state.height, 0, 0, 0]));
      for (var bi = 0; bi < buffers.length; bi++)
        uploads.push([buffers[bi], state.buffers[bi]]);
    } else if (state.kind === KIND.nes || state.kind === KIND.megadrive) {
      // tileline: system 0=NES (74/linha), 1=Mega Drive (358/linha,
      // largura 256 H32 ou 320 H40, altura 224/240 do core).
      var layout = STATE_LAYOUT[state.kind];
      pipeline = this.tilePipeline;
      bindGroup = this.tileBindGroup;
      gx = Math.ceil(state.width / 64);
      gy = Math.ceil(state.height / 4);
      d.queue.writeBuffer(this.tileUniform, 0, new Uint32Array([
        state.kind === KIND.megadrive ? 1 : 0,
        layout.wordsPerLine, state.width, state.height]));
      uploads.push([this.tileBuffers[0], state.buffers[0]]);
    } else if (state.kind === KIND.galaga) {
      // misc: [star_ctl, scroll, flip, star_count, geração gfx]
      var misc = new DataView(state.buffers[2].buffer,
        state.buffers[2].byteOffset, 20);
      var gfxGen = misc.getUint32(16, true);
      pipeline = this.galagaPipeline;
      bindGroup = this.galagaBindGroup;
      gx = 14; gy = 18; // 16x16 cobre 224x288 (igual ao .comp)
      d.queue.writeBuffer(this.galagaUniform, 0, new Uint32Array([
        misc.getUint32(0, true), misc.getUint32(4, true),
        misc.getUint32(8, true), misc.getUint32(12, true)]));
      uploads.push([this.galagaBuffers[0], state.buffers[0]]);
      // Gfx estático: só re-sobe se a geração mudou (outro jogo)
      // ou nunca subiu; geração 0 (core velho) sobe sempre.
      if (gfxGen === 0 || gfxGen !== this.galagaGfxGen) {
        uploads.push([this.galagaBuffers[1], state.buffers[1]]);
        this.galagaGfxGen = gfxGen;
      }
    } else if (state.kind === KIND.neogeo) {
      // misc: [anim, c_len, fix_len, has_l0, geração, ...]
      var nmisc = new DataView(state.buffers[2].buffer,
        state.buffers[2].byteOffset, 32);
      var gen = nmisc.getUint32(16, true);
      if (!gen || gen !== this.neogeoStaticGen) {
        var err = new Error('raster GPU Neo Geo: ROM gráfica ' +
          'da geração ' + gen + ' ainda não chegou à GPU ' +
          '(residente: ' + this.neogeoStaticGen + ')');
        err.code = 'static-pending';
        throw err;
      }
      pipeline = this.neogeoPipeline;
      bindGroup = this.neogeoBindGroup;
      gx = 5; gy = 56; // 64x4 cobre 320x224 (igual ao Android)
      d.queue.writeBuffer(this.neogeoUniform, 0, new Uint32Array([
        nmisc.getUint32(0, true), nmisc.getUint32(4, true),
        nmisc.getUint32(8, true), nmisc.getUint32(12, true)]));
      uploads.push([this.neogeoBuffers[0], state.buffers[0]]);
      uploads.push([this.neogeoBuffers[1], state.buffers[1]]);
    } else if (state.kind === KIND.capcom) {
      // comandos: 64 u32 (palavra 60 = geração estática)
      var cmd = new DataView(state.buffers[3].buffer,
        state.buffers[3].byteOffset, 64 * 4);
      var cgen = cmd.getUint32(60 * 4, true);
      if (!cgen || cgen !== this.capcomStaticGen) {
        var cerr = new Error('raster GPU Capcom CPS1: ROM ' +
          'gráfica da geração ' + cgen + ' ainda não chegou à ' +
          'GPU (residente: ' + this.capcomStaticGen + ')');
        cerr.code = 'static-pending';
        throw cerr;
      }
      pipeline = this.capcomPipeline;
      bindGroup = this.capcomBindGroup;
      gx = 6; gy = 56; // 64x4 cobre 384x224 nativo (Android)
      d.queue.writeBuffer(this.capcomUniform, 0, state.buffers[3]);
      uploads.push([this.capcomBuffers[0], state.buffers[0]]);
      uploads.push([this.capcomBuffers[1], state.buffers[1]]);
      uploads.push([this.capcomBuffers[2], state.buffers[2]]);
    } else if (state.kind === KIND.konami) {
      // comandos: 64 u32 (palavra 12 = board, 60 = geração)
      var kcmd = new DataView(state.buffers[2].buffer,
        state.buffers[2].byteOffset, 64 * 4);
      var kgen = kcmd.getUint32(60 * 4, true);
      if (!kgen || kgen !== this.konamiStaticGen) {
        var kerr = new Error('raster GPU Konami: ROMs gráficas ' +
          'da geração ' + kgen + ' ainda não chegaram à ' +
          'GPU (residente: ' + this.konamiStaticGen + ')');
        kerr.code = 'static-pending';
        throw kerr;
      }
      // board: 0 TMNT1, 1 TMNT2, 2 Sunset (245), 3 X-Men (247)
      var board = kcmd.getUint32(12 * 4, true);
      var family = board === 3 ? 2 : board === 0 ? 0 : 1;
      pipeline = this.konamiPipelines[family];
      bindGroup = this.konamiBindGroups[family];
      gx = 20; gy = 14; // 16x16 cobre 320x224 (igual ao .comp)
      d.queue.writeBuffer(this.konamiUniform, 0, state.buffers[2]);
      uploads.push([this.konamiBuffers[0], state.buffers[0]]);
      uploads.push([this.konamiBuffers[1], state.buffers[1]]);
    } else if (state.kind === KIND.umk3) {
      // misc/comandos 64 u32 no uniform (frame_w/h, log de
      // paleta + contadores); índices/paleta/linhas/log sobem
      // todo quadro (VRAM/paleta mudam sempre, sem estático).
      pipeline = this.umk3Pipeline;
      bindGroup = this.umk3BindGroup;
      gx = 25; gy = 16; // 16x16 cobre 400x254
      d.queue.writeBuffer(this.umk3Uniform, 0, state.buffers[4]);
      uploads.push([this.umk3Buffers[0], state.buffers[0]]);
      uploads.push([this.umk3Buffers[1], state.buffers[1]]);
      uploads.push([this.umk3Buffers[2], state.buffers[2]]);
      uploads.push([this.umk3Buffers[3], state.buffers[3]]);
    } else if (state.kind === KIND.saturn) {
      // misc: [width, height, words/linha, fb_len, frame, ...]
      pipeline = this.saturnPipeline;
      bindGroup = this.saturnBindGroup;
      gx = Math.ceil(state.width / 64);
      gy = Math.ceil(state.height / 4);
      var smisc = new DataView(state.buffers[5].buffer,
        state.buffers[5].byteOffset, 16);
      d.queue.writeBuffer(this.saturnUniform, 0, new Uint32Array([
        state.width, state.height,
        smisc.getUint32(8, true) || 128,
        smisc.getUint32(12, true)]));
      for (var si = 0; si < 5; si++)
        uploads.push([this.saturnBuffers[si], state.buffers[si]]);
    } else {
      throw new Error('raster GPU: sistema sem suporte (kind ' +
        state.kind + ')');
    }
    for (var i = 0; i < uploads.length; i++) {
      // AllowSharedBufferSource: view sobre o SAB entra direto.
      d.queue.writeBuffer(uploads[i][0], 0, uploads[i][1]);
      uploadBytes += uploads[i][1].byteLength;
    }
    var enc = d.createCommandEncoder();
    var passOpts = {};
    var useQuery = this.querySet && !this.queryBusy;
    if (useQuery) {
      passOpts.timestampWrites = {
        querySet: this.querySet,
        beginningOfPassWriteIndex: 0,
        endOfPassWriteIndex: 1
      };
    }
    var pass = enc.beginComputePass(passOpts);
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, bindGroup);
    pass.dispatchWorkgroups(gx, gy);
    pass.end();
    if (useQuery) {
      enc.resolveQuerySet(this.querySet, 0, 2, this.queryBuffer, 0);
      enc.copyBufferToBuffer(this.queryBuffer, 0,
        this.queryReadBuffer, 0, 16);
    }
    d.queue.submit([enc.finish()]);
    if (useQuery) this._readQuery();
    var submitMs = performance.now() - t0;
    return {
      renderMs: this.gpuMs > 0 ? this.gpuMs : submitMs,
      renderKind: this.gpuMs > 0 ? 'GPU timestamp' : 'submit CPU',
      submitMs: submitMs,
      uploadBytes: uploadBytes
    };
  };

  GpuRaster.prototype._readQuery = function () {
    var self = this;
    this.queryBusy = true;
    this.queryReadBuffer.mapAsync(GPUMapMode.READ).then(function () {
      var v = new BigUint64Array(self.queryReadBuffer.getMappedRange());
      var ns = Number(v[1] - v[0]);
      self.queryReadBuffer.unmap();
      self.queryBusy = false;
      if (ns > 0 && ++self._querySamples > 2) {
        var ms = ns / 1e6;
        self.gpuMs = self.gpuMs > 0 ? self.gpuMs * 0.88 + ms * 0.12 : ms;
      }
    }).catch(function () { self.queryBusy = false; });
  };

  GpuRaster.prototype._ensureOutTexture = function (w, h) {
    if (this.outTexture && this.outW === w && this.outH === h) return;
    if (this.outTexture) this.outTexture.destroy();
    this.outTexture = this.device.createTexture({
      size: [w, h], format: 'rgba8unorm',
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING
    });
    this.outW = w; this.outH = h;
    this.scaleBindGroup = this.device.createBindGroup({
      layout: this.scalePipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: this.fbBuffer } },
        { binding: 1, resource: this.outTexture.createView() },
        { binding: 2, resource: { buffer: this.presentUniform } }
      ]
    });
    this.blitBindGroup = this.device.createBindGroup({
      layout: this.blitPipeline.getBindGroupLayout(0),
      entries: [{ binding: 0, resource: this.outTexture.createView() }]
    });
  };

  /* Raster + apresentação num submit só (escala nearest + blit).
   * opts: {dstW, dstH, stretch, rect?} — rect no formato do
   * PS.viewportRect; sem rect, calcula daqui (original/esticado).
   * Retorna {renderMs, renderKind, apresMs, uploadBytes}. */
  GpuRaster.prototype.present = function (state, opts) {
    if (!this.context) throw new Error('GpuRaster sem canvas/contexto');
    opts = opts || {};
    var dstW = Math.max(1, opts.dstW | 0);
    var dstH = Math.max(1, opts.dstH | 0);
    var r = this.rasterize(state);
    var t0 = performance.now();
    var rect = opts.rect ||
      viewportRect(state.width, state.height, dstW, dstH, !!opts.stretch);
    if (this.context.canvas &&
        (this.context.canvas.width !== dstW ||
         this.context.canvas.height !== dstH)) {
      this.context.canvas.width = dstW;
      this.context.canvas.height = dstH;
    }
    this._ensureOutTexture(dstW, dstH);
    this.device.queue.writeBuffer(this.presentUniform, 0, new Uint32Array([
      state.width, state.height, dstW, dstH,
      rect.x, rect.y, rect.w, rect.h
    ]));
    var enc = this.device.createCommandEncoder();
    var pass = enc.beginComputePass();
    pass.setPipeline(this.scalePipeline);
    pass.setBindGroup(0, this.scaleBindGroup);
    pass.dispatchWorkgroups(Math.ceil(dstW / 8), Math.ceil(dstH / 8));
    pass.end();
    var view = this.context.getCurrentTexture().createView();
    var rpass = enc.beginRenderPass({
      colorAttachments: [{
        view: view, loadOp: 'clear', storeOp: 'store',
        clearValue: { r: 0, g: 0, b: 0, a: 1 }
      }]
    });
    rpass.setPipeline(this.blitPipeline);
    rpass.setBindGroup(0, this.blitBindGroup);
    rpass.draw(3);
    rpass.end();
    this.device.queue.submit([enc.finish()]);
    r.apresMs = performance.now() - t0;
    return r;
  };

  /* Só p/ prova/teste: lê o fb rasterizado (256 x height u32
   * RGBA8888 little-endian). No caminho normal NÃO usar —
   * readback sincroniza e mata o ganho. */
  /* readback(width, height); forma antiga readback(height) =
   * largura 256 (SNES/NES). */
  GpuRaster.prototype.readback = async function (width, height) {
    if (height === undefined) { height = width; width = 256; }
    var bytes = width * height * 4;
    var staging = this.device.createBuffer({
      size: bytes,
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST
    });
    var enc = this.device.createCommandEncoder();
    enc.copyBufferToBuffer(this.fbBuffer, 0, staging, 0, bytes);
    this.device.queue.submit([enc.finish()]);
    await staging.mapAsync(GPUMapMode.READ);
    var out = new Uint32Array(staging.getMappedRange()).slice();
    staging.unmap();
    staging.destroy();
    return out;
  };

  /* Raster GPU apresentando fora do WebGPU (WebGL1/2, Canvas2D):
   * rasteriza na GPU e lê o fb de volta p/ a CPU apresentar.
   * O readback sincroniza (espera a GPU) — custo medido à parte
   * e declarado no overlay, nunca escondido no render. Async:
   * quem chama não pode bloquear o pacing esperando isto todo
   * quadro sem medir; se readbackMs estourar o orçamento, o
   * overlay mostra e o usuário volta p/ apresentação WebGPU ou
   * raster CPU no F9/Shift+F9. */
  GpuRaster.prototype.rasterizeToCpu = async function (state) {
    var r = this.rasterize(state);
    var t0 = performance.now();
    var fb32 = await this.readback(state.width, state.height);
    var readbackMs = performance.now() - t0;
    return {
      fb: new Uint8Array(fb32.buffer, fb32.byteOffset, fb32.byteLength),
      width: state.width, height: state.height,
      renderMs: r.renderMs, renderKind: r.renderKind,
      readbackMs: readbackMs, uploadBytes: r.uploadBytes
    };
  };

  GpuRaster.prototype.destroy = function () {
    var bufs = [this.fbBuffer, this.snesUniform, this.tileUniform,
      this.galagaUniform, this.neogeoUniform, this.capcomUniform,
      this.konamiUniform, this.umk3Uniform, this.saturnUniform,
      this.presentUniform, this.queryBuffer, this.queryReadBuffer]
      .concat(this.snesBuffers || [], this.tileBuffers || [],
              this.galagaBuffers || [], this.neogeoBuffers || [],
              this.neogeoStaticBuffers || [],
              this.capcomBuffers || [],
              this.capcomStaticBuffers || [],
              this.konamiBuffers || [],
              this.konamiStaticBuffers || [],
              this.umk3Buffers || [], this.saturnBuffers || []);
    for (var i = 0; i < bufs.length; i++)
      if (bufs[i]) bufs[i].destroy();
    if (this.outTexture) this.outTexture.destroy();
    if (this.querySet) this.querySet.destroy();
  };

  var api = {
    KIND: KIND, KIND_NAME: KIND_NAME, STATE_LAYOUT: STATE_LAYOUT,
    RASTER_READY: RASTER_READY, RASTER_QUEUE: RASTER_QUEUE,
    readyText: readyText, queueText: queueText,
    pendingReason: pendingReason, coreRefusedReason: coreRefusedReason,
    supportsKind: supportsKind, stateBytes: stateBytes,
    readStateFromWasm: readStateFromWasm,
    readStaticFromWasm: readStaticFromWasm,
    staticGenOf: staticGenOf,
    packState: packState, unpackState: unpackState,
    PRESENTER_CYCLE: PRESENTER_CYCLE,
    rasterAvailability: rasterAvailability, initialAxes: initialAxes,
    toggleRaster: toggleRaster, cyclePresenter: cyclePresenter,
    rasterLabel: rasterLabel, presenterLabel: presenterLabel,
    axesLabels: axesLabels, needsReadback: needsReadback,
    overlayText: overlayText, fmtMs: fmtMs,
    viewportRect: viewportRect,
    GpuRaster: GpuRaster,
    SNES_WGSL: SNES_SHADER, TILELINE_WGSL: TILELINE_WGSL,
    GALAGA_WGSL: GALAGA_WGSL, NEOGEO_WGSL: NEOGEO_WGSL,
    CAPCOM_WGSL: CAPCOM_WGSL,
    KONAMI_WGSL: KONAMI_WGSL, KONAMI245_WGSL: KONAMI245_WGSL,
    KONAMI247_WGSL: KONAMI247_WGSL,
    UMK3_WGSL: UMK3_WGSL, SATURN_WGSL: SATURN_WGSL,
    PRESENT_WGSL: PRESENT_WGSL
  };
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  global.GpuRaster = api;
})(typeof self !== 'undefined' ? self : this);
