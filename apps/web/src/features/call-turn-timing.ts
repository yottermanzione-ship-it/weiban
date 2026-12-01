/** Monotonic times from this device only. One measurement ends at the first scheduled reply audio. */
export class CallTurnTiming {
  private lastVoiceAt: number | null = null;
  private lastFrameAt: number | null = null;
  private uploadGapMs = 0;

  input(now: number, voiced: boolean) {
    if (this.lastVoiceAt === null && !voiced) return;
    if (this.lastFrameAt !== null)
      this.uploadGapMs = Math.max(this.uploadGapMs, now - this.lastFrameAt);
    this.lastFrameAt = now;
    if (voiced) this.lastVoiceAt = now;
  }

  firstAudio(at: number) {
    if (this.lastVoiceAt === null) return;
    const stopToAudioMs = Math.min(120000, Math.round(at - this.lastVoiceAt));
    const uploadGapMs = Math.min(120000, Math.round(this.uploadGapMs));
    this.lastVoiceAt = this.lastFrameAt = null;
    this.uploadGapMs = 0;
    if (stopToAudioMs >= 1200) return { stopToAudioMs, uploadGapMs };
  }
}
