import { readFileSync } from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';

interface Manifest {
  contributes: {
    commands: { command: string; icon?: string }[];
    keybindings: { command: string }[];
    menus: Record<string, { command: string }[]>;
  };
}

const manifest: Manifest = JSON.parse(readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));

describe('package.json', () => {
  it('gives no keybinding to text buttons in the floating editor bar', () => {
    // VS Code 1.151 writes a command's keybinding into the label of a text
    // button in the editor/content bar ("Keep All (⇧⌥⌘Y)"), so those buttons
    // use copies of the commands that have no keybinding.
    const { commands, keybindings, menus } = manifest.contributes;
    const bound = new Set(keybindings.map((k) => k.command));
    const textButtons = menus['editor/content']
      .map((m) => commands.find((c) => c.command === m.command))
      .filter((c) => c && !c.icon);
    expect(textButtons.map((c) => c!.command)).toEqual(['claudeReview.toolbar.undoFile', 'claudeReview.toolbar.keepFile']);
    for (const c of textButtons) expect(bound.has(c!.command), c!.command).toBe(false);
  });

  it('hides the toolbar copies from the Command Palette', () => {
    const palette = manifest.contributes.menus.commandPalette;
    for (const id of ['claudeReview.toolbar.undoFile', 'claudeReview.toolbar.keepFile']) {
      expect(palette).toContainEqual({ command: id, when: 'false' });
    }
  });
});
