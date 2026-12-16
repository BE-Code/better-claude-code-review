import * as vscode from 'vscode';

/**
 * Which proposed APIs work in this VS Code session.
 *
 * When an extension's proposals are not enabled (no argv.json entry and no
 * --enable-proposed-api flag), VS Code still activates it, and the proposed
 * functions still exist on the API object, but calling one throws
 * "CANNOT use API proposal". VS Code 1.151 checks inside each function body,
 * so reading the property is not enough: the probe has to call something.
 *
 * VS Code enables an extension's proposals all together or not at all. So one
 * harmless call decides the gate, and each feature then only needs its
 * function to exist (it can disappear in a later VS Code release).
 */
export interface Capabilities {
  /** The extension's proposals are enabled in this session. */
  proposed: boolean;
  insets: boolean;
  quickDiff: boolean;
  /** The editor/content menu has no runtime API; it works when proposals are enabled. */
  contentMenu: boolean;
  /** Error text from the probe, for diagnostics. */
  probeError?: string;
}

const PROPOSAL_ERROR = /CANNOT use API proposal/i;

export function probeCapabilities(): Capabilities {
  let probeError: string | undefined;
  let proposed = false;
  let insetsExist = false;
  try {
    const create = vscode.window.createWebviewTextEditorInset;
    insetsExist = typeof create === 'function';
    if (insetsExist) {
      // With no editor this throws "not a visible editor" when the proposal is
      // allowed, and "CANNOT use API proposal" when it is not. It never creates anything.
      create(undefined as unknown as vscode.TextEditor, 0, 1);
      proposed = true;
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (PROPOSAL_ERROR.test(message)) {
      probeError = message;
    } else {
      proposed = true;
    }
  }

  let quickDiffExists = false;
  try {
    quickDiffExists = typeof vscode.window.registerQuickDiffProvider === 'function';
  } catch (err) {
    probeError ??= err instanceof Error ? err.message : String(err);
  }

  return {
    proposed,
    insets: proposed && insetsExist,
    quickDiff: proposed && quickDiffExists,
    contentMenu: proposed,
    probeError,
  };
}
