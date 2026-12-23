import { useEffect, useState } from 'react';

function App() {
  const [electronVersion, setElectronVersion] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let isMounted = true;

    window.clipStack.getElectronVersion().then(
      (version) => {
        if (isMounted) {
          setElectronVersion(version);
        }
      },
      (reason: unknown) => {
        if (isMounted) {
          setError(
            reason instanceof Error
              ? reason.message
              : 'Unable to retrieve the Electron version',
          );
        }
      },
    );

    return () => {
      isMounted = false;
    };
  }, []);

  return (
    <div>
      <h1>ClipStack</h1>
      <p>
        Electron version:{' '}
        {error ? `Unavailable (${error})` : (electronVersion ?? 'Loading...')}
      </p>
    </div>
  );
}

export default App;
