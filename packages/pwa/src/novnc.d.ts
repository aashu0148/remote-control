declare module '@novnc/novnc' {
  export default class RFB extends EventTarget {
    constructor(target: HTMLElement, url: string, options?: Record<string, unknown>);
    viewOnly: boolean;
    scaleViewport: boolean;
    sendCredentials(credentials: { username?: string; password?: string; target?: string }): void;
    disconnect(): void;
  }
}
