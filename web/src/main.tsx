import { Component, ReactNode, StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import './styles.css';

/**
 * Without this, an error thrown while a chart mounts unmounts the entire tree and
 * the page goes completely blank (which is how a missing ECharts GridComponent
 * presented itself: HTTP 200 everywhere, nothing on screen, no clue for the user).
 */
class ErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  render() {
    if (this.state.error) {
      return (
        <div className="page">
          <h1>Weather Station</h1>
          <div className="error">
            The dashboard failed to render: {this.state.error.message}. Try reloading; if it
            keeps happening, check the browser console.
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </StrictMode>,
);
