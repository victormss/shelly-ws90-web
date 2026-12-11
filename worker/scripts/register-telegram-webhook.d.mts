export interface TelegramBotCommand {
  command: string;
  description: string;
}

export const BOT_COMMANDS: ReadonlyArray<TelegramBotCommand>;

export function redactTelegramToken(value: unknown, token: string): string;

export function registerTelegramBot(options: {
  token: string;
  webhookUrl?: string;
  webhookSecret?: string;
  fetchFn?: typeof globalThis.fetch;
}): Promise<{
  commandsCount: number;
  commandsUpdated: boolean;
  webhookUpdated: boolean;
  webhookUrl: string | null;
}>;
