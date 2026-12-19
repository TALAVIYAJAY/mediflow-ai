/**
 * Dedicated off-thread AudioWorklet processor for ultra-low-latency Gemini Live API streaming.
 * Captures mic audio, downsamples to 16 kHz Int16 PCM, and emits ~64 ms chunks (1024 samples).
 */
class PcmCaptureProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.targetSampleRate = 16000;
    this.chunkSize = (options?.processorOptions?.chunkSize) || 1024;
    this.buffer = new Int16Array(this.chunkSize);
    this.writeIndex = 0;
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || !input[0] || input[0].length === 0) {
      return true;
    }

    const channel = input[0];
    const ratio = sampleRate / this.targetSampleRate;

    // RMS volume calculation for smooth orb animation
    let sumSq = 0;
    for (let i = 0; i < channel.length; i++) {
      sumSq += channel[i] * channel[i];
    }
    const rms = Math.sqrt(sumSq / channel.length);

    if (ratio <= 1.001) {
      for (let i = 0; i < channel.length; i++) {
        const s = Math.max(-1, Math.min(1, channel[i]));
        this.buffer[this.writeIndex++] = s < 0 ? s * 0x8000 : s * 0x7fff;
        if (this.writeIndex >= this.chunkSize) {
          const copy = this.buffer.slice(0);
          this.port.postMessage({ pcm: copy.buffer, rms }, [copy.buffer]);
          this.writeIndex = 0;
        }
      }
    } else {
      const outLen = Math.max(1, Math.floor(channel.length / ratio));
      for (let i = 0; i < outLen; i++) {
        const start = Math.floor(i * ratio);
        const end = Math.min(Math.floor((i + 1) * ratio), channel.length);
        let sum = 0;
        let count = 0;
        for (let j = start; j < end; j++) {
          sum += channel[j];
          count++;
        }
        const avg = count > 0 ? sum / count : channel[start];
        const s = Math.max(-1, Math.min(1, avg));
        this.buffer[this.writeIndex++] = s < 0 ? s * 0x8000 : s * 0x7fff;
        if (this.writeIndex >= this.chunkSize) {
          const copy = this.buffer.slice(0);
          this.port.postMessage({ pcm: copy.buffer, rms }, [copy.buffer]);
          this.writeIndex = 0;
        }
      }
    }

    return true;
  }
}

registerProcessor("pcm-capture-processor", PcmCaptureProcessor);
