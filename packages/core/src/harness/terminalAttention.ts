/** Reads live BEL and desktop notifications without treating OSC terminators as bells. */
export class TerminalAttention {
  private state: 'text' | 'escape' | 'osc' | 'string' | 'osc-escape' | 'string-escape' = 'text';
  private prefix = '';

  push(data: string): boolean {
    let notified = false;
    for (const char of data) {
      switch (this.state) {
        case 'text':
          if (char === '\x07') notified = true;
          else if (char === '\x1b') this.state = 'escape';
          break;
        case 'escape':
          if (char === ']') {
            this.state = 'osc';
            this.prefix = '';
          } else if (char === 'P' || char === 'X' || char === '^' || char === '_') {
            this.state = 'string';
          } else if (char !== '\x1b') {
            this.state = 'text';
          }
          break;
        case 'osc':
        case 'string':
          if (char === '\x07' && this.state === 'osc') {
            notified = this.isNotification() || notified;
            this.state = 'text';
          } else if (char === '\x1b') {
            this.state = this.state === 'osc' ? 'osc-escape' : 'string-escape';
          } else if (char === '\x18' || char === '\x1a') {
            this.state = 'text';
          } else if (this.state === 'osc' && this.prefix.length < 32) {
            this.prefix += char;
          }
          break;
        case 'osc-escape':
        case 'string-escape':
          if (char === '\\') {
            if (this.state === 'osc-escape') notified = this.isNotification() || notified;
            this.state = 'text';
          } else {
            this.state = char === '\x1b' ? 'escape' : 'text';
          }
          break;
      }
    }
    return notified;
  }

  private isNotification(): boolean {
    return (
      /^777;notify;./.test(this.prefix) ||
      (this.prefix.startsWith('9;') && this.prefix.length > 2 && !/^9;\d+;/.test(this.prefix))
    );
  }
}
