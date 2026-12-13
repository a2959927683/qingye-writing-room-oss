const relayErrors = [
  "I encountered an error doing what you asked. Could you try again?",
  "I'm having a hard time fulfilling your request. Can I help you with something else instead?",
];

export class RelayText {
  private text = "";
  private released = false;

  constructor(private readonly emit?: (delta: string, full: string) => void) {}

  append(delta: string) {
    this.text += delta;
    if (this.released) {
      this.emit?.(delta, this.text);
      return;
    }
    const candidate = this.text.trimStart();
    if (relayErrors.some(message => message.startsWith(candidate) || candidate.trimEnd() === message)) return;
    this.release();
  }

  isRelayError() {
    return !this.released && relayErrors.includes(this.text.trim());
  }

  finish() {
    if (!this.released && this.text) this.release();
    return this.text;
  }

  private release() {
    this.released = true;
    this.emit?.(this.text, this.text);
  }
}
