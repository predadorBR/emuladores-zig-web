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
 *
 * Reamostragem linear simples taxa-do-core -> taxa do AudioContext.
 * Underrun = silêncio (contado e reportado 1x/s), nunca repete amostra velha.
 */
'use strict';

class EmuAudioProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const opts = (options && options.processorOptions) || {};
    this.mode = opts.sab ? 'sab' : 'chunks';
    this.coreRate = opts.coreRate || 48000;
    this.step = this.coreRate / sampleRate; // sampleRate = global do worklet
    this.readPos = 0;        // posição de leitura em quadros do core (fracionária no modo chunks)
    this.started = false;
    this.underruns = 0;
    this.sinceReport = 0;

    if (this.mode === 'sab') {
      this.header = new Int32Array(opts.sab, 0, 64);
      this.ring = new Float32Array(opts.sab, opts.audioOffset, opts.audioFrames * 2);
      this.ringFrames = opts.audioFrames;
      this.readPos = Atomics.load(this.header, 5); // começa no "agora", sem atraso velho
    } else {
      this.queue = [];       // Float32Array estéreo intercalados
      this.queuePos = 0;     // quadro atual dentro do primeiro chunk
      this.port.onmessage = (ev) => {
        const msg = ev.data || {};
        if (msg.type === 'chunk' && msg.samples) {
          this.queue.push(msg.samples);
          // fila longa demais = atraso: descarta os chunks mais velhos
          let total = 0;
          for (const c of this.queue) total += c.length / 2;
          while (total > sampleRate / 4 && this.queue.length > 1) {
            total -= this.queue[0].length / 2;
            this.queue.shift();
            this.queuePos = 0;
          }
        } else if (msg.type === 'rate') {
          this.coreRate = msg.coreRate || 48000;
          this.step = this.coreRate / sampleRate;
        } else if (msg.type === 'reset') {
          this.queue.length = 0;
          this.queuePos = 0;
        }
      };
    }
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
    }
    // Atraso alvo ~3 quadros de vídeo (50 ms): absorve jitter sem latência grande.
    const targetLag = Math.round(this.coreRate * 0.05);
    let lag = write - this.readPos;
    if (!this.started) {
      if (lag < targetLag) { outL.fill(0); outR.fill(0); return; }
      this.started = true;
    }
    if (lag > this.ringFrames / 2 || lag < 0) {
      // produtor deu a volta no ring ou reiniciou: ressincroniza
      this.readPos = write - targetLag;
      lag = targetLag;
    }
    for (let i = 0; i < outL.length; i++) {
      const pos = Math.floor(this.readPos);
      if (pos >= write - 1) {
        outL[i] = 0; outR[i] = 0;
        this.underruns++;
        continue; // não avança: espera o produtor
      }
      const frac = this.readPos - pos;
      const a = this.sampleAt(pos);
      const b = this.sampleAt(pos + 1);
      outL[i] = a[0] + (b[0] - a[0]) * frac;
      outR[i] = a[1] + (b[1] - a[1]) * frac;
      this.readPos += this.step;
    }
  }

  processChunks(outL, outR) {
    for (let i = 0; i < outL.length; i++) {
      // avança step quadros do core por amostra de saída (interpolação simples
      // só dentro do chunk atual; na fronteira, vizinho mais próximo)
      let chunk = this.queue[0];
      if (!chunk) { outL[i] = 0; outR[i] = 0; this.underruns++; continue; }
      const frames = chunk.length / 2;
      const pos = Math.floor(this.queuePos);
      if (pos >= frames) {
        this.queue.shift();
        this.queuePos = 0;
        chunk = this.queue[0];
        if (!chunk) { outL[i] = 0; outR[i] = 0; this.underruns++; continue; }
      }
      const p = Math.min(Math.floor(this.queuePos), chunk.length / 2 - 1);
      const frac = this.queuePos - Math.floor(this.queuePos);
      const next = Math.min(p + 1, chunk.length / 2 - 1);
      outL[i] = chunk[p * 2] + (chunk[next * 2] - chunk[p * 2]) * frac;
      outR[i] = chunk[p * 2 + 1] + (chunk[next * 2 + 1] - chunk[p * 2 + 1]) * frac;
      this.queuePos += this.step;
      if (this.queuePos >= chunk.length / 2) {
        this.queuePos -= chunk.length / 2;
        this.queue.shift();
      }
    }
  }

  process(inputs, outputs) {
    const out = outputs[0];
    const outL = out[0];
    const outR = out.length > 1 ? out[1] : out[0];
    if (this.mode === 'sab') this.processSab(outL, outR);
    else this.processChunks(outL, outR);
    if (out.length === 1) { /* mono: outL já é a saída */ }
    this.sinceReport += outL.length;
    if (this.sinceReport >= sampleRate) {
      this.sinceReport = 0;
      this.port.postMessage({ type: 'stats', mode: this.mode, underruns: this.underruns });
      this.underruns = 0;
    }
    return true;
  }
}

registerProcessor('emu-audio', EmuAudioProcessor);
