import { readFileSync } from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';

interface MenuItem {
  command: string;
  group?: string;
  when?: string;
}

interface Manifest {
  contributes: {
    commands: { command: string; icon?: string }[];
    keybindings: { command: string }[];
    menus: Record<string, MenuItem[]>;
  };
}

const manifest: Manifest = JSON.parse(readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));

const TOOLBAR_COPIES = [
  'claudeReview.toolbar.keepFile',
  'claudeReview.toolbar.undoFile',
  'claudeReview.toolbar.nextFile',
  'claudeReview.toolbar.keepAllFiles',
];

const IN_REVIEW = 'resourcePath in claudeReview.pendingPaths';
const NOT_IN_REVIEW = 'resourcePath not in claudeReview.pendingPaths';

/** The floating editor bar's items in display order: by group name, then by the order after "@". */
function contentBar(filter: (m: MenuItem) => boolean): string[] {
  const key = (g = '') => {
    const [name, order = '0'] = g.split('@');
    return { name, order: Number(order) };
  };
  return manifest.contributes.menus['editor/content']
    .filter(filter)
    .sort((a, b) => {
      const ka = key(a.group);
      const kb = key(b.group);
      return ka.name.localeCompare(kb.name) || ka.order - kb.order;
    })
    .map((m) => m.command);
}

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
    expect(textButtons.map((c) => c!.command)).toEqual(TOOLBAR_COPIES);
    for (const c of textButtons) expect(bound.has(c!.command), c!.command).toBe(false);
  });

  it('shows the floating editor bar on every file while anything is pending', () => {
    // Each item is shown either on a file with changes or on one without,
    // never both, and only while some file has changes.
    for (const m of manifest.contributes.menus['editor/content']) {
      const when = m.when ?? '';
      expect(when.includes(IN_REVIEW) !== when.includes(NOT_IN_REVIEW), m.command).toBe(true);
      if (when.includes(NOT_IN_REVIEW)) expect(when, m.command).toContain('claudeReview.anyPending');
    }
  });

  it('puts Keep first in the floating bar on a file with changes, so it gets the primary style', () => {
    // VS Code 1.151 styles the first button of the editor/content bar as primary.
    expect(contentBar((m) => !!m.when?.includes(IN_REVIEW))).toEqual([
      'claudeReview.toolbar.keepFile',
      'claudeReview.toolbar.undoFile',
      'claudeReview.prevChange',
      'claudeReview.nextChange',
      'claudeReview.prevFile',
      'claudeReview.nextFile',
    ]);
  });

  it('puts Review Next File first in the floating bar on a file without changes', () => {
    expect(contentBar((m) => !!m.when?.includes(NOT_IN_REVIEW))).toEqual([
      'claudeReview.toolbar.nextFile',
      'claudeReview.toolbar.keepAllFiles',
    ]);
  });

  it('makes the Bash capture settings application-wide, since one hook serves every project', () => {
    const props = (manifest as unknown as { contributes: { configuration: { properties: Record<string, { scope?: string; default?: unknown }> } } })
      .contributes.configuration.properties;
    expect(props['claudeReview.captureBashEdits']).toMatchObject({ scope: 'application', default: true });
    expect(props['claudeReview.maxBashFiles']).toMatchObject({ scope: 'application', default: 100, minimum: 1 });
  });

  it('hides the toolbar copies from the Command Palette', () => {
    const palette = manifest.contributes.menus.commandPalette;
    for (const id of TOOLBAR_COPIES) {
      expect(palette).toContainEqual({ command: id, when: 'false' });
    }
  });
});
