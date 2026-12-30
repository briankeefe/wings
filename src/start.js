import {startIncidentView} from './incident-client.js';

if (location.pathname === '/diagnostics' || location.hash === '#/diagnostics') {
  startIncidentView();
} else {
  void import('./ui.js');
}
