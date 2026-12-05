/**
 * Kokogram Web Client Entry Point (HLD §1.7)
 */

import { initAppView } from './views/app.js';
import { initAuthView } from './views/auth.js';

document.addEventListener('DOMContentLoaded', () => {
  const appView = initAppView();
  initAuthView({ appView });
});
