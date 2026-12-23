import ClipboardPanel from './components/ClipboardPanel';
import MainWindow from './components/MainWindow';

function App() {
  const isPanel =
    new URLSearchParams(window.location.search).get('panel') === '1';
  return isPanel ? <ClipboardPanel /> : <MainWindow />;
}

export default App;
