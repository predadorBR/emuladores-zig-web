/* Emuladores Zig — modo do overlay da casca web (F8 / botão).
 *
 * Ciclo: completo -> resumido -> oculto -> completo.
 * Semântica (clara, é o contrato da UI):
 *   completo: overlay inteiro (eixos F9/Shift+F9, emu+render+apres,
 *             fps/display, thread, áudio…) + barra de status.
 *   resumido: overlay de UMA linha, só o ms resumido
 *             (fps · emu + render + apres = total) + barra de
 *             status continua visível.
 *   oculto:   some o overlay de ms E a barra de status.
 * Em TODOS os modos permanecem: os avisos críticos (erro/aviso/
 * DESYNC/demo sem core — no completo/resumido eles estão na barra
 * de status; no oculto, num banner próprio sobre o jogo) e o
 * overlay vertical de jogadores do netplay (latência por jogador),
 * que este módulo nem toca. Ocultar é só tirar ms/status da frente
 * do jogo, nunca esconder problema nem quem está na sala.
 *
 * A preferência persiste em localStorage (chave STORAGE_KEY);
 * valor inválido/ausente/storage indisponível cai em 'completo'.
 *
 * Lógica pura, testável no Node (tests/overlay-mode.test.js);
 * a fiação (F8, botão, banner) mora no app.js.
 */
(function (global) {
  'use strict';

  var MODES = ['completo', 'resumido', 'oculto'];
  var STORAGE_KEY = 'emu-zig-overlay-mode';

  function normalize(mode) {
    return MODES.indexOf(mode) >= 0 ? mode : 'completo';
  }

  function nextMode(mode) {
    return MODES[(MODES.indexOf(normalize(mode)) + 1) % MODES.length];
  }

  function buttonLabel(mode) {
    return 'F8 · Overlay ' + normalize(mode);
  }

  /* O que cada modo mostra. critical/netplayPlayers são sempre
     true de propósito: nenhum modo os esconde. */
  function visibility(mode) {
    var m = normalize(mode);
    return {
      overlayMs: m !== 'oculto',
      summaryOnly: m === 'resumido',
      statusbar: m !== 'oculto',
      critical: true,
      netplayPlayers: true
    };
  }

  function storageOrDefault(storage) {
    if (storage) return storage;
    try { return global.localStorage || null; } catch (e) { return null; }
  }

  function load(storage) {
    var s = storageOrDefault(storage);
    if (!s) return 'completo';
    try { return normalize(s.getItem(STORAGE_KEY)); }
    catch (e) { return 'completo'; }
  }

  function save(mode, storage) {
    var s = storageOrDefault(storage);
    if (!s) return false;
    try { s.setItem(STORAGE_KEY, normalize(mode)); return true; }
    catch (e) { return false; }
  }

  function fmt(value, digits) {
    var n = (typeof value === 'number' && isFinite(value)) ? value : 0;
    return n.toFixed(digits).replace('.', ',');
  }

  /* Linha única do modo resumido: só fps + ms, nada de eixos/
     thread/áudio. PAUSADO entra porque é estado do jogo, não
     diagnóstico — sem ele o resumido pareceria travado. */
  function summaryText(o) {
    o = o || {};
    var total = (o.emuMs || 0) + (o.renderMs || 0) + (o.apresMs || 0);
    return fmt(o.gameFps, 1) + ' fps · emu ' + fmt(o.emuMs, 2) +
      ' + render ' + fmt(o.renderMs, 2) +
      ' + apres ' + fmt(o.apresMs, 2) +
      ' = ' + fmt(total, 2) + ' ms' +
      (o.paused ? ' · PAUSADO' : '');
  }

  /* Aviso crítico = o que o jogador precisa ver mesmo com o
     overlay oculto: erro, aviso declarado, DESYNC, demo sem core,
     catálogo/servidor inacessível, recusa que bloqueia o jogo.
     Status de rotina (rodando, apresentação, proporção, baixando…)
     NÃO é crítico e some junto com a barra no modo oculto. */
  var CRITICAL_PATTERNS = [
    /^\s*erro\b/i,
    /^\s*aviso:/i,
    /\bDESYNC\b|dessincron/i,
    /DEMONSTRAÇÃO \(sem core wasm\)|nenhum jogo está rodando/i,
    /catálogo indisponível|não consegui|P2P falhou/i,
    /não está no core web|não tem netplay|sala UDP puro não aceita/i
  ];

  function isCriticalStatus(text) {
    if (typeof text !== 'string' || !text) return false;
    return CRITICAL_PATTERNS.some(function (re) { return re.test(text); });
  }

  var api = {
    MODES: MODES,
    STORAGE_KEY: STORAGE_KEY,
    normalize: normalize,
    nextMode: nextMode,
    buttonLabel: buttonLabel,
    visibility: visibility,
    load: load,
    save: save,
    summaryText: summaryText,
    isCriticalStatus: isCriticalStatus
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  global.OverlayMode = api;
})(typeof window !== 'undefined' ? window : globalThis);
