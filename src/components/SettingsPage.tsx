import type {
  MonitoringStatus,
  StartupMode,
} from '../main/clipboard/clipboard-types';
import MonitoringControl from './MonitoringControl';
import StartupPreference from './StartupPreference';
import StorageSettingsSection from './StorageSettingsSection';

interface SettingsPageProps {
  startupMode: StartupMode | null;
  appVersion: string | null;
  electronVersion: string | null;
  error: string | null;
  success: string | null;
  isStartupUpdating: boolean;
  monitoringStatus: MonitoringStatus | null;
  isMonitoringUpdating: boolean;
  onMonitoringToggle: () => void;
  onStartupModeChange: (mode: StartupMode) => void;
}

function SettingsPage({
  startupMode,
  appVersion,
  electronVersion,
  error,
  success,
  isStartupUpdating,
  monitoringStatus,
  isMonitoringUpdating,
  onMonitoringToggle,
  onStartupModeChange,
}: SettingsPageProps) {
  return (
    <main className="settings-page">
      <header className="page-heading">
        <div>
          <p className="eyebrow">PREFERENCES</p>
          <h1>Settings</h1>
          <p className="page-context">Manage how ClipStack starts and runs.</p>
        </div>
      </header>

      {error && (
        <p className="error-message" role="alert">
          {error}
        </p>
      )}
      {success && (
        <p className="settings-success" role="status">
          {success}
        </p>
      )}

      <section className="settings-section" aria-labelledby="general-settings">
        <div className="settings-section-heading">
          <h2 id="general-settings">General</h2>
          <p>Startup and application information.</p>
        </div>
        <div className="settings-row">
          <div>
            <h3>Windows startup</h3>
            <p>
              Manual starts only when opened. Semi-auto starts paused. Automatic
              starts monitoring at sign-in.
            </p>
          </div>
          {startupMode ? (
            <StartupPreference
              value={startupMode}
              disabled={isStartupUpdating}
              onChange={onStartupModeChange}
            />
          ) : (
            <span className="settings-loading">Loading preference…</span>
          )}
        </div>
        <div className="settings-row">
          <div>
            <h3>Default retention</h3>
            <p>Temporary clips expire after 24 hours. Pinned clips are kept.</p>
          </div>
          <span className="settings-value">24 hours</span>
        </div>
        <div className="settings-row">
          <div>
            <h3>Application version</h3>
            <p>Installed ClipStack application version.</p>
          </div>
          <span className="settings-value">{appVersion ?? 'Loading…'}</span>
        </div>
        <div className="settings-row">
          <div>
            <h3>Electron runtime</h3>
            <p>Runtime version used by this desktop application.</p>
          </div>
          <span className="settings-value">
            {electronVersion ?? 'Loading…'}
          </span>
        </div>
      </section>

      <section
        className="settings-section"
        aria-labelledby="monitoring-settings"
      >
        <div className="settings-section-heading">
          <h2 id="monitoring-settings">Monitoring</h2>
          <p>
            Pause or resume clipboard capture. Windows lock and storage
            protection pauses cannot be overridden here.
          </p>
        </div>
        <div className="monitoring-settings-control">
          <MonitoringControl
            status={monitoringStatus}
            onToggle={onMonitoringToggle}
            busy={isMonitoringUpdating}
          />
        </div>
      </section>

      <StorageSettingsSection />

      <section className="settings-section" aria-labelledby="backup-settings">
        <div className="settings-section-heading">
          <h2 id="backup-settings">Backup and Recovery</h2>
          <p>
            Backup creation and restore controls are not available in this
            build.
          </p>
        </div>
      </section>

      <section className="settings-section" aria-labelledby="privacy-settings">
        <div className="settings-section-heading">
          <h2 id="privacy-settings">Privacy and Security</h2>
          <p>
            Encryption and recovery controls are not presented as available
            settings here.
          </p>
        </div>
      </section>

      <footer className="settings-footer">ClipStack desktop settings</footer>
    </main>
  );
}

export default SettingsPage;
