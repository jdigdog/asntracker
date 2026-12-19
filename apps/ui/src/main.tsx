import { render } from 'preact';
import { App } from './app/App';
import { applyTheme, preferredTheme } from './theme/apply';
import './styles.css';

applyTheme(preferredTheme());
render(<App />, document.getElementById('app')!);
