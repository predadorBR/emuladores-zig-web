/* Emuladores Zig — pacing de quadros da casca web.
 *
 * Quem define a velocidade do jogo é o refresh do SISTEMA emulado
 * (SNES NTSC = 60,0988 Hz, NES PAL = 50,0070 Hz, NeoGeo = 59,1856 Hz…),
 * nunca o refresh do display. requestAnimationFrame só agenda e
 * apresenta: numa TV/monitor de 120 Hz ou 144 Hz ele chama 120/144
 * vezes por segundo, e este pacer libera ~60 quadros emulados por
 * segundo (0 na maioria das chamadas extras, 1 quando o deadline do
 * próximo quadro do console vence). Sem isto, o caminho single-thread
 * rodava 1 quadro por rAF e o jogo ia a 120 fps numa TV 120 Hz —
 * inclusive o áudio, produzido por quadro emulado, dobrava junto.
 *
 * Modelo: acumulador por deadline (mesmo desenho do FramePacer do
 * desktop, src/platform/pacing.zig).
 *  - cada quadro emulado tem horário-alvo; os deadlines avançam de
 *    exatamente 1 período (1000/refresh_hz) por quadro, sem deriva;
 *  - advance(now) devolve quantos quadros estão vencidos agora;
 *  - catch-up limitado e declarado: no máximo MAX_CATCH_UP (3)
 *    quadros por chamada. Atraso maior (aba escondida, engasgo,
 *    máquina lenta) descarta a dívida excedente e ressincroniza o
 *    deadline — o jogo desacelera por um instante em vez de entrar
 *    em rajada (spiral of death) ou pular quadros emulados em
 *    silêncio. O total descartado fica em totalDropped e vai para o
 *    overlay; nenhum quadro emulado é "pulado" sem contar.
 *  - quadros de catch-up são emulados de verdade (áudio incluído,
 *    produzido 1x por quadro emulado); só o último é apresentado,
 *    porque os intermediários já nasceram atrasados para a tela.
 *    Isso é apresentação do quadro mais novo, não frame skip do
 *    emulador: estado, som e determinismo avançam quadro a quadro.
 *
 * Taxa por sistema: a fonte da verdade é o core, via
 * emu_target_fps() (= frame_info.refresh_hz da machine), que já
 * reflete NTSC/PAL onde o core detecta região (NES, Mega Drive e
 * PS1 hoje; Konami por placa). SYSTEM_RATES_HZ abaixo é só o
 * fallback p/ core antigo sem o export — valores inventariados das
 * machines em src/systems/*\/machine.zig. Limite conhecido: o core
 * SNES declara 60,0988 Hz fixo mesmo p/ cartucho PAL (312 linhas);
 * corrigir é no core (vtable_storage, como o NES faz), a casca
 * segue a taxa que o core reporta e não adivinha região pela ROM.
 *
 * Lógica pura, sem DOM: navegador (global Pacing, script clássico
 * antes do app.js; importScripts no worker.js) e Node
 * (module.exports) p/ web/tests/pacing.test.js.
 */
(function (global) {
  'use strict';

  /* Catch-up máximo por chamada (rAF no single-thread, timer no
     worker). 3 quadros ≈ 50 ms de atraso absorvido; além disso a
     dívida é descartada e contada (ver cabeçalho). */
  var MAX_CATCH_UP = 3;

  /* Fallback NTSC/placa por sistema (Hz), inventário das machines:
       nes       60,0988  (PAL 50,0070 — core reporta pela ROM)
       snes      60,0988  (core fixo hoje, mesmo PAL — ver acima)
       megadrive 59,9227  (PAL 49,7015 — core reporta pela ROM)
       ps1       59,9401  (PAL 49,7612 — core reporta pelo GPU)
       n64       60,0     saturn 59,94     psp 59,9401
       neogeo    59,1856  capcom 59,63
       konami    59,1856  (TMNT1 6MHz/(384*264); demais 15625/264
       = 59,1667 — core reporta por placa, fallback é o TMNT1)
       galaga    60,6061  (6144000/(384*264))
       umk3      54,7068  (6250000/(289*506*0,78125))
       ps2       59,9401                                        */
  var SYSTEM_RATES_HZ = {
    nes: 60.0988,
    snes: 60.0988,
    megadrive: 59.9227,
    ps1: 59.9401,
    n64: 60.0,
    saturn: 59.94,
    psp: 59.9401,
    neogeo: 59.1856,
    capcom: 59.63,
    konami: 59.1856,
    galaga: 60.6061,
    umk3: 54.7068,
    ps2: 59.9401,
    nds: 59.8261
  };

  function validRate(hz) {
    return typeof hz === 'number' && isFinite(hz) && hz >= 10 && hz <= 240;
  }

  /* Taxa efetiva: a do core quando válida (traz NTSC/PAL/placa),
     senão a tabela do sistema, senão 60. */
  function rateFor(system, coreHz) {
    if (validRate(coreHz)) return coreHz;
    if (system && validRate(SYSTEM_RATES_HZ[system])) {
      return SYSTEM_RATES_HZ[system];
    }
    return 60;
  }

  function createPacer(options) {
    var opts = options || {};
    var maxCatchUp = (typeof opts.maxCatchUp === 'number' && opts.maxCatchUp >= 1)
      ? Math.floor(opts.maxCatchUp) : MAX_CATCH_UP;
    var rateHz = rateFor(opts.system, opts.rateHz);
    var nextDeadlineMs = null; // horário-alvo do próximo quadro
    var totalFrames = 0;       // quadros liberados p/ emular
    var totalDropped = 0;      // dívida descartada além do catch-up
    var preserveDebt = !!opts.preserveDebt; // netplay: nunca descartar

    function periodMs() { return 1000 / rateHz; }

    return {
      rateHz: function () { return rateHz; },
      periodMs: periodMs,
      maxCatchUp: function () { return maxCatchUp; },
      totalFrames: function () { return totalFrames; },
      totalDropped: function () { return totalDropped; },
      preserveDebt: function () { return preserveDebt; },
      setPreserveDebt: function (on) { preserveDebt = !!on; return preserveDebt; },

      /* Troca de taxa (abrir jogo, NTSC<->PAL no meio, placa):
         preserva a fração do período que faltava, p/ não dar
         salto nem repetir quadro na troca. */
      setRate: function (hz, nowMs) {
        var next = rateFor(null, hz);
        if (Math.abs(next - rateHz) < 1e-9) return rateHz;
        if (nextDeadlineMs !== null && typeof nowMs === 'number') {
          var remaining = nextDeadlineMs - nowMs;
          var fraction = remaining / periodMs();
          if (fraction < 0) fraction = 0;
          if (fraction > 1) fraction = 1;
          rateHz = next;
          nextDeadlineMs = nowMs + fraction * periodMs();
        } else {
          rateHz = next;
        }
        return rateHz;
      },

      /* Esquece a base de tempo (abrir jogo, retomar de pausa,
         aba voltou a ficar visível): o próximo advance libera
         1 quadro na hora, sem dívida do tempo parado. Os totais
         só zeram com reset(true) (jogo novo). */
      reset: function (clearTotals) {
        nextDeadlineMs = null;
        if (clearTotals) { totalFrames = 0; totalDropped = 0; }
      },

      /* Quantos quadros emular agora. Retorna
         {frames, droppedNow, nextInMs}: frames em 0..maxCatchUp;
         nextInMs = ms até o próximo deadline (p/ o timer do
         worker; no rAF é só informativo). */
      advance: function (nowMs) {
        var period = periodMs();
        if (nextDeadlineMs === null) {
          nextDeadlineMs = nowMs + period;
          totalFrames += 1;
          return { frames: 1, droppedNow: 0, nextInMs: period };
        }
        if (nowMs < nextDeadlineMs - period) {
          // Relógio andou p/ trás (troca de base): ressincroniza.
          nextDeadlineMs = nowMs + period;
          return { frames: 0, droppedNow: 0, nextInMs: period };
        }
        if (nowMs < nextDeadlineMs) {
          return { frames: 0, droppedNow: 0, nextInMs: nextDeadlineMs - nowMs };
        }
        var due = Math.floor((nowMs - nextDeadlineMs) / period) + 1;
        var droppedNow = 0;
        var frames = due;
        if (due > maxCatchUp && preserveDebt) {
          /* Netplay/lockstep: descartar dívida faz a aba lenta
             (timer estrangulado sem foco) ficar lenta p/ sempre e
             o peer só acumular stalls. Preserva o restante: roda
             maxCatchUp agora e o chamador agenda já o próximo lote
             (nextInMs=0), recuperando 60 fps sem pular quadro. */
          frames = maxCatchUp;
          nextDeadlineMs += frames * period;
        } else if (due > maxCatchUp) {
          frames = maxCatchUp;
          droppedNow = due - maxCatchUp;
          totalDropped += droppedNow;
          // Ressincroniza: próximo deadline parte de agora, sem
          // perseguir o atraso velho em rajada.
          nextDeadlineMs = nowMs + period;
        } else {
          nextDeadlineMs += due * period;
        }
        totalFrames += frames;
        return {
          frames: frames,
          droppedNow: droppedNow,
          nextInMs: Math.max(0, nextDeadlineMs - nowMs)
        };
      },

      /* Ms até o próximo deadline sem consumir nada (timer do
         worker depois de rodar os quadros vencidos). */
      nextInMs: function (nowMs) {
        if (nextDeadlineMs === null) return 0;
        return Math.max(0, nextDeadlineMs - nowMs);
      }
    };
  }

  /* Hz de display a partir do intervalo entre rAFs, com snap p/
     taxas comuns quando a medição está perto (o rAF de uma TV
     120 Hz mede ~119,88–120,00; o overlay mostra 120). Fora do
     snap, mostra o medido arredondado — nunca inventa. */
  var COMMON_DISPLAY_HZ = [50, 60, 75, 90, 100, 120, 144, 165, 180, 240];
  function snapDisplayHz(measuredHz) {
    if (!validRate(measuredHz)) return 0;
    for (var i = 0; i < COMMON_DISPLAY_HZ.length; i++) {
      if (Math.abs(measuredHz - COMMON_DISPLAY_HZ[i]) <= 1.5) {
        return COMMON_DISPLAY_HZ[i];
      }
    }
    return Math.round(measuredHz);
  }

  /* Simulação determinística p/ prova/teste: rAF perfeito a
     displayHz por `seconds`, pacer na taxa do sistema. Devolve
     contagens p/ conferir ~60 quadros/s em qualquer display e o
     áudio (amostras = quadros emulados x amostras/quadro, nunca
     x chamadas de rAF). */
  function simulateRaf(options) {
    var opts = options || {};
    var displayHz = opts.displayHz || 60;
    var seconds = opts.seconds || 10;
    var samplesPerFrame = opts.samplesPerFrame || 0;
    var pacer = createPacer({
      system: opts.system, rateHz: opts.rateHz,
      maxCatchUp: opts.maxCatchUp
    });
    var rafCalls = Math.round(displayHz * seconds);
    var presented = 0;
    var maxFramesInOneRaf = 0;
    for (var i = 0; i < rafCalls; i++) {
      var nowMs = i * 1000 / displayHz;
      var adv = pacer.advance(nowMs);
      if (adv.frames > 0) presented += 1; // apresenta só o mais novo
      if (adv.frames > maxFramesInOneRaf) maxFramesInOneRaf = adv.frames;
    }
    var emulated = pacer.totalFrames();
    return {
      displayHz: displayHz,
      rateHz: pacer.rateHz(),
      seconds: seconds,
      rafCalls: rafCalls,
      emulatedFrames: emulated,
      presentedFrames: presented,
      droppedFrames: pacer.totalDropped(),
      maxFramesInOneRaf: maxFramesInOneRaf,
      emulatedFps: emulated / seconds,
      audioSamples: emulated * samplesPerFrame,
      audioSamplesPerSecond: emulated * samplesPerFrame / seconds
    };
  }

  /* pt-BR: 60,0988 -> "60,10" (2 casas) / "60,1" (1 casa). */
  function formatHz(hz, digits) {
    if (!validRate(hz)) return '—';
    var d = (typeof digits === 'number') ? digits : 2;
    return hz.toFixed(d).replace('.', ',');
  }

  var api = {
    MAX_CATCH_UP: MAX_CATCH_UP,
    SYSTEM_RATES_HZ: SYSTEM_RATES_HZ,
    validRate: validRate,
    rateFor: rateFor,
    createPacer: createPacer,
    snapDisplayHz: snapDisplayHz,
    simulateRaf: simulateRaf,
    formatHz: formatHz
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  global.Pacing = api;
})(typeof window !== 'undefined' ? window : globalThis);
