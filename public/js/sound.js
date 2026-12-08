/**
 * Web Audio API 輕量音效合成器（無須外部音檔，支援靜音與環境自動降級）
 */

class SoundEngine {
  constructor() {
    this.ctx = null;
    this.enabled = true;
  }

  setEnabled(flag) {
    this.enabled = Boolean(flag);
  }

  ensureContext() {
    if (!this.enabled) return null;
    if (typeof window === 'undefined') return null;
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return null;
    if (!this.ctx) {
      this.ctx = new AudioCtx();
    }
    if (this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => {});
    }
    return this.ctx;
  }

  playTone(freq, durationSec, type = 'sine', gainVal = 0.08, delaySec = 0) {
    const ctx = this.ensureContext();
    if (!ctx) return;
    try {
      const now = ctx.currentTime + delaySec;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = type;
      osc.frequency.setValueAtTime(freq, now);
      gain.gain.setValueAtTime(0.001, now);
      gain.gain.exponentialRampToValueAtTime(gainVal, now + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.001, now + durationSec);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now);
      osc.stop(now + durationSec + 0.02);
    } catch {
      // Ignore audio errors
    }
  }

  playTick() {
    this.playTone(620, 0.06, 'triangle', 0.05);
  }

  playDrawSuccess() {
    this.playTone(523.25, 0.14, 'sine', 0.07, 0);
    this.playTone(659.25, 0.14, 'sine', 0.07, 0.07);
    this.playTone(783.99, 0.22, 'sine', 0.08, 0.14);
  }

  /**
   * 戳破戳戳樂紙張音效（短促白噪音濾波破裂聲 + 清亮揭曉音）
   */
  playPokePop() {
    const ctx = this.ensureContext();
    if (ctx) {
      try {
        const sampleRate = ctx.sampleRate;
        const length = Math.floor(sampleRate * 0.09);
        const buffer = ctx.createBuffer(1, length, sampleRate);
        const data = buffer.getChannelData(0);
        for (let i = 0; i < length; i++) {
          const env = Math.pow(1 - i / length, 2.2);
          data[i] = (Math.random() * 2 - 1) * env;
        }
        const noise = ctx.createBufferSource();
        noise.buffer = buffer;
        const filter = ctx.createBiquadFilter();
        filter.type = 'bandpass';
        filter.frequency.setValueAtTime(1250, ctx.currentTime);
        filter.Q.setValueAtTime(1.4, ctx.currentTime);
        const gain = ctx.createGain();
        gain.gain.setValueAtTime(0.28, ctx.currentTime);
        gain.gain.exponentialRampToValueAtTime(0.01, ctx.currentTime + 0.09);
        noise.connect(filter);
        filter.connect(gain);
        gain.connect(ctx.destination);
        noise.start();
      } catch {
        // Ignore audio errors
      }
    }
    this.playTone(587.33, 0.13, 'sine', 0.07, 0.04);
    this.playTone(880, 0.22, 'sine', 0.08, 0.1);
  }

  playReveal() {
    this.playTone(587.33, 0.12, 'triangle', 0.06, 0);
    this.playTone(880, 0.2, 'sine', 0.07, 0.06);
  }

  playTimerDone() {
    this.playTone(880, 0.18, 'square', 0.06, 0);
    this.playTone(880, 0.18, 'square', 0.06, 0.22);
    this.playTone(1046.5, 0.35, 'triangle', 0.08, 0.44);
  }
}

export const soundEngine = new SoundEngine();
