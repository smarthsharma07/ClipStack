import type {
  ContextMenuParams,
  Input,
  MenuItemConstructorOptions,
} from 'electron';

/**
 * Returns true for developer-only keyboard shortcuts that must be blocked in
 * packaged production builds (F12, Ctrl/Cmd+Shift+I, Ctrl/Cmd+Shift+J,
 * Ctrl/Cmd+R, Ctrl/Cmd+Shift+R). Leaves editing shortcuts (Ctrl+C/V/X/A/Z)
 * and Ctrl+Shift+V untouched.
 */
export const isBlockedProductionShortcut = (
  input: Pick<Input, 'type' | 'key' | 'control' | 'meta' | 'shift' | 'alt'>,
): boolean => {
  if (input.type !== 'keyDown') {
    return false;
  }

  const key = input.key.toLowerCase();
  if (key === 'f12') {
    return true;
  }

  const hasModifier = input.control || input.meta;
  if (!hasModifier || input.alt) {
    return false;
  }

  if (input.shift && (key === 'i' || key === 'j')) {
    return true;
  }

  if (key === 'r') {
    return true;
  }

  return false;
};

/**
 * Builds a minimal native editing context menu for editable fields without
 * restoring the application-wide menu bar.
 */
export const buildEditableContextMenuTemplate = (
  params: Pick<ContextMenuParams, 'isEditable' | 'editFlags'>,
): MenuItemConstructorOptions[] | null => {
  if (!params.isEditable) {
    return null;
  }

  return [
    { role: 'undo', enabled: params.editFlags.canUndo },
    { role: 'redo', enabled: params.editFlags.canRedo },
    { type: 'separator' },
    { role: 'cut', enabled: params.editFlags.canCut },
    { role: 'copy', enabled: params.editFlags.canCopy },
    { role: 'paste', enabled: params.editFlags.canPaste },
    { type: 'separator' },
    { role: 'selectAll', enabled: params.editFlags.canSelectAll },
  ];
};
