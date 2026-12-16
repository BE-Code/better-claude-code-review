import * as vscode from 'vscode';

let channel: vscode.LogOutputChannel | undefined;

export function initLog(): vscode.LogOutputChannel {
  channel ??= vscode.window.createOutputChannel('Claude Review', { log: true });
  return channel;
}

export const log = {
  info: (msg: string) => channel?.info(msg),
  warn: (msg: string) => channel?.warn(msg),
  error: (msg: string, err?: unknown) =>
    channel?.error(err ? `${msg}: ${err instanceof Error ? err.stack ?? err.message : String(err)}` : msg),
  debug: (msg: string) => channel?.debug(msg),
  show: () => channel?.show(true),
};
