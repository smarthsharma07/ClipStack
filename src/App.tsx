import ClipboardPanel from './components/ClipboardPanel';
import MainWindow from './components/MainWindow';
import RecoveryPage from './components/RecoveryPage';

function App() {
  const params = new URLSearchParams(window.location.search);
  if (params.get('panel') === '1') {
    return <ClipboardPanel />;
  }
  if (params.get('recovery') === '1') {
    return <RecoveryPage />;
  }
  return <MainWindow />;
}

export default App;
