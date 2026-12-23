import type { StartupMode } from '../main/clipboard/clipboard-types';

interface StartupPreferenceProps {
  value: StartupMode;
  onChange: (mode: StartupMode) => void;
  disabled?: boolean;
}

function StartupPreference({
  value,
  onChange,
  disabled = false,
}: StartupPreferenceProps) {
  return (
    <label className="startup-preference">
      <span>Start with Windows</span>
      <select
        value={value}
        disabled={disabled}
        onChange={(event) => {
          const mode = event.currentTarget.value;
          if (
            mode === 'automatic' ||
            mode === 'semi-auto' ||
            mode === 'manual'
          ) {
            onChange(mode);
          }
        }}
      >
        <option value="automatic">Automatic — start and monitor</option>
        <option value="semi-auto">Semi-auto — start paused</option>
        <option value="manual">Manual — do not start at sign-in</option>
      </select>
    </label>
  );
}

export default StartupPreference;
