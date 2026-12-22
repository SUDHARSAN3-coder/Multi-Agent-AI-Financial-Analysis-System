// app.js — MarketPulse application bootstrap
import { initSessions } from './sessions.js';
import { initNavigation } from './navigation.js';

document.addEventListener('DOMContentLoaded', () => {
  // 1. Load sessions from localStorage
  initSessions();

  // 2. Init Lucide icons
  if (typeof lucide !== 'undefined') lucide.createIcons();

  // 3. Start router
  initNavigation();

  // 4. Mobile nav drawer
  const navToggle = document.getElementById('nav-toggle');
  const navDrawer = document.getElementById('nav-drawer');
  const navDrawerOverlay = document.getElementById('nav-drawer-overlay');

  if (navToggle && navDrawer) {
    navToggle.addEventListener('click', () => {
      const open = navDrawer.classList.toggle('drawer-open');
      navToggle.setAttribute('aria-expanded', String(open));
      if (navDrawerOverlay) navDrawerOverlay.classList.toggle('drawer-overlay-visible', open);
    });

    if (navDrawerOverlay) {
      navDrawerOverlay.addEventListener('click', closeDrawer);
    }

    document.addEventListener('keydown', e => {
      if (e.key === 'Escape') closeDrawer();
    });

    navDrawer.querySelectorAll('.nav-link').forEach(link => {
      link.addEventListener('click', closeDrawer);
    });
  }

  function closeDrawer() {
    if (navDrawer) navDrawer.classList.remove('drawer-open');
    if (navToggle) navToggle.setAttribute('aria-expanded', 'false');
    if (navDrawerOverlay) navDrawerOverlay.classList.remove('drawer-overlay-visible');
  }
});
