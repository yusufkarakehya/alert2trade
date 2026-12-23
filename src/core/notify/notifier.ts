export interface SignalFailedInfo {
  userId: string;
  botId: number;
  botName: string;
  source: 'WEBHOOK' | 'ENGINE';
  engine?: string;
  symbol?: string;
  side?: string;
  action: string;
  reason: string;
}

export interface SignalOpenedInfo {
  userId: string;
  botId: number;
  botName: string;
  source: 'WEBHOOK' | 'ENGINE';
  engine?: string;
  positionId: number;
  /** Signal processing start time. An earlier position opening means this is a DCA addition. */
  startedAt: Date;
  /** Entry mode (market/limit/scaled) and DCA order type from bot settings. */
  openMode?: string;
  dcaMode?: string;
}

export type ProtectionKind = 'SL' | 'TP' | 'OCO' | 'SLX';

export interface Notifier {
  readonly enabled: boolean;
  signalFailed(info: SignalFailedInfo): void;
  signalOpened(info: SignalOpenedInfo): void;
  protectionFailed(positionId: number, kind: ProtectionKind, reason: string): void;
  positionClosed(positionId: number): void;
  /** Send a test message to the linked chat. Return false if none is linked. */
  sendTest(userId: string): Promise<boolean>;
  /** For tests: finish pending sends. */
  flush(): Promise<void>;
}

export const noopNotifier: Notifier = {
  enabled: false,
  signalFailed() {},
  signalOpened() {},
  protectionFailed() {},
  positionClosed() {},
  async sendTest() {
    return false;
  },
  async flush() {},
};
