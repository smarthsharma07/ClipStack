import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildEditableContextMenuTemplate,
  isBlockedProductionShortcut,
} from '../src/main/window-policy';

const keyDown = (
  key: string,
  mods: {
    control?: boolean;
    meta?: boolean;
    shift?: boolean;
    alt?: boolean;
  } = {},
) => ({
  type: 'keyDown' as const,
  key,
  control: mods.control ?? false,
  meta: mods.meta ?? false,
  shift: mods.shift ?? false,
  alt: mods.alt ?? false,
});

test('blocks developer-only shortcuts in production while preserving editing and app shortcuts', () => {
  assert.equal(isBlockedProductionShortcut(keyDown('F12')), true);
  assert.equal(
    isBlockedProductionShortcut(keyDown('I', { control: true, shift: true })),
    true,
  );
  assert.equal(
    isBlockedProductionShortcut(keyDown('j', { meta: true, shift: true })),
    true,
  );
  assert.equal(
    isBlockedProductionShortcut(keyDown('r', { control: true })),
    true,
  );
  assert.equal(
    isBlockedProductionShortcut(keyDown('R', { control: true, shift: true })),
    true,
  );

  // Normal editing and Quick Panel shortcuts must never be blocked
  assert.equal(
    isBlockedProductionShortcut(keyDown('c', { control: true })),
    false,
  );
  assert.equal(
    isBlockedProductionShortcut(keyDown('v', { control: true })),
    false,
  );
  assert.equal(
    isBlockedProductionShortcut(keyDown('x', { control: true })),
    false,
  );
  assert.equal(
    isBlockedProductionShortcut(keyDown('a', { control: true })),
    false,
  );
  assert.equal(
    isBlockedProductionShortcut(keyDown('z', { control: true })),
    false,
  );
  assert.equal(
    isBlockedProductionShortcut(keyDown('V', { control: true, shift: true })),
    false,
  );
});

test('builds minimal native context menu only for editable fields', () => {
  const editFlags = {
    canUndo: true,
    canRedo: false,
    canCut: true,
    canCopy: true,
    canPaste: true,
    canDelete: false,
    canSelectAll: true,
    canEditRichly: false,
  };

  assert.equal(
    buildEditableContextMenuTemplate({ isEditable: false, editFlags }),
    null,
  );

  const menu = buildEditableContextMenuTemplate({
    isEditable: true,
    editFlags,
  });
  assert.ok(menu);
  assert.deepEqual(
    menu.map((item) => item.role ?? item.type),
    [
      'undo',
      'redo',
      'separator',
      'cut',
      'copy',
      'paste',
      'separator',
      'selectAll',
    ],
  );
});
