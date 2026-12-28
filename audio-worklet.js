/* Emuladores Zig — AudioWorklet (casca web).
 *
 * Dois modos, escolhidos por processorOptions:
 *  1. SAB (preferido, exige crossOriginIsolated): lê o ring de áudio que o
 *     worker de emulação escreve no SharedArrayBuffer. Layout = contrato com
 *     worker.js/app.js: cabeçalho Int32 em 0 ([5]=audioWriteFrames monotônico,
 *     [8]=taxa do core), ring Float32 estéreo intercalado em audioOffset,
 *     audioFrames quadros (potência de 2).
 *  2. Mensagens (fallback sem SAB): app.js posta {type:'chunk', samples}
 *     com Float32Array estéreo intercalado transferido; aqui os chunks
 *     entram num buffer circular próprio (acesso aleatório p/ o filtro).
 *     A TAXA DO CORE tem que vir junto: app.js posta {type:'rate', coreRate}
 *     antes do primeiro chunk de cada taxa (pushChunk). Sem isso o worklet
 *     assume 48000 Hz e, num core de 32040 Hz (SNES), consome 48000
 *     quadros-do-core/s recebendo ~31947/s: underrun de ~16053 amostras/s
 *     (print do Abner, 2026-12-25) com o jogo a 60 fps certinhos.
 *
 * Reamostragem polifásica FIR (sinc janelado Kaiser, 64 taps, 128
 * fases interpoladas — mesmo desenho de src/audio/audio.zig) da taxa
 * do core p/ a do AudioContext. A linear anterior não filtrava
 * imagem: seno de 19 kHz a 44100->48000 gerava imagem só 4,8 dB
 * abaixo do fundamental (o chiado áspero do PSP); o polifásico
 * rejeita >90 dB.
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
 *  - servo de razão PI (modelo PPSSPP): o passo de leitura é
 *    ajustado em até ±0,5% conforme a fila (suavizada) está
 *    acima/abaixo do alvo, com slew lento. Absorve os desencontros
 *    pequenos e permanentes — taxa declarada x real do core (SNES
 *    declara 32040, o DSP gera 32000 exatos: sem servo a fila
 *    drenava 40 quadros/s e o underrun voltava em ~40 s), relógio
 *    do display/pacing x cristal de áudio — sem mudar a velocidade
 *    do jogo e com desvio de pitch máximo de 0,5% (8,6 cents,
 *    imperceptível; no equilíbrio fica na casa de 0,1%).
 * Fila longa demais (>150 ms = atraso): descarta o mais velho até
 * ~75 ms e conta em `dropped` (quadros do core descartados/s).
 */
'use strict';

const TARGET_MS = 50;      // latência alvo da fila (pré-buffer + servo)
const MAX_QUEUE_MS = 150;  // acima disso descarta o mais velho
const MAX_SERVO = 0.005;   // ajuste máximo do passo de leitura (±0,5%)
const TAPS = 64;           // taps do FIR polifásico
const PHASES = 128;        // fases da tabela (interpoladas)
const CHUNK_BUF_FRAMES = 32768; // buffer circular do modo chunks

function besselI0(x) {
  let sum = 1, term = 1;
  const q = x * x / 4;
  for (let k = 1; k < 64; k++) {
    term *= q / (k * k);
    sum += term;
    if (term < sum * 1e-15) break;
  }
  return sum;
}

/* Tabela [fase][tap] do sinc janelado; linha extra PHASES = fase 1.
 * Corte em 0,94 x Nyquist do lado menor (taxa igual = delta exato). */
function buildTable(srcRate, dstRate) {
  const fc = srcRate === dstRate
    ? 0.5
    : 0.5 * Math.min(1, dstRate / srcRate) * 0.94;
  const beta = 9.0, half = TAPS / 2, i0b = besselI0(beta);
  const table = new Float32Array((PHASES + 1) * TAPS);
  for (let p = 0; p <= PHASES; p++) {
    const frac = p / PHASES;
    let sum = 0;
    const row = new Float64Array(TAPS);
    for (let k = 0; k < TAPS; k++) {
      const d = frac - (k - half + 1);
      const x = 2 * fc * d;
      const sinc = Math.abs(x) < 1e-12 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x);
      const w = d / half;
      const window = besselI0(beta * Math.sqrt(Math.max(0, 1 - w * w))) / i0b;
      row[k] = 2 * fc * sinc * window;
      sum += row[k];
    }
    for (let k = 0; k < TAPS; k++) table[p * TAPS + k] = row[k] / sum;
  }
  return table;
}

class EmuAudioProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const opts = (options && options.processorOptions) || {};
    this.mode = opts.sab ? 'sab' : 'chunks';
    this.coreRate = opts.coreRate || 48000;
    this.step = this.coreRate / sampleRate; // sampleRate = global do worklet
    this.table = buildTable(this.coreRate, sampleRate);
    this.readPos = 0;        // posição de leitura em quadros do core
    this.started = false;    // já atingiu o pré-buffer alvo
    this.everStarted = false; // partida/reset não conta; rebuffer conta
    this.underruns = 0;      // amostras de saída em silêncio (por ~1 s)
    this.dropped = 0;        // quadros do core descartados por fila longa
    this.sinceReport = 0;
    this.levelEma = null;    // nível da fila suavizado (quadros do core)
    this.queueMs = 0;        // último nível medido, p/ stats
    this.servoIntegral = 0;
    this.servoScale = 1;

    if (this.mode === 'sab') {
      this.header = new Int32Array(opts.sab, 0, 64);
      this.ring = new Float32Array(opts.sab, opts.audioOffset, opts.audioFrames * 2);
      this.ringFrames = opts.audioFrames;
      this.readPos = Atomics.load(this.header, 5); // começa no "agora", sem atraso velho
    } else {
      this.buf = new Float32Array(CHUNK_BUF_FRAMES * 2);
      this.writePos = 0;     // quadros do core já recebidos (absoluto)
      this.port.onmessage = (ev) => {
        const msg = ev.data || {};
        if (msg.type === 'chunk' && msg.samples) {
          let samples = msg.samples;
          let frames = samples.length / 2;
          if (frames > CHUNK_BUF_FRAMES) {
            // Chunk maior que o buffer: fica só o fim, conta o resto.
            this.dropped += frames - CHUNK_BUF_FRAMES;
            samples = samples.subarray((frames - CHUNK_BUF_FRAMES) * 2);
            frames = CHUNK_BUF_FRAMES;
          }
          for (let i = 0; i < frames; i++) {
            const idx = ((this.writePos + i) & (CHUNK_BUF_FRAMES - 1)) * 2;
            this.buf[idx] = samples[i * 2];
            this.buf[idx + 1] = samples[i * 2 + 1];
          }
          this.writePos += frames;
          this.dropOldestIfNeeded(this.writePos);
        } else if (msg.type === 'rate') {
          this.setCoreRate(msg.coreRate || 48000);
        } else if (msg.type === 'reset') {
          this.buf.fill(0);
          this.writePos = 0;
          this.readPos = 0;
          this.started = false;
          this.everStarted = false;
          this.levelEma = null;
          this.servoIntegral = 0;
          this.servoScale = 1;
        }
      };
    }
  }

  setCoreRate(rate) {
    if (rate > 0 && rate !== this.coreRate) {
      this.coreRate = rate;
      this.step = rate / sampleRate;
      this.table = buildTable(rate, sampleRate);
      this.levelEma = null; // alvo mudou de escala
    }
  }

  targetFrames() {
    return Math.round(this.coreRate * TARGET_MS / 1000);
  }

  /* Fila acima do teto: pula o mais velho até ~1,5x o alvo em vez
   * de tocar com atraso crescente. Conta o descartado. */
  dropOldestIfNeeded(writePos) {
    const maxFrames = this.coreRate * MAX_QUEUE_MS / 1000;
    const level = writePos - this.readPos;
    if (level > maxFrames) {
      const keep = this.targetFrames() * 1.5;
      this.dropped += Math.round(level - keep);
      this.readPos = writePos - keep;
      this.levelEma = null;
    }
  }

  /* Passo efetivo deste quantum: base (coreRate/sampleRate) com o
   * servo PI pela fila. level = quadros do core esperando leitura. */
  effectiveStep(level, quantumFrames) {
    const target = this.targetFrames();
    this.queueMs = Math.round(level * 1000 / this.coreRate);
    if (this.levelEma === null) this.levelEma = level;
    else this.levelEma += (level - this.levelEma) * 0.02; // tau ~133 ms
    let err = (this.levelEma - target) / target;
    if (err > 1) err = 1;
    else if (err < -1) err = -1;
    const dt = quantumFrames / sampleRate;
    this.servoIntegral = Math.max(-MAX_SERVO, Math.min(MAX_SERVO,
      this.servoIntegral + 0.0008 * err * dt));
    const desired = Math.max(1 - MAX_SERVO, Math.min(1 + MAX_SERVO,
      1 + 0.003 * err + this.servoIntegral));
    const maxStep = 0.0005 * dt; // slew: pitch nunca escorrega audível
    this.servoScale += Math.max(-maxStep, Math.min(maxStep, desired - this.servoScale));
    return this.step * this.servoScale;
  }

  /* Um quantum polifásico a partir de readPos, sem passar de
   * writePos (produtor). Retorna false se esvaziou no meio.
   * Sem alocação no laço quente (thread de áudio): índice direto
   * no ring/buffer circular, coeficientes interpolados por fase. */
  renderQuantum(outL, outR, writePos, step) {
    const half = TAPS / 2;
    const buf = this.mode === 'sab' ? this.ring : this.buf;
    const mask = (this.mode === 'sab' ? this.ringFrames : CHUNK_BUF_FRAMES) - 1;
    const table = this.table;
    for (let i = 0; i < outL.length; i++) {
      if (this.readPos + half + 1 > writePos) {
        this.underruns += outL.length - i;
        outL.fill(0, i); outR.fill(0, i);
        this.started = false;
        this.levelEma = null;
        return false;
      }
      const base = Math.floor(this.readPos);
      const frac = this.readPos - base;
      const p = frac * PHASES;
      const pi = Math.floor(p);
      const pf = p - pi;
      const rowA = pi * TAPS, rowB = (pi + 1) * TAPS;
      let accL = 0, accR = 0;
      let idx = ((base - half + 1) & mask) * 2;
      for (let k = 0; k < TAPS; k++) {
        const c = table[rowA + k] + (table[rowB + k] - table[rowA + k]) * pf;
        accL += c * buf[idx];
        accR += c * buf[idx + 1];
        idx += 2;
        if (idx >= buf.length) idx = 0;
      }
      outL[i] = accL;
      outR[i] = accR;
      this.readPos += step;
    }
    return true;
  }

  processSab(outL, outR) {
    const write = Atomics.load(this.header, 5);
    this.setCoreRate(Atomics.load(this.header, 8));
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
    this.dropOldestIfNeeded(write);
    lag = write - this.readPos;
    const step = this.effectiveStep(lag, outL.length);
    this.renderQuantum(outL, outR, write, step);
  }

  processChunks(outL, outR) {
    const level = this.writePos - this.readPos;
    if (!this.started) {
      if (level < this.targetFrames()) {
        if (this.everStarted) this.underruns += outL.length;
        outL.fill(0); outR.fill(0);
        this.queueMs = Math.round(level * 1000 / this.coreRate);
        return; // pré-buffer de partida: silêncio sem contar underrun
      }
      this.started = true;
      this.everStarted = true;
    }
    const step = this.effectiveStep(level, outL.length);
    this.renderQuantum(outL, outR, this.writePos, step);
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
        ratioPpm: Math.round((this.servoScale - 1) * 1e6), // servo de razão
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
