import { readFileSync } from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';

interface Manifest {
  contributes: {
    commands: { command: string; icon?: string }[];
    keybindings: { command: string }[];
    menus: Record<string, { command: string; group?: string }[]>;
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
    expect(textButtons.map((c) => c!.command)).toEqual(['claudeReview.toolbar.keepFile', 'claudeReview.toolbar.undoFile']);
    for (const c of textButtons) expect(bound.has(c!.command), c!.command).toBe(false);
  });

  it('puts Keep first in the floating editor bar, so it gets the primary style', () => {
    // VS Code 1.151 styles the first button of the editor/content bar as
    // primary. Menus sort by group name, then by the order after "@".
    const key = (g = '') => {
      const [name, order = '0'] = g.split('@');
      return { name, order: Number(order) };
    };
    const sorted = [...manifest.contributes.menus['editor/content']].sort((a, b) => {
      const ka = key(a.group);
      const kb = key(b.group);
      return ka.name.localeCompare(kb.name) || ka.order - kb.order;
    });
    expect(sorted.map((m) => m.command)).toEqual([
      'claudeReview.toolbar.keepFile',
      'claudeReview.toolbar.undoFile',
      'claudeReview.prevChange',
      'claudeReview.nextChange',
      'claudeReview.prevFile',
      'claudeReview.nextFile',
    ]);
  });

  it('hides the toolbar copies from the Command Palette', () => {
    const palette = manifest.contributes.menus.commandPalette;
    for (const id of ['claudeReview.toolbar.undoFile', 'claudeReview.toolbar.keepFile']) {
      expect(palette).toContainEqual({ command: id, when: 'false' });
    }
  });
});
