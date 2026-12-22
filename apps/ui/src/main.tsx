import { render } from 'preact';
import { App } from './app/App';
import { signInLanding } from './app/router';
import { applyTheme, preferredTheme } from './theme/apply';
import './styles.css';

const landing = signInLanding(window.location.pathname, window.location.hash);
if (landing) history.replaceState(null, '', landing);

applyTheme(preferredTheme());
render(<App />, document.getElementById('app')!);
