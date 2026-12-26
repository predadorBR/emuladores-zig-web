/* Emuladores Zig — AudioWorklet (casca web).
 *
 * Dois modos, escolhidos por processorOptions:
 *  1. SAB (preferido, exige crossOriginIsolated): lê o ring de áudio que o
 *     worker de emulação escreve no SharedArrayBuffer. Layout = contrato com
 *     worker.js/app.js: cabeçalho Int32 em 0 ([5]=audioWriteFrames monotônico,
 *     [8]=taxa do core), ring Float32 estéreo intercalado em audioOffset,
 *     audioFrames quadros (potência de 2).
 *  2. Mensagens (fallback sem SAB): app.js posta {type:'chunk', samples}
 *     com Float32Array estéreo intercalado transferido; aqui é uma fila.
 *     A TAXA DO CORE tem que vir junto: app.js posta {type:'rate', coreRate}
 *     antes do primeiro chunk de cada taxa (pushChunk). Sem isso o worklet
 *     assume 48000 Hz e, num core de 32040 Hz (SNES), consome 48000
 *     quadros-do-core/s recebendo ~31947/s: underrun de ~16053 amostras/s
 *     (print do Abner, 2026-12-25) com o jogo a 60 fps certinhos.
 *
 * Reamostragem linear simples taxa-do-core -> taxa do AudioContext
 * (sampleRate global do worklet; o contexto é criado sem sampleRate
 * forçado, então é a taxa do aparelho, ex. 48000).
 *
 * Buffer alvo ~50 ms (3 quadros de vídeo) nos dois modos:
 *  - pré-buffer: só começa a tocar com a fila no alvo; o silêncio
 *    da partida (e do reset ao trocar de jogo) NÃO é underrun, mas
 *    o de um rebuffer depois de já ter tocado conta — senão um
 *    desencontro permanente de taxa viraria silêncios periódicos
 *    invisíveis no contador;
 *  - se a fila esvaziar de verdade (engasgo maior que o buffer),
 *    conta underrun em AMOSTRAS DE SAÍDA em silêncio (não eventos:
 *    16053/s = 1/3 das amostras de um contexto a 48 kHz) e volta a
 *    pré-bufferizar até o alvo, em vez de tocar no limite da fila
 *    engasgando a cada jitter de rAF/main thread;
 *  - servo de taxa: o passo de leitura é ajustado em até ±1%
 *    conforme a fila (suavizada) está acima/abaixo do alvo. Absorve
 *    os desencontros pequenos e permanentes — taxa declarada x real
 *    do core (SNES declara 32040, o DSP gera 32000 exatos: sem servo
 *    a fila drenava 40 quadros/s e o underrun voltava em ~40 s),
 *    relógio do display/pacing x cristal de áudio — sem mudar a
 *    velocidade do jogo (quem manda é o pacing, pacing.js) e com
 *    desvio de pitch máximo de 1% só com a fila muito fora do alvo
 *    (no equilíbrio fica na casa de 0,1%).
 * Fila longa demais (>250 ms = atraso): descarta os chunks mais
 * velhos e conta em `dropped` (quadros do core descartados/s).
 */
'use strict';

const TARGET_MS = 50;      // latência alvo da fila (pré-buffer + servo)
const MAX_QUEUE_MS = 250;  // acima disso descarta o mais velho
const MAX_SERVO = 0.01;    // ajuste máximo do passo de leitura (±1%)

class EmuAudioProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const opts = (options && options.processorOptions) || {};
    this.mode = opts.sab ? 'sab' : 'chunks';
    this.coreRate = opts.coreRate || 48000;
    this.step = this.coreRate / sampleRate; // sampleRate = global do worklet
    this.readPos = 0;        // posição de leitura em quadros do core (modo SAB)
    this.started = false;    // já atingiu o pré-buffer alvo
    this.everStarted = false; // partida/reset não conta; rebuffer conta
    this.underruns = 0;      // amostras de saída em silêncio (por ~1 s)
    this.dropped = 0;        // quadros do core descartados por fila longa
    this.sinceReport = 0;
    this.levelEma = null;    // nível da fila suavizado (quadros do core)
    this.queueMs = 0;        // último nível medido, p/ stats

    if (this.mode === 'sab') {
      this.header = new Int32Array(opts.sab, 0, 64);
      this.ring = new Float32Array(opts.sab, opts.audioOffset, opts.audioFrames * 2);
      this.ringFrames = opts.audioFrames;
      this.readPos = Atomics.load(this.header, 5); // começa no "agora", sem atraso velho
    } else {
      this.queue = [];       // Float32Array estéreo intercalados
      this.queuePos = 0;     // quadro atual dentro do primeiro chunk (fracionário)
      this.queuedFrames = 0; // quadros do core ainda não consumidos (fracionário)
      this.port.onmessage = (ev) => {
        const msg = ev.data || {};
        if (msg.type === 'chunk' && msg.samples) {
          this.queue.push(msg.samples);
          this.queuedFrames += msg.samples.length / 2;
          // fila longa demais = atraso: descarta os chunks mais velhos
          const maxFrames = this.coreRate * MAX_QUEUE_MS / 1000;
          while (this.queuedFrames > maxFrames && this.queue.length > 1) {
            const headFrames = this.queue[0].length / 2;
            const remaining = headFrames - this.queuePos;
            this.dropped += Math.max(0, Math.round(remaining));
            this.queuedFrames -= remaining;
            this.queue.shift();
            this.queuePos = 0;
          }
        } else if (msg.type === 'rate') {
          const rate = msg.coreRate || 48000;
          if (rate !== this.coreRate) {
            this.coreRate = rate;
            this.step = rate / sampleRate;
            this.levelEma = null; // alvo mudou de escala
          }
        } else if (msg.type === 'reset') {
          this.queue.length = 0;
          this.queuePos = 0;
          this.queuedFrames = 0;
          this.started = false;
          this.everStarted = false;
          this.levelEma = null;
        }
      };
    }
  }

  targetFrames() {
    return Math.round(this.coreRate * TARGET_MS / 1000);
  }

  /* Passo efetivo deste quantum: base (coreRate/sampleRate) com o
   * servo pela fila. level = quadros do core esperando leitura. */
  effectiveStep(level) {
    const target = this.targetFrames();
    this.queueMs = Math.round(level * 1000 / this.coreRate);
    if (this.levelEma === null) this.levelEma = level;
    else this.levelEma += (level - this.levelEma) * 0.02; // tau ~133 ms
    let err = (this.levelEma - target) / target;
    if (err > 1) err = 1;
    else if (err < -1) err = -1;
    return this.step * (1 + err * MAX_SERVO);
  }

  sampleAt(framePos) {
    // framePos inteiro, já dentro da janela válida do ring
    const idx = (framePos & (this.ringFrames - 1)) * 2;
    return [this.ring[idx], this.ring[idx + 1]];
  }

  processSab(outL, outR) {
    const write = Atomics.load(this.header, 5);
    const rate = Atomics.load(this.header, 8);
    if (rate > 0 && rate !== this.coreRate) {
      this.coreRate = rate;
      this.step = rate / sampleRate;
      this.levelEma = null;
    }
    const targetLag = this.targetFrames();
    let lag = write - this.readPos;
    if (lag > this.ringFrames / 2 || lag < 0) {
      // produtor deu a volta no ring ou reiniciou: ressincroniza
      this.readPos = write - targetLag;
      lag = targetLag;
      this.levelEma = null;
    }
    if (!this.started) {
      if (lag < targetLag) {
        // partida é grátis; rebuffer depois de tocar é silêncio real
        if (this.everStarted) this.underruns += outL.length;
        outL.fill(0); outR.fill(0); return;
      }
      this.started = true;
      this.everStarted = true;
    }
    const step = this.effectiveStep(lag);
    for (let i = 0; i < outL.length; i++) {
      const pos = Math.floor(this.readPos);
      if (pos >= write - 1) {
        // esvaziou: silêncio contado e volta a pré-bufferizar
        this.underruns += outL.length - i;
        outL.fill(0, i); outR.fill(0, i);
        this.started = false;
        this.levelEma = null;
        return;
      }
      const frac = this.readPos - pos;
      const a = this.sampleAt(pos);
      const b = this.sampleAt(pos + 1);
      outL[i] = a[0] + (b[0] - a[0]) * frac;
      outR[i] = a[1] + (b[1] - a[1]) * frac;
      this.readPos += step;
    }
  }

  processChunks(outL, outR) {
    if (!this.started) {
      if (this.queuedFrames < this.targetFrames()) {
        if (this.everStarted) this.underruns += outL.length;
        outL.fill(0); outR.fill(0);
        this.queueMs = Math.round(this.queuedFrames * 1000 / this.coreRate);
        return; // pré-buffer de partida: silêncio sem contar underrun
      }
      this.started = true;
      this.everStarted = true;
    }
    const step = this.effectiveStep(this.queuedFrames);
    for (let i = 0; i < outL.length; i++) {
      let chunk = this.queue[0];
      while (chunk && this.queuePos >= chunk.length / 2) {
        this.queuePos -= chunk.length / 2;
        this.queue.shift();
        chunk = this.queue[0];
      }
      if (!chunk) {
        // esvaziou: silêncio contado e volta a pré-bufferizar
        this.underruns += outL.length - i;
        outL.fill(0, i); outR.fill(0, i);
        this.started = false;
        this.levelEma = null;
        this.queuedFrames = 0;
        this.queuePos = 0;
        return;
      }
      const frames = chunk.length / 2;
      const p = Math.min(Math.floor(this.queuePos), frames - 1);
      const frac = this.queuePos - Math.floor(this.queuePos);
      const next = Math.min(p + 1, frames - 1);
      outL[i] = chunk[p * 2] + (chunk[next * 2] - chunk[p * 2]) * frac;
      outR[i] = chunk[p * 2 + 1] + (chunk[next * 2 + 1] - chunk[p * 2 + 1]) * frac;
      this.queuePos += step;
      this.queuedFrames -= step;
    }
    if (this.queuedFrames < 0) this.queuedFrames = 0;
  }

  process(inputs, outputs) {
    const out = outputs[0];
    const outL = out[0];
    const outR = out.length > 1 ? out[1] : out[0];
    if (this.mode === 'sab') this.processSab(outL, outR);
    else this.processChunks(outL, outR);
    this.sinceReport += outL.length;
    if (this.sinceReport >= sampleRate) {
      this.sinceReport = 0;
      this.port.postMessage({
        type: 'stats', mode: this.mode,
        underruns: this.underruns, // amostras de saída em silêncio/s
        dropped: this.dropped,     // quadros do core descartados/s
        queueMs: this.queueMs,     // fila atual (alvo TARGET_MS)
        coreRate: this.coreRate,   // taxa do core em uso no worklet
        sampleRate: sampleRate,    // taxa do AudioContext
        started: this.started
      });
      this.underruns = 0;
      this.dropped = 0;
    }
    return true;
  }
}

registerProcessor('emu-audio', EmuAudioProcessor);
