// The Shortcuts part of the app manager's Settings: the list of shortcut
// buttons (in the bottom bar, or in More on a computer), and the editor that
// adds or changes one.

import { t } from './i18n.js';
import { el } from './panel-stream.js';
import {
  COMMON_SHORTCUTS, keyMenuLabel, MAX_SHORTCUTS, newShortcutId, readShortcuts, SHORTCUT_KEYS, SHORTCUT_MODS,
  shortcutIcon, shortcutKeys, shortcutLabel, shortcutName, shortcutSlides, writeShortcuts,
} from './shortcuts.js';

const ICONS = {
  // Mission Control: every window side by side under the row of desktops.
  missionControl: '<path d="M4 1.9h2.5M9.5 1.9H12"/><rect x="1.75" y="4.5" width="7" height="4.5" rx="1"/><rect x="10.75" y="4.5" width="3.5" height="4.5" rx="1"/><rect x="1.75" y="11" width="3.5" height="3.25" rx="1"/><rect x="7.25" y="11" width="7" height="3.25" rx="1"/>',
  earlier: '<path d="M4 9.75 8 5.75l4 4"/>',
  remove: '<path d="M4.25 4.25l7.5 7.5M11.75 4.25l-7.5 7.5"/>',
  // The app switcher: a strip of apps with the chosen one marked.
  appSwitcher: '<rect x="1" y="4.25" width="14" height="7.5" rx="2.2"/><path d="M4.1 7.1v1.8M11.9 7.1v1.8" stroke-width="2.2"/><rect x="6.5" y="6.5" width="3" height="3" rx=".7" fill="currentColor"/>',
  spotlight: '<circle cx="7" cy="7" r="4.25"/><path d="m10.25 10.25 3.5 3.5"/>',
  // In More: any other keys, arranging the buttons, and changing the list.
  key: '<rect x="2" y="2" width="12" height="12" rx="3"/><path d="M5.5 10.75h5"/>',
  arrange: '<path d="M8 1.75v12.5M1.75 8h12.5M6 3.75 8 1.75l2 2M6 12.25l2 2 2-2M3.75 6 1.75 8l2 2M12.25 6l2 2-2 2"/>',
  edit: '<path d="M10.75 2.75 13.25 5.25 5.75 12.75 2.75 13.25 3.25 10.25z"/>',
};

export function shortcutIconSvg(name) {
  return '<svg class="icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" ' +
    'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + (ICONS[name] || '') + '</svg>';
}

// The picture on the button in the bar, for the list and the suggestions.
function face(keys) {
  const node = el('span', null, 'shortcutFace');
  const icon = shortcutIcon(keys);
  if (icon) node.innerHTML = shortcutIconSvg(icon);
  else node.textContent = shortcutLabel(keys);
  node.setAttribute('aria-hidden', 'true');
  return node;
}

function button(label, className, onClick) {
  const b = el('button', label, className);
  b.type = 'button';
  b.onclick = onClick;
  return b;
}

const sameKeys = (a, b) => shortcutLabel(a) === shortcutLabel(b) && a.length === b.length && a.every((code, i) => code === b[i]);

/**
 * Adds the section to `parent`. `editor` is kept by the caller, so it survives
 * the panel being drawn again: { open, id, mods, key }. `redraw` draws it again.
 * `touch`: on a phone or tablet, not a computer.
 */
export function renderShortcutSettings(parent, { editor, redraw, showToast = () => {}, touch = true }) {
  const list = readShortcuts({ touch });
  const section = el('section', null, 'shortcutSettings');
  section.id = 'shortcutSettings';
  const head = el('div', null, 'shortcutHead');
  head.append(el('h3', t('shortcut.title')));
  if (!editor.open && list.length < MAX_SHORTCUTS) {
    head.append(button(t('shortcut.add'), 'appAction primary', () => {
      Object.assign(editor, { open: true, id: '', mods: [], key: '' });
      showEditor();
    }));
  }
  section.append(head, el('p', t(touch ? 'shortcut.hint' : 'shortcut.computerHint'), 'shortcutHint'));

  // It opens under the list: bring all of it, with its buttons, into view.
  function showEditor() {
    redraw();
    parent.ownerDocument.querySelector('.shortcutEditor')?.scrollIntoView({ block: 'nearest' });
  }
  const save = (next) => {
    writeShortcuts(next);
    redraw();
  };
  const close = () => Object.assign(editor, { open: false, id: '', mods: [], key: '' });

  // Adds the keys, or puts them on the button being changed.
  const apply = (keys) => {
    if (list.some((s) => s.id !== editor.id && sameKeys(s.keys, keys))) {
      showToast(t('shortcut.exists'), 2500);
      return;
    }
    const next = editor.id
      ? list.map((s) => (s.id === editor.id ? { id: s.id, keys } : s))
      : [...list, { id: newShortcutId(list), keys }];
    close();
    save(next);
    if (shortcutSlides(keys)) showToast(t('shortcut.slideHint'), 6000);
  };

  const rows = el('div', null, 'shortcutList');
  list.forEach((shortcut, i) => {
    const name = shortcutName(shortcut.keys, t);
    const label = shortcutLabel(shortcut.keys);
    const row = el('div', null, 'shortcutRow');
    const main = button('', 'shortcutMain', () => {
      const mods = SHORTCUT_MODS.map(([code]) => code);
      Object.assign(editor, {
        open: true, id: shortcut.id,
        mods: shortcut.keys.filter((code) => mods.includes(code)),
        key: shortcut.keys.find((code) => !mods.includes(code)) || '',
      });
      showEditor();
    });
    main.setAttribute('aria-label', t('shortcut.change', { name }));
    if (editor.open && editor.id === shortcut.id) row.classList.add('editing');
    main.append(face(shortcut.keys), el('span', name, 'shortcutName'));
    if (name !== label && shortcutIcon(shortcut.keys)) main.append(el('span', label, 'shortcutKeys'));
    row.append(main);
    const earlier = button('', 'shortcutTool', () => {
      const next = [...list];
      next.splice(i - 1, 2, list[i], list[i - 1]);
      save(next);
    });
    earlier.innerHTML = shortcutIconSvg('earlier');
    earlier.setAttribute('aria-label', t('shortcut.earlier', { name }));
    earlier.disabled = i === 0;
    const remove = button('', 'shortcutTool', () => {
      if (editor.id === shortcut.id) close();
      save(list.filter((s) => s.id !== shortcut.id));
    });
    remove.innerHTML = shortcutIconSvg('remove');
    remove.setAttribute('aria-label', t('shortcut.remove', { name }));
    row.append(earlier, remove);
    rows.append(row);
  });
  if (list.length) section.append(rows);

  if (editor.open) section.append(renderEditor());
  parent.append(section);
  return section;

  function renderEditor() {
    const box = el('div', null, 'shortcutEditor');
    const offers = COMMON_SHORTCUTS.filter((c) => !list.some((s) => sameKeys(s.keys, c.keys)));
    if (offers.length && !editor.id) {
      box.append(el('div', t('shortcut.common'), 'shortcutLabel'));
      const chips = el('div', null, 'shortcutChips');
      for (const { keys } of offers) {
        const chip = button('', 'shortcutChip', () => apply(keys));
        chip.append(face(keys), el('span', shortcutName(keys, t)));
        chips.append(chip);
      }
      box.append(chips);
    }
    box.append(el('div', t('shortcut.custom'), 'shortcutLabel'));
    const pick = el('div', null, 'shortcutPick');
    const mods = el('div', null, 'segmented shortcutMods');
    for (const [code, label] of SHORTCUT_MODS) {
      const b = button(label, '', () => {
        editor.mods = editor.mods.includes(code) ? editor.mods.filter((c) => c !== code) : [...editor.mods, code];
        b.setAttribute('aria-pressed', String(editor.mods.includes(code)));
        preview();
      });
      b.setAttribute('aria-pressed', String(editor.mods.includes(code)));
      b.setAttribute('aria-label', { Fn: 'fn', ControlLeft: 'Control', AltLeft: 'Option', ShiftLeft: 'Shift', MetaLeft: 'Command' }[code]);
      mods.append(b);
    }
    const select = el('select', null, 'menuSelect');
    select.setAttribute('aria-label', t('shortcut.key'));
    const none = el('option', t('shortcut.noKey'));
    none.value = '';
    select.append(none);
    for (const keys of SHORTCUT_KEYS) {
      select.append(el('hr'));
      for (const [code] of keys) {
        const option = el('option', keyMenuLabel(code, t));
        option.value = code;
        option.selected = code === editor.key;
        select.append(option);
      }
    }
    select.onchange = () => {
      editor.key = select.value;
      preview();
    };
    pick.append(mods, select);
    const actions = el('div', null, 'shortcutActions');
    const shown = el('output', '', 'shortcutPreview');
    const cancel = button(t('shortcut.cancel'), 'appAction', () => {
      close();
      redraw();
    });
    const done = button(t(editor.id ? 'shortcut.save' : 'shortcut.add'), 'appAction primary', () => {
      const keys = chosen();
      if (keys) apply(keys);
    });
    actions.append(shown, cancel, done);
    box.append(pick, actions);
    preview();
    return box;

    function chosen() {
      return shortcutKeys([...editor.mods, ...(editor.key ? [editor.key] : [])]);
    }
    function preview() {
      const keys = chosen();
      done.disabled = !keys;
      shown.textContent = keys ? shortcutName(keys, t) : t('shortcut.pick');
    }
  }
}
