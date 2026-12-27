// Input 0: the PC's sound. Input 1: the microphone, only while EchoSync runs.
// Both leave in the same message, so they stay on the same clock.
const BLOCK = 1024;

class Capture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.reset();
  }

  reset() {
    this.pcm = new Int16Array(BLOCK * 2);
    this.mic = new Int16Array(BLOCK);
    this.hasMic = false;
    this.at = 0;
  }

  process([sound, mic]) {
    const left = sound[0];
    const right = sound[1] || left;
    const voice = mic[0];
    if (voice) this.hasMic = true;
    for (let i = 0; i < 128; i++, this.at++) {
      this.pcm[this.at * 2] = left ? toInt16(left[i]) : 0;
      this.pcm[this.at * 2 + 1] = right ? toInt16(right[i]) : 0;
      this.mic[this.at] = voice ? toInt16(voice[i]) : 0;
    }
    if (this.at === BLOCK) {
      const { pcm, mic: recorded, hasMic } = this;
      this.port.postMessage({ pcm: pcm.buffer, mic: hasMic ? recorded.buffer : null }, [pcm.buffer, recorded.buffer]);
      this.reset();
    }
    return true;
  }
}

function toInt16(v) {
  return Math.round(Math.max(-1, Math.min(1, v)) * 32767);
}

registerProcessor('capture', Capture);
