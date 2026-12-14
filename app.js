/* ============================================================================
   Advance POS — Modular Vanilla JavaScript Client
   Handles API Communication, Auth & RBAC, Barcode Scanning, Cart Engine,
   80mm Thermal Receipt Rendering, CRUD Modals, SVG Charting, & Offline Sync.
   Copyright (c) 2026 A Sairam Kumar Patro
   Licensed under the MIT License (see LICENSE)
   ============================================================================ */

'use strict';

/* ============================================================================
 * 1. CONFIG & STATE
 * ========================================================================== */

const STORAGE_KEYS = {
  API_URL: 'pos_api_url',
  TOKEN: 'pos_auth_token',
  USER: 'pos_user',
  SETTINGS: 'pos_settings',
  PRODUCTS: 'pos_products_cache',
  CART: 'pos_cart',
  HELD_ORDERS: 'pos_held_orders',
  PENDING_SALES: 'pos_pending_sales'
};

const ROLE_DISCOUNT_CAP = {
  ADMIN: 100,
  MANAGER: 25,
  CASHIER: 5
};

const CURRENCY_SYMBOLS = {
  USD: '$',
  EUR: '€',
  GBP: '£',
  INR: '₹',
  AUD: 'A$',
  CAD: 'C$'
};

const LOCKED_API_URL = 'https://script.google.com/macros/s/AKfycbzuEjbjwtZpPpTfSPNOsPxDO4hGl93gBtZkprvzeTlLSTSg8z_-2XLZ56WFBgb-FgS2/exec';

const state = {
  apiUrl: LOCKED_API_URL,
  token: loadStorage(STORAGE_KEYS.TOKEN, ''),
  user: loadStorage(STORAGE_KEYS.USER, null),
  settings: loadStorage(STORAGE_KEYS.SETTINGS, {
    shop_name: 'Demo Shop',
    currency: 'USD',
    tax_rate: 5,
    shop_address: '',
    shop_phone: '',
    shop_gstin: '',
    receipt_footer: 'Thank you for shopping with us!',
    upi_id: ''
  }),
  products: loadStorage(STORAGE_KEYS.PRODUCTS, []),
  dashboard: null,
  salesHistory: [],
  usersList: [],
  cart: loadStorage(STORAGE_KEYS.CART, []),
  heldOrders: loadStorage(STORAGE_KEYS.HELD_ORDERS, []),
  pendingSales: loadStorage(STORAGE_KEYS.PENDING_SALES, []),
  activeView: 'terminal',
  activeCategory: 'ALL',
  searchQuery: '',
  paymentMethod: 'Cash',
  upiCashPart: 0,
  discountPct: 0,
  pinBuffer: '',
  isSyncingQueue: false,
  isCheckingOut: false,
  lastLatencyMs: null,
  inFlightRefresh: null,
  lastSyncAt: 0,
  autoSyncTimer: null,
  dashboardDirty: false,
  currentZReport: null,
  displayKey: '',
  upsellData: { pairs: {}, topItems: [] },
  displayPushTimer: null,
  lastPaidBannerUntil: 0
};

const CUSTOMER_DISPLAY_STORAGE_KEY = 'pos_live_customer_display_v1';
const customerBroadcast = typeof BroadcastChannel !== 'undefined'
  ? new BroadcastChannel('advance_pos_customer_display')
  : null;

function loadStorage(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    if (raw === null || raw === undefined) return fallback;
    if (typeof fallback === 'string') return raw === '' ? fallback : raw;
    return JSON.parse(raw);
  } catch (err) {
    return fallback;
  }
}

function saveStorage(key, value) {
  try {
    if (typeof value === 'string') {
      localStorage.setItem(key, value);
    } else {
      localStorage.setItem(key, JSON.stringify(value));
    }
  } catch (err) {
    // Ignore storage quota errors cleanly
  }
}

/* ============================================================================
 * 2. UTILITIES & FORMATTING
 * ========================================================================== */

function formatMoney(amount) {
  const num = Number(amount) || 0;
  const code = (state.settings && state.settings.currency) || 'USD';
  const symbol = CURRENCY_SYMBOLS[code] || (code + ' ');
  return symbol + num.toFixed(2);
}

function roundMoney(num) {
  return Math.round((Number(num) + Number.EPSILON) * 100) / 100;
}

function formatDateTime(isoStr) {
  if (!isoStr) return '--';
  const d = new Date(isoStr);
  if (isNaN(d.getTime())) return String(isoStr);
  return d.toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit'
  });
}

function isSafeHttpUrl(url) {
  if (!url) return false;
  try {
    const parsed = new URL(String(url).trim());
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch (e) {
    return false;
  }
}

function getInitials(name) {
  const parts = String(name || 'US').trim().split(/\s+/);
  if (parts.length >= 2) {
    return (parts[0][0] + parts[1][0]).toUpperCase();
  }
  return String(name || 'US').slice(0, 2).toUpperCase();
}

function roleBadgeClass(role) {
  const r = String(role || 'CASHIER').toUpperCase();
  if (r === 'ADMIN') return 'role-badge role-badge--admin';
  if (r === 'MANAGER') return 'role-badge role-badge--manager';
  return 'role-badge role-badge--cashier';
}

function showToast(message, type = 'info') {
  const container = document.getElementById('toast-container');
  if (!container) return;
  const el = document.createElement('div');
  el.className = 'toast' + (type === 'success' ? ' toast--success' : type === 'error' ? ' toast--error' : '');
  el.textContent = message;
  container.appendChild(el);
  setTimeout(() => {
    el.remove();
  }, 3600);
}

function createEl(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined && text !== null) el.textContent = String(text);
  return el;
}

/* ============================================================================
 * 3. API CLIENT (CORS-SAFE text/plain JSON + LATENCY + AUTO-LOGOUT)
 * ========================================================================== */

async function apiCall(action, payload = {}, options = {}) {
  const targetUrl = String(options.apiUrlOverride || state.apiUrl || '').trim();
  if (!targetUrl) {
    const err = new Error('Google Apps Script Web App URL is not configured.');
    err.isConfigError = true;
    throw err;
  }

  const bodyObj = Object.assign({}, payload, {
    action: action,
    token: options.skipToken ? '' : (state.token || '')
  });

  const t0 = performance.now();
  let response;
  try {
    response = await fetch(targetUrl, {
      method: 'POST',
      redirect: 'follow',
      headers: {
        'Content-Type': 'text/plain;charset=utf-8'
      },
      body: JSON.stringify(bodyObj)
    });
  } catch (netErr) {
    setApiConnectionStatus(false, null);
    const err = new Error('Network unreachable. Working in offline mode.');
    err.isNetworkError = true;
    throw err;
  }

  const latency = Math.max(1, Math.round(performance.now() - t0));
  state.lastLatencyMs = latency;

  const rawText = await response.text();
  let data;
  try {
    data = JSON.parse(rawText);
  } catch (parseErr) {
    setApiConnectionStatus(false, null);
    if (rawText.trim().startsWith('<')) {
      throw new Error('Apps Script returned HTML instead of JSON. Verify deployment "Who has access: Anyone".');
    }
    throw new Error('Invalid JSON response from Apps Script endpoint.');
  }

  setApiConnectionStatus(true, latency);

  if (response.status === 401 || data.status === 401) {
    if (!options.skipAuthReset) {
      forceLogout(data.error || 'Session expired. Please sign in again.');
    }
    throw new Error(data.error || 'Unauthorized');
  }

  if (!data.success) {
    const err = new Error(data.error || 'Request failed.');
    err.status = data.status || response.status;
    throw err;
  }

  return data;
}

function setApiConnectionStatus(online, latencyMs) {
  const pill = document.getElementById('status-api-pill');
  const text = document.getElementById('status-api-text');
  if (pill && text) {
    const dot = pill.querySelector('.status-dot');
    if (online) {
      pill.className = 'status-pill status-pill--online';
      if (dot) dot.className = 'status-dot status-dot--ok';
      text.textContent = latencyMs !== null ? `API Connected (${latencyMs}ms)` : 'API Connected';
    } else {
      pill.className = 'status-pill status-pill--offline';
      if (dot) dot.className = 'status-dot status-dot--err';
      text.textContent = 'Offline Mode';
    }
  }
}

/* ============================================================================
 * 4. AUTH & RBAC ENGINE
 * ========================================================================== */

function initAuthUI() {
  const usernameInput = document.getElementById('login-username');
  const submitBtn = document.getElementById('login-submit-btn');

  // Demo Credential Quick-Fill Buttons
  document.querySelectorAll('.demo-cred-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (usernameInput) usernameInput.value = btn.dataset.demoUser || '';
      state.pinBuffer = btn.dataset.demoPin || '';
      renderPinDots();
      clearAuthError();
    });
  });

  // Numeric PIN Pad Buttons
  document.querySelectorAll('.pin-key').forEach((btn) => {
    btn.addEventListener('click', () => {
      const digit = btn.dataset.pinKey;
      const action = btn.dataset.pinAction;
      clearAuthError();
      if (digit !== undefined) {
        if (state.pinBuffer.length < 6) {
          state.pinBuffer += digit;
          renderPinDots();
        }
      } else if (action === 'clear') {
        state.pinBuffer = '';
        renderPinDots();
      } else if (action === 'backspace') {
        state.pinBuffer = state.pinBuffer.slice(0, -1);
        renderPinDots();
      }
    });
  });

  if (submitBtn) {
    submitBtn.addEventListener('click', attemptLogin);
  }

  // Keyboard PIN entry while auth overlay is active
  document.addEventListener('keydown', (e) => {
    const authOverlay = document.getElementById('auth-overlay');
    if (!authOverlay || authOverlay.hidden) return;

    const activeTag = document.activeElement ? document.activeElement.tagName : '';
    const activeId = document.activeElement ? document.activeElement.id : '';
    if (activeTag === 'INPUT' && activeId === 'login-username') {
      if (e.key === 'Enter') {
        e.preventDefault();
        attemptLogin();
      }
      return;
    }

    if (/^\d$/.test(e.key)) {
      e.preventDefault();
      if (state.pinBuffer.length < 6) {
        state.pinBuffer += e.key;
        renderPinDots();
        clearAuthError();
      }
    } else if (e.key === 'Backspace') {
      e.preventDefault();
      state.pinBuffer = state.pinBuffer.slice(0, -1);
      renderPinDots();
    } else if (e.key === 'Escape') {
      state.pinBuffer = '';
      renderPinDots();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      attemptLogin();
    }
  });
}

function renderPinDots() {
  const container = document.getElementById('pin-dots');
  if (!container) return;
  const totalDots = Math.max(4, state.pinBuffer.length);
  container.replaceChildren();
  for (let i = 0; i < totalDots; i++) {
    const dot = document.createElement('span');
    dot.className = 'pin-dot' + (i < state.pinBuffer.length ? ' is-filled' : '');
    container.appendChild(dot);
  }
}

function showAuthError(msg) {
  const el = document.getElementById('auth-error-msg');
  if (!el) return;
  el.textContent = msg;
  el.hidden = false;
}

function clearAuthError() {
  const el = document.getElementById('auth-error-msg');
  if (el) {
    el.textContent = '';
    el.hidden = true;
  }
}

async function attemptLogin() {
  clearAuthError();
  const username = String(document.getElementById('login-username').value || '').trim().toLowerCase();
  const pin = state.pinBuffer;

  if (!state.apiUrl) {
    showAuthError('API endpoint is not configured.');
    return;
  }
  if (!username) {
    showAuthError('Enter a username.');
    return;
  }
  if (!/^\d{4,6}$/.test(pin)) {
    showAuthError('Enter your 4 to 6 digit numeric PIN.');
    return;
  }

  const btn = document.getElementById('login-submit-btn');
  if (btn) btn.disabled = true;

  try {
    const res = await apiCall('login', { username, pin }, { skipToken: true, skipAuthReset: true });
    state.token = res.token;
    state.user = res.user;
    if (res.settings) {
      state.settings = res.settings;
      saveStorage(STORAGE_KEYS.SETTINGS, state.settings);
    }
    state.pinBuffer = '';
    renderPinDots();
    saveStorage(STORAGE_KEYS.TOKEN, state.token);
    saveStorage(STORAGE_KEYS.USER, state.user);

    enterAuthenticatedShell();
    showToast(`Welcome, ${state.user.fullName} (${state.user.role})`, 'success');
  } catch (err) {
    state.pinBuffer = '';
    renderPinDots();
    showAuthError(err.message);
  } finally {
    if (btn) btn.disabled = false;
  }
}

function enterAuthenticatedShell() {
  const authOverlay = document.getElementById('auth-overlay');
  const appShell = document.getElementById('app-shell');
  if (authOverlay) authOverlay.hidden = true;
  if (appShell) appShell.hidden = false;

  // Render cached catalog immediately (0ms) while syncing fresh data in background
  applySettingsToUI();
  renderCategoryFilterPills();
  renderCatalogGrid();
  renderFeaturedGrid();
  applyRBAC({ skipViewFetch: true });

  refreshStoreData({ force: true, forceDashboard: state.activeView === 'dashboard' });
  startAutoSyncLoop();
  if (state.pendingSales.length > 0) {
    syncPendingSales();
  }
}

async function logoutUser(isLockOnly = false) {
  if (state.token && state.apiUrl) {
    try {
      await apiCall('logout', {}, { skipAuthReset: true });
    } catch (e) {
      // Ignore network errors on logout
    }
  }
  forceLogout(isLockOnly ? '' : 'Signed out.');
}

function forceLogout(toastMsg) {
  state.token = '';
  state.user = null;
  state.pinBuffer = '';
  state.discountPct = 0;
  state.dashboard = null;
  state.salesHistory = [];
  state.usersList = [];
  state.activeView = 'terminal';
  state.activeCategory = 'ALL';
  state.searchQuery = '';
  state.dashboardDirty = false;
  state.currentZReport = null;
  state.upiCashPart = 0;
  stopAutoSyncLoop();
  localStorage.removeItem(STORAGE_KEYS.TOKEN);
  localStorage.removeItem(STORAGE_KEYS.USER);

  document.querySelectorAll('dialog[open]').forEach((d) => d.close());
  ['global-search-input', 'products-table-search', 'sales-search-input', 'sales-start-date', 'sales-end-date', 'zreport-counted-cash', 'zreport-date-input'].forEach((id) => {
    const inp = document.getElementById(id);
    if (inp) inp.value = '';
  });
  const openingInp = document.getElementById('zreport-opening-cash');
  if (openingInp) openingInp.value = '0';
  ['sales-history-body', 'users-table-body', 'dashboard-recent-sales-body'].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.replaceChildren();
  });

  const authOverlay = document.getElementById('auth-overlay');
  const appShell = document.getElementById('app-shell');
  if (appShell) appShell.hidden = true;
  if (authOverlay) authOverlay.hidden = false;

  renderPinDots();
  clearAuthError();

  if (toastMsg) {
    showToast(toastMsg, 'error');
  }
}

/**
 * Enforces RBAC across navigation, view panes, role badges, and discount caps.
 */
function applyRBAC(opts = {}) {
  if (!state.user) return;
  const role = String(state.user.role || 'CASHIER').toUpperCase();
  const maxDisc = ROLE_DISCOUNT_CAP[role] !== undefined ? ROLE_DISCOUNT_CAP[role] : 0;

  // Toggle visibility of all elements annotated with data-roles
  document.querySelectorAll('[data-roles]').forEach((el) => {
    const allowed = String(el.dataset.roles || '').split(',').map((s) => s.trim().toUpperCase());
    const hasAccess = allowed.includes(role);
    if (el.classList.contains('view-pane')) {
      if (!hasAccess && state.activeView === el.id.replace('view-', '')) {
        state.activeView = 'terminal';
      }
      return;
    }
    el.hidden = !hasAccess;
  });

  // Update Topbar User Pill
  const avatarEl = document.getElementById('topbar-user-avatar');
  const nameEl = document.getElementById('topbar-user-name');
  const roleEl = document.getElementById('topbar-user-role');
  if (avatarEl) avatarEl.textContent = getInitials(state.user.fullName);
  if (nameEl) nameEl.textContent = state.user.fullName;
  if (roleEl) {
    roleEl.textContent = role;
    roleEl.className = roleBadgeClass(role);
  }

  // Update Wallet Card & Discount Cap UI
  const capBadge = document.getElementById('shift-role-cap-label');
  const walletRole = document.getElementById('wallet-operator-tag');
  const walletNum = document.getElementById('wallet-card-number');
  const discCapNum = document.getElementById('discount-cap-num');
  const discInput = document.getElementById('cart-discount-input');
  const salesSub = document.getElementById('sales-scope-subtitle');

  if (capBadge) capBadge.textContent = `Max Disc: ${maxDisc}%`;
  if (walletRole) walletRole.textContent = `${role} SHIFT`;
  if (walletNum) walletNum.textContent = `•••• •••• ${state.user.userId || 'USR'}`;
  if (discCapNum) discCapNum.textContent = String(maxDisc);
  if (discInput) {
    discInput.max = String(maxDisc);
    if (state.discountPct > maxDisc) {
      state.discountPct = maxDisc;
      discInput.value = String(maxDisc);
    }
  }
  if (salesSub) {
    salesSub.textContent = role === 'CASHIER'
      ? 'Cashier Scope: Showing your own transactions for reprint'
      : 'Full Store Scope: All staff sales & receipt reprints';
  }

  switchView(state.activeView, { skipFetch: Boolean(opts.skipViewFetch) });
  updateCartUI();
}

/* ============================================================================
 * 5. NAVIGATION & MOBILE DRAWER
 * ========================================================================== */

function switchView(viewName, opts = {}) {
  if (!state.user) return;
  const role = String(state.user.role || 'CASHIER').toUpperCase();
  const targetSection = document.getElementById(`view-${viewName}`);
  if (!targetSection) return;

  const allowed = String(targetSection.dataset.roles || '').split(',').map((s) => s.trim().toUpperCase());
  if (!allowed.includes(role)) {
    showToast('Insufficient permissions for that view.', 'error');
    viewName = 'terminal';
  }

  state.activeView = viewName;

  document.querySelectorAll('.view-pane').forEach((pane) => {
    const isTarget = pane.id === `view-${viewName}`;
    pane.hidden = !isTarget;
    pane.classList.toggle('is-active', isTarget);
  });

  document.querySelectorAll('[data-nav]').forEach((btn) => {
    if (btn.classList.contains('nav-rail-btn') || btn.classList.contains('drawer-nav-item')) {
      btn.classList.toggle('is-active', btn.dataset.nav === viewName);
    }
  });

  if (opts.skipFetch) return;

  // Auto-sync live Google Sheets changes on view navigation
  if (viewName === 'dashboard') {
    renderDashboard();
    refreshStoreData({ force: true, forceDashboard: true, silent: true });
  } else if (viewName === 'terminal') {
    if (Date.now() - state.lastSyncAt > 2500) {
      refreshStoreData({ force: true, silent: true });
    }
  } else if (viewName === 'products') {
    renderProductsTable();
    if (Date.now() - state.lastSyncAt > 2500) {
      refreshStoreData({ force: true, silent: true });
    }
  } else if (viewName === 'sales') {
    loadSalesHistory();
  } else if (viewName === 'users') {
    loadUsersList();
  } else if (viewName === 'settings') {
    populateSettingsForm();
  }
}

function initNavigation() {
  document.querySelectorAll('[data-nav]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.dataset.nav;
      if (target) {
        switchView(target);
        closeMobileDrawer();
      }
    });
  });

  const lockBtns = [
    document.getElementById('rail-lock-btn'),
    document.getElementById('topbar-lock-btn'),
    document.getElementById('drawer-lock-btn')
  ];
  lockBtns.forEach((btn) => {
    if (btn) btn.addEventListener('click', () => {
      closeMobileDrawer();
      logoutUser(true);
    });
  });

  const logoutBtns = [
    document.getElementById('rail-logout-btn'),
    document.getElementById('topbar-logout-btn'),
    document.getElementById('drawer-logout-btn')
  ];
  logoutBtns.forEach((btn) => {
    if (btn) btn.addEventListener('click', () => {
      closeMobileDrawer();
      logoutUser(false);
    });
  });

  initMobileDrawer();
}

let closeMobileDrawer = () => {};

function initMobileDrawer() {
  const drawer = document.getElementById('mobile-nav-drawer');
  const openBtn = document.getElementById('mobile-drawer-open-btn');
  const closeBtn = document.getElementById('mobile-drawer-close-btn');
  if (!drawer || !openBtn || !closeBtn) return;

  const scroller = drawer.querySelector('.Drawer-scroller');
  const sheet = drawer.querySelector('.Drawer-sheet');

  async function openDrawer() {
    drawer.showModal();
    if (!CSS.supports('scroll-initial-target', 'nearest')) {
      scroller.scrollTo({ left: scroller.offsetWidth, behavior: 'instant' });
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    }
    scroller.scrollTo({ left: 0, behavior: 'auto' });
  }

  closeMobileDrawer = function () {
    if (!drawer.open) return;
    scroller.scrollTo({ left: scroller.offsetWidth, behavior: 'auto' });
  };

  const visibleThreshold = 1 / Math.max(window.innerWidth, 320);
  const observer = new IntersectionObserver(
    (entries) => {
      const entry = entries[entries.length - 1];
      if (entry.intersectionRatio < visibleThreshold && drawer.open) {
        drawer.close();
        openBtn.setAttribute('aria-expanded', 'false');
      }
      if (entry.intersectionRatio === 1) {
        openBtn.setAttribute('aria-expanded', 'true');
      }
    },
    { root: drawer, threshold: [visibleThreshold, 1] }
  );
  observer.observe(sheet);

  if (!CSS.supports('animation-timeline: scroll()')) {
    scroller.addEventListener('scroll', () => {
      const ratio = 1 - scroller.scrollLeft / Math.max(sheet.offsetWidth, 1);
      drawer.style.setProperty('--drawer-backdrop', String(ratio));
    });
  }

  openBtn.addEventListener('click', openDrawer);
  closeBtn.addEventListener('click', closeMobileDrawer);
  drawer.addEventListener('click', (event) => {
    if (!sheet.contains(event.target)) closeMobileDrawer();
  });
  drawer.addEventListener('cancel', (event) => {
    if (event.cancelable) {
      event.preventDefault();
      closeMobileDrawer();
    }
  });
}

/* ============================================================================
 * 6. DATA LOADING & SYNC
 * ========================================================================== */

function setSyncPillState(syncing) {
  const pill = document.getElementById('status-sync-pill');
  if (!pill) return;
  const span = pill.querySelector('span:last-child');
  if (span) {
    span.textContent = syncing ? 'Syncing...' : 'Live Sync';
  }
}

async function refreshStoreData(opts = {}) {
  if (!state.token || !state.apiUrl) return;
  if (state.inFlightRefresh) {
    if (!opts.force) {
      return state.inFlightRefresh;
    }
    try { await state.inFlightRefresh; } catch (e) {}
  }

  const isPrivileged = state.user && (state.user.role === 'ADMIN' || state.user.role === 'MANAGER');
  const includeDashboard = isPrivileged || Boolean(opts.forceDashboard || state.activeView === 'dashboard');
  const forceRefresh = Boolean(opts.force);
  setSyncPillState(true);

  state.inFlightRefresh = (async () => {
    try {
      const res = await apiCall('get_data', { includeDashboard, forceRefresh });
      if (res.settings) {
        state.settings = res.settings;
        saveStorage(STORAGE_KEYS.SETTINGS, state.settings);
        applySettingsToUI();
      }
      if (Array.isArray(res.products)) {
        state.products = res.products;
        saveStorage(STORAGE_KEYS.PRODUCTS, state.products);
        sanitizeCartAgainstProducts();
      }
      if (res.dashboard) {
        state.dashboard = res.dashboard;
        state.dashboardDirty = false;
      }
      if (res.user) {
        state.user = res.user;
        saveStorage(STORAGE_KEYS.USER, state.user);
      }
      if (res.displayKey) {
        state.displayKey = res.displayKey;
      }
      if (res.upsell) {
        state.upsellData = res.upsell;
      }
      state.lastSyncAt = Date.now();

      renderCategoryFilterPills();
      renderCatalogGrid();
      renderFeaturedGrid();
      updateCartUI();

      if (state.activeView === 'dashboard') renderDashboard();
      if (state.activeView === 'products') renderProductsTable();
      if (state.activeView === 'settings') populateSettingsForm();
    } catch (err) {
      renderCategoryFilterPills();
      renderCatalogGrid();
      renderFeaturedGrid();
      updateCartUI();
      if (state.activeView === 'dashboard') renderDashboard();
      if (!opts.silent) {
        if (err.isNetworkError) {
          showToast('Offline mode: showing cached data.', 'info');
        } else {
          showToast(err.message, 'error');
        }
      }
    } finally {
      state.inFlightRefresh = null;
      setSyncPillState(false);
    }
  })();

  return state.inFlightRefresh;
}

function startAutoSyncLoop() {
  stopAutoSyncLoop();
  state.autoSyncTimer = setInterval(() => {
    if (!state.token || document.hidden || state.isCheckingOut) return;
    if (document.querySelector('dialog[open]')) return;
    if (Date.now() - state.lastSyncAt < 10000) return;
    refreshStoreData({ force: true, silent: true });
    if (state.activeView === 'sales') {
      loadSalesHistory({ silent: true });
    }
  }, 15000);
}

function stopAutoSyncLoop() {
  if (state.autoSyncTimer) {
    clearInterval(state.autoSyncTimer);
    state.autoSyncTimer = null;
  }
}

function applySettingsToUI() {
  const shopName = (state.settings && state.settings.shop_name) || 'Demo Shop';
  const taxRate = Number((state.settings && state.settings.tax_rate) ?? 5);

  const authShop = document.getElementById('auth-shop-name');
  const topShop = document.getElementById('topbar-shop-name');
  const taxLbl = document.getElementById('cart-tax-rate-label');

  if (authShop) authShop.textContent = `${shopName} POS`;
  if (topShop) topShop.textContent = shopName;
  if (taxLbl) taxLbl.textContent = String(taxRate);
}

/* ============================================================================
 * 7. SALE TERMINAL, CATALOG GRID, & BARCODE SCANNER ENGINE
 * ========================================================================== */

function renderCategoryFilterPills() {
  const container = document.getElementById('category-filter-pills');
  if (!container) return;

  const categories = ['ALL'];
  state.products.forEach((p) => {
    const c = String(p.category || 'General').trim();
    if (c && !categories.includes(c)) categories.push(c);
  });

  container.replaceChildren();
  categories.slice(0, 6).forEach((cat) => {
    const btn = createEl(
      'button',
      'cat-pill' + (state.activeCategory === cat ? ' is-active' : ''),
      cat === 'ALL' ? 'All Items' : cat
    );
    btn.type = 'button';
    btn.dataset.category = cat;
    btn.addEventListener('click', () => {
      state.activeCategory = cat;
      renderCategoryFilterPills();
      renderCatalogGrid();
    });
    container.appendChild(btn);
  });
}

function getFilteredProducts() {
  const q = String(state.searchQuery || '').trim().toLowerCase();
  return state.products.filter((p) => {
    const catMatch = state.activeCategory === 'ALL' || p.category === state.activeCategory;
    if (!catMatch) return false;
    if (!q) return true;
    return (
      String(p.name).toLowerCase().includes(q) ||
      String(p.barcode).toLowerCase().includes(q) ||
      String(p.category).toLowerCase().includes(q)
    );
  });
}

function buildProductThumbNode(product, fallbackClass, imgAlt) {
  if (isSafeHttpUrl(product.imageUrl)) {
    const img = document.createElement('img');
    img.src = String(product.imageUrl).trim();
    img.alt = imgAlt || product.name;
    img.loading = 'lazy';
    img.referrerPolicy = 'no-referrer';
    img.addEventListener('error', () => {
      img.replaceWith(createProductFallbackNode(product, fallbackClass));
    });
    return img;
  }
  return createProductFallbackNode(product, fallbackClass);
}

function createProductFallbackNode(product, className) {
  const wrap = createEl('div', className || 'product-thumb-fallback');
  const code = String(product.name || 'IT').slice(0, 2).toUpperCase();
  const titleSpan = createEl('span', '', code);
  const skuSmall = createEl('small', '', `#${product.barcode}`);
  wrap.appendChild(titleSpan);
  wrap.appendChild(skuSmall);
  return wrap;
}

function renderCatalogGrid() {
  const grid = document.getElementById('product-catalog-grid');
  const countSub = document.getElementById('catalog-count-sub');
  if (!grid) return;

  const list = getFilteredProducts();
  if (countSub) {
    countSub.textContent = `${list.length} item${list.length === 1 ? '' : 's'} shown`;
  }

  grid.replaceChildren();
  if (list.length === 0) {
    const empty = createEl('div', 'cart-empty-state', 'No matching products found.');
    empty.style.gridColumn = '1 / -1';
    grid.appendChild(empty);
    return;
  }

  list.forEach((product) => {
    const isOut = product.stock <= 0;
    const isLow = product.stock > 0 && product.stock < 5;

    const card = createEl('article', 'product-card' + (isOut ? ' is-out-of-stock' : ''));
    card.dataset.barcode = product.barcode;
    card.tabIndex = isOut ? -1 : 0;

    const thumbBox = createEl('div', 'product-thumb-box');
    thumbBox.appendChild(buildProductThumbNode(product, 'product-thumb-fallback', product.name));

    const pillClass = 'product-stock-pill' + (isOut ? ' product-stock-pill--out' : isLow ? ' product-stock-pill--low' : '');
    const pillText = isOut ? 'Out of Stock' : isLow ? `Low: ${product.stock}` : `★ ${product.stock} left`;
    thumbBox.appendChild(createEl('span', pillClass, pillText));

    const title = createEl('h4', 'product-card-title', product.name);

    const metaRow = createEl('div', 'product-card-meta');
    const stockInd = createEl('span', 'product-stock-indicator' + (isOut ? ' is-out' : isLow ? ' is-low' : ''));
    const dot = createEl('span', 'status-dot ' + (isOut ? 'status-dot--err' : isLow ? 'status-dot--warn' : 'status-dot--ok'));
    stockInd.appendChild(dot);
    stockInd.appendChild(document.createTextNode(isOut ? 'Empty' : isLow ? 'Low Stock' : 'In Stock'));

    const priceEl = createEl('span', 'product-card-price', formatMoney(product.price));
    metaRow.appendChild(stockInd);
    metaRow.appendChild(priceEl);

    const tagsRow = createEl('div', 'product-card-tags');
    tagsRow.appendChild(createEl('span', 'mini-tag', `#${product.barcode}`));
    tagsRow.appendChild(createEl('span', 'mini-add-pill', isOut ? 'Unavailable' : '+ Add'));

    card.appendChild(thumbBox);
    card.appendChild(title);
    card.appendChild(metaRow);
    card.appendChild(tagsRow);

    if (!isOut) {
      card.addEventListener('click', () => addToCart(product.barcode, false));
      card.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          addToCart(product.barcode, false);
        }
      });
    }

    grid.appendChild(card);
  });
}

function renderFeaturedGrid() {
  const grid = document.getElementById('featured-products-grid');
  if (!grid) return;

  const picks = state.products.filter((p) => p.stock > 0).slice(0, 3);
  grid.replaceChildren();

  picks.forEach((product, idx) => {
    const isHighlight = idx === 1; // Signature middle orange featured card
    const card = createEl('article', 'featured-card' + (isHighlight ? ' featured-card--highlight' : ''));

    const left = createEl('div', 'featured-card-left');
    left.appendChild(createEl('span', 'featured-eyebrow', isHighlight ? '★ Fast Mover' : 'Quick Pick'));
    left.appendChild(createEl('h4', 'featured-title', product.name));
    left.appendChild(createEl('span', 'featured-sub', `#${product.barcode} • ${product.stock} in stock`));

    const bottomRow = createEl('div', 'featured-bottom-row');
    bottomRow.appendChild(createEl('span', 'featured-price', formatMoney(product.price)));
    const plusBtn = createEl('button', 'circle-plus-btn', '+');
    plusBtn.type = 'button';
    plusBtn.ariaLabel = `Add ${product.name} to cart`;
    bottomRow.appendChild(plusBtn);

    left.appendChild(bottomRow);

    const thumb = createEl('div', 'featured-circle-thumb');
    thumb.appendChild(buildProductThumbNode(product, 'product-thumb-fallback', product.name));

    card.appendChild(left);
    card.appendChild(thumb);

    card.addEventListener('click', () => addToCart(product.barcode, false));
    grid.appendChild(card);
  });
}

function triggerScanFlash(barcode) {
  const card = document.querySelector(`.product-card[data-barcode="${CSS.escape(String(barcode))}"]`);
  if (!card) return;
  card.classList.remove('scan-flash');
  void card.offsetWidth;
  card.classList.add('scan-flash');
  card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

function initBarcodeScannerAndSearch() {
  const searchInput = document.getElementById('global-search-input');
  const heroScanBtn = document.getElementById('hero-focus-scan-btn');
  const viewAllBtn = document.getElementById('catalog-view-all-btn');
  const refreshBtn = document.getElementById('refresh-catalog-btn');

  if (searchInput) {
    searchInput.addEventListener('input', () => {
      state.searchQuery = searchInput.value;
      renderCatalogGrid();
    });

    searchInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        const val = String(searchInput.value || '').trim();
        if (!val) return;
        const exact = state.products.find((p) => p.barcode === val);
        if (exact) {
          e.preventDefault();
          addToCart(exact.barcode, true);
          searchInput.value = '';
          state.searchQuery = '';
          renderCatalogGrid();
        }
      }
    });
  }

  if (heroScanBtn && searchInput) {
    heroScanBtn.addEventListener('click', () => {
      searchInput.focus();
      searchInput.select();
    });
  }

  if (viewAllBtn) {
    viewAllBtn.addEventListener('click', () => {
      state.activeCategory = 'ALL';
      state.searchQuery = '';
      if (searchInput) searchInput.value = '';
      renderCategoryFilterPills();
      renderCatalogGrid();
    });
  }

  if (refreshBtn) {
    refreshBtn.addEventListener('click', async () => {
      await refreshStoreData({ force: true });
      showToast('Inventory synced with Google Sheets.', 'success');
    });
  }

  // Global rapid barcode scanner detector
  let scanBuffer = '';
  let lastKeyTime = 0;

  document.addEventListener('keydown', (e) => {
    const authOverlay = document.getElementById('auth-overlay');
    if (authOverlay && !authOverlay.hidden) return;
    if (document.querySelector('dialog[open]')) return;

    const activeTag = document.activeElement ? document.activeElement.tagName : '';
    if (activeTag === 'INPUT' || activeTag === 'TEXTAREA' || activeTag === 'SELECT') {
      return;
    }

    const now = Date.now();
    if (now - lastKeyTime > 80) {
      scanBuffer = '';
    }
    lastKeyTime = now;

    if (e.key === 'Enter') {
      if (scanBuffer.length >= 3) {
        const scanned = scanBuffer.trim();
        scanBuffer = '';
        const matched = state.products.find((p) => p.barcode === scanned);
        if (matched) {
          e.preventDefault();
          if (state.activeView !== 'terminal') switchView('terminal');
          addToCart(matched.barcode, true);
        } else {
          showToast(`Barcode "${scanned}" not found.`, 'error');
        }
      }
      scanBuffer = '';
    } else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      scanBuffer += e.key;
    }
  });
}

/* ============================================================================
 * 8. CART ENGINE & CHECKOUT
 * ========================================================================== */

function addToCart(barcode, fromScanner = false) {
  const product = state.products.find((p) => p.barcode === String(barcode));
  if (!product) {
    showToast('Product not found.', 'error');
    return;
  }
  if (product.stock <= 0) {
    showToast(`${product.name} is out of stock.`, 'error');
    return;
  }

  const existing = state.cart.find((c) => c.barcode === product.barcode);
  if (existing) {
    if (existing.qty >= product.stock) {
      showToast(`Stock limit reached for ${product.name} (${product.stock} available).`, 'error');
      return;
    }
    existing.qty += 1;
  } else {
    state.cart.push({
      barcode: product.barcode,
      name: product.name,
      price: Number(product.price),
      qty: 1,
      imageUrl: product.imageUrl || ''
    });
  }

  saveStorage(STORAGE_KEYS.CART, state.cart);
  updateCartUI();

  if (fromScanner) {
    triggerScanFlash(product.barcode);
    showToast(`Scanned: ${product.name}`, 'success');
  }
}

function updateCartQty(barcode, delta) {
  const idx = state.cart.findIndex((c) => c.barcode === barcode);
  if (idx === -1) return;

  const product = state.products.find((p) => p.barcode === barcode);
  const maxStock = product ? product.stock : 9999;
  const nextQty = state.cart[idx].qty + delta;

  if (nextQty <= 0) {
    state.cart.splice(idx, 1);
  } else if (nextQty > maxStock) {
    showToast(`Only ${maxStock} available for ${state.cart[idx].name}.`, 'error');
    return;
  } else {
    state.cart[idx].qty = nextQty;
  }

  saveStorage(STORAGE_KEYS.CART, state.cart);
  updateCartUI();
}

function clearCart() {
  state.cart = [];
  state.discountPct = 0;
  state.upiCashPart = 0;
  const discInput = document.getElementById('cart-discount-input');
  const cashInput = document.getElementById('cash-received-input');
  const upiCashInp = document.getElementById('upi-cash-part-input');
  const upiModalCashInp = document.getElementById('upi-modal-cash-input');
  if (discInput) discInput.value = '0';
  if (cashInput) cashInput.value = '';
  if (upiCashInp) upiCashInp.value = '';
  if (upiModalCashInp) upiModalCashInp.value = '';
  saveStorage(STORAGE_KEYS.CART, state.cart);
  updateCartUI();
}

function calculateCartTotals() {
  let subtotal = 0;
  let totalCount = 0;

  state.cart.forEach((item) => {
    const prod = state.products.find((p) => p.barcode === item.barcode);
    const unitPrice = prod ? Number(prod.price) : Number(item.price);
    item.price = unitPrice;
    subtotal = roundMoney(subtotal + unitPrice * item.qty);
    totalCount += item.qty;
  });

  const role = state.user ? String(state.user.role || 'CASHIER').toUpperCase() : 'CASHIER';
  const maxCap = ROLE_DISCOUNT_CAP[role] !== undefined ? ROLE_DISCOUNT_CAP[role] : 0;
  const discountPct = Math.min(Math.max(0, Number(state.discountPct) || 0), maxCap);
  const discountAmount = roundMoney(subtotal * (discountPct / 100));
  const discountedSub = roundMoney(Math.max(0, subtotal - discountAmount));
  const taxRate = Number((state.settings && state.settings.tax_rate) ?? 5);
  const taxAmount = roundMoney(discountedSub * (taxRate / 100));
  const total = roundMoney(discountedSub + taxAmount);

  return { subtotal, totalCount, discountPct, discountAmount, taxRate, taxAmount, total };
}

function updateCartUI() {
  const listEl = document.getElementById('cart-items-list');
  const totals = calculateCartTotals();

  const walletCount = document.getElementById('wallet-cart-count');
  const walletTotal = document.getElementById('wallet-total-display');
  const subEl = document.getElementById('cart-subtotal-display');
  const discPctEl = document.getElementById('cart-discount-pct-label');
  const discAmtEl = document.getElementById('cart-discount-amount-display');
  const taxEl = document.getElementById('cart-tax-display');
  const totalEl = document.getElementById('cart-total-display');
  const heldCountEl = document.getElementById('held-count');

  if (walletCount) walletCount.textContent = `${totals.totalCount} pcs`;
  if (walletTotal) walletTotal.textContent = formatMoney(totals.total);
  if (subEl) subEl.textContent = formatMoney(totals.subtotal);
  if (discPctEl) discPctEl.textContent = String(totals.discountPct);
  if (discAmtEl) discAmtEl.textContent = `-${formatMoney(totals.discountAmount)}`;
  if (taxEl) taxEl.textContent = formatMoney(totals.taxAmount);
  if (totalEl) totalEl.textContent = formatMoney(totals.total);
  if (heldCountEl) heldCountEl.textContent = String(state.heldOrders.length);

  updateChangeDueDisplay(totals.total);
  updateCheckoutUpiQr(totals.total);
  renderCartUpsellSuggestion();
  publishCustomerDisplay('LIVE');

  if (!listEl) return;
  listEl.replaceChildren();

  if (state.cart.length === 0) {
    listEl.appendChild(createEl('div', 'cart-empty-state', 'Scan a barcode or tap an item to start billing.'));
    return;
  }

  state.cart.forEach((item) => {
    const row = createEl('div', 'cart-item-row');

    const left = createEl('div', 'cart-item-left');
    const thumb = createEl('div', 'cart-item-thumb');
    thumb.appendChild(buildProductThumbNode(item, '', item.name));

    const info = createEl('div', 'cart-item-info');
    info.appendChild(createEl('span', 'cart-item-name', item.name));
    info.appendChild(createEl('span', 'cart-item-price', formatMoney(roundMoney(item.price * item.qty))));
    left.appendChild(thumb);
    left.appendChild(info);

    const stepper = createEl('div', 'cart-stepper');
    const minusBtn = createEl('button', 'stepper-btn stepper-btn--minus', '−');
    minusBtn.type = 'button';
    minusBtn.addEventListener('click', () => updateCartQty(item.barcode, -1));

    const qtySpan = createEl('span', 'stepper-qty', String(item.qty));

    const plusBtn = createEl('button', 'stepper-btn stepper-btn--plus', '+');
    plusBtn.type = 'button';
    plusBtn.addEventListener('click', () => updateCartQty(item.barcode, 1));

    stepper.appendChild(minusBtn);
    stepper.appendChild(qtySpan);
    stepper.appendChild(plusBtn);

    row.appendChild(left);
    row.appendChild(stepper);
    listEl.appendChild(row);
  });
}

function updateChangeDueDisplay(total) {
  const cashInput = document.getElementById('cash-received-input');
  const changeEl = document.getElementById('change-due-display');
  if (!changeEl) return;

  if (state.paymentMethod !== 'Cash') {
    changeEl.textContent = formatMoney(0);
    return;
  }

  const received = Number(cashInput ? cashInput.value : 0) || 0;
  const change = Math.max(0, roundMoney(received - total));
  changeEl.textContent = formatMoney(change);
}

function initCheckoutControls() {
  // Payment tabs
  document.querySelectorAll('.payment-tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      state.paymentMethod = tab.dataset.payMethod || 'Cash';
      document.querySelectorAll('.payment-tab').forEach((t) => {
        const active = t === tab;
        t.classList.toggle('is-active', active);
        t.setAttribute('aria-selected', String(active));
      });
      const cashBox = document.getElementById('cash-tender-controls');
      const upiBox = document.getElementById('upi-tender-controls');
      if (cashBox) cashBox.hidden = state.paymentMethod !== 'Cash';
      if (upiBox) upiBox.hidden = state.paymentMethod !== 'UPI';
      updateCartUI();
      if (state.paymentMethod === 'UPI' && state.cart.length > 0) {
        openUpiPaymentModal();
      }
    });
  });

  // Partial Cash + UPI input synchronization
  const syncUpiCashPart = (rawVal, source) => {
    const totals = calculateCartTotals();
    let val = Number(rawVal);
    if (isNaN(val) || val < 0) val = 0;
    if (val > totals.total) {
      val = totals.total;
      showToast(`Cash part capped at bill total (${formatMoney(totals.total)}).`, 'info');
    }
    state.upiCashPart = roundMoney(val);

    const sideInp = document.getElementById('upi-cash-part-input');
    const modalInp = document.getElementById('upi-modal-cash-input');
    const formatted = state.upiCashPart > 0 ? String(state.upiCashPart) : '';
    if (source !== 'side' && sideInp) sideInp.value = formatted;
    if (source !== 'modal' && modalInp) modalInp.value = formatted;

    updateCheckoutUpiQr(totals.total);
    updateUpiModalDisplay(totals.total);
  };

  document.getElementById('upi-cash-part-input')?.addEventListener('input', (e) => {
    syncUpiCashPart(e.target.value, 'side');
  });

  document.getElementById('upi-modal-cash-input')?.addEventListener('input', (e) => {
    syncUpiCashPart(e.target.value, 'modal');
  });

  document.querySelectorAll('[data-upi-cash]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const add = Number(btn.dataset.upiCash || 0);
      if (add === 0) {
        syncUpiCashPart(0, 'chip');
      } else {
        syncUpiCashPart((state.upiCashPart || 0) + add, 'chip');
      }
    });
  });

  document.getElementById('open-upi-modal-btn')?.addEventListener('click', openUpiPaymentModal);
  document.getElementById('upi-modal-confirm-btn')?.addEventListener('click', () => {
    const dlg = document.getElementById('upi-payment-modal');
    if (dlg && dlg.open) dlg.close();
    completeSale();
  });

  // Quick Cash buttons
  document.querySelectorAll('.quick-cash-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const cashInput = document.getElementById('cash-received-input');
      if (!cashInput) return;
      const val = btn.dataset.cashVal;
      const totals = calculateCartTotals();
      cashInput.value = val === 'exact' ? totals.total.toFixed(2) : String(val);
      updateChangeDueDisplay(totals.total);
    });
  });

  const cashInput = document.getElementById('cash-received-input');
  if (cashInput) {
    cashInput.addEventListener('input', () => {
      updateChangeDueDisplay(calculateCartTotals().total);
    });
  }

  // Discount Input capped by RBAC Role
  const discInput = document.getElementById('cart-discount-input');
  if (discInput) {
    discInput.addEventListener('input', () => {
      const role = state.user ? String(state.user.role).toUpperCase() : 'CASHIER';
      const maxCap = ROLE_DISCOUNT_CAP[role] !== undefined ? ROLE_DISCOUNT_CAP[role] : 0;
      let val = Number(discInput.value);
      if (isNaN(val) || val < 0) val = 0;
      if (val > maxCap) {
        val = maxCap;
        discInput.value = String(maxCap);
        showToast(`${role} discount limit is ${maxCap}%.`, 'error');
      }
      state.discountPct = val;
      updateCartUI();
    });
    discInput.addEventListener('blur', () => {
      discInput.value = String(state.discountPct);
    });
  }

  document.getElementById('clear-cart-btn')?.addEventListener('click', clearCart);
  document.getElementById('hold-order-btn')?.addEventListener('click', holdCurrentOrder);
  document.getElementById('recall-order-btn')?.addEventListener('click', openHeldOrdersModal);
  document.getElementById('complete-sale-btn')?.addEventListener('click', completeSale);
}

function holdCurrentOrder() {
  if (state.cart.length === 0) {
    showToast('Cart is empty — nothing to hold.', 'error');
    return;
  }
  state.heldOrders.push({
    id: 'HOLD-' + Date.now().toString().slice(-4),
    createdAt: new Date().toISOString(),
    discountPct: state.discountPct,
    items: state.cart.map((c) => Object.assign({}, c))
  });
  saveStorage(STORAGE_KEYS.HELD_ORDERS, state.heldOrders);
  clearCart();
  showToast('Order placed on hold.', 'success');
}

function openHeldOrdersModal() {
  const modal = document.getElementById('held-orders-modal');
  const listEl = document.getElementById('held-orders-list');
  if (!modal || !listEl) return;

  listEl.replaceChildren();
  if (state.heldOrders.length === 0) {
    listEl.appendChild(createEl('div', 'cart-empty-state', 'No held orders.'));
  } else {
    state.heldOrders.forEach((order, idx) => {
      const card = createEl('div', 'held-order-card');
      const info = createEl('div');
      const count = order.items.reduce((s, it) => s + it.qty, 0);
      info.appendChild(createEl('strong', '', `${order.id} (${count} items)`));
      info.appendChild(createEl('div', 'section-sub', formatDateTime(order.createdAt)));

      const actions = createEl('div', 'table-actions-cell');
      const recallBtn = createEl('button', 'btn-orange-sm', 'Recall');
      recallBtn.type = 'button';
      recallBtn.addEventListener('click', () => {
        state.cart = order.items;
        state.discountPct = order.discountPct || 0;
        const discInput = document.getElementById('cart-discount-input');
        if (discInput) discInput.value = String(state.discountPct);
        state.heldOrders.splice(idx, 1);
        saveStorage(STORAGE_KEYS.HELD_ORDERS, state.heldOrders);
        saveStorage(STORAGE_KEYS.CART, state.cart);
        updateCartUI();
        modal.close();
        showToast(`Recalled ${order.id}`, 'success');
      });

      const dropBtn = createEl('button', 'tbl-btn tbl-btn--danger', 'Drop');
      dropBtn.type = 'button';
      dropBtn.addEventListener('click', () => {
        state.heldOrders.splice(idx, 1);
        saveStorage(STORAGE_KEYS.HELD_ORDERS, state.heldOrders);
        updateCartUI();
        openHeldOrdersModal();
      });

      actions.appendChild(recallBtn);
      actions.appendChild(dropBtn);
      card.appendChild(info);
      card.appendChild(actions);
      listEl.appendChild(card);
    });
  }

  modal.showModal();
}

async function completeSale() {
  if (state.isCheckingOut) return;
  if (state.cart.length === 0) {
    showToast('Add at least one item to complete a sale.', 'error');
    return;
  }

  const totals = calculateCartTotals();
  const cashInput = document.getElementById('cash-received-input');
  let cashReceived = totals.total;
  let paymentMethodToSend = state.paymentMethod;
  let cashPart = 0;
  let upiDue = 0;

  if (state.paymentMethod === 'Cash') {
    cashReceived = Number(cashInput ? cashInput.value : 0);
    if (isNaN(cashReceived) || cashReceived < totals.total) {
      showToast(`Cash received must be at least ${formatMoney(totals.total)}.`, 'error');
      cashInput?.focus();
      return;
    }
  } else if (state.paymentMethod === 'UPI') {
    cashPart = Math.min(Math.max(0, roundMoney(state.upiCashPart || 0)), totals.total);
    upiDue = roundMoney(totals.total - cashPart);
    if (cashPart > 0 && upiDue > 0) {
      paymentMethodToSend = 'Cash + UPI';
      cashReceived = cashPart;
    } else if (cashPart >= totals.total) {
      paymentMethodToSend = 'Cash';
      cashReceived = cashPart;
      upiDue = 0;
    } else {
      paymentMethodToSend = 'UPI';
      cashReceived = totals.total;
      upiDue = totals.total;
    }
  }

  const checkoutPayload = {
    items: state.cart.map((c) => ({ barcode: c.barcode, qty: c.qty })),
    discountPct: totals.discountPct,
    paymentMethod: paymentMethodToSend,
    cashReceived: roundMoney(cashReceived),
    cashPart: roundMoney(cashPart)
  };

  const btn = document.getElementById('complete-sale-btn');
  state.isCheckingOut = true;
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'PROCESSING SALE...';
  }

  try {
    const res = await apiCall('checkout', checkoutPayload);
    if (Array.isArray(res.updatedStocks)) {
      res.updatedStocks.forEach((upd) => {
        const prod = state.products.find((p) => p.barcode === upd.barcode);
        if (prod) {
          prod.stock = upd.stock;
          if (upd.updatedAt) prod.updatedAt = upd.updatedAt;
        }
      });
      saveStorage(STORAGE_KEYS.PRODUCTS, state.products);
    }
    clearCart();
    publishCustomerDisplay('COMPLETED', res.saleId);
    state.dashboardDirty = true;
    applySaleToLocalDashboard(res.receipt);
    renderCatalogGrid();
    renderFeaturedGrid();
    renderThermalReceipt(res.receipt);
    showToast(`Sale ${res.saleId} completed!`, 'success');
    window.print();
  } catch (err) {
    if (err.isNetworkError) {
      // Queue sale offline & update cached stock optimistically
      const offlineSaleId = 'OFFLINE-' + new Date().toISOString().slice(0, 10).replace(/-/g, '') + '-' + Math.floor(1000 + Math.random() * 9000);
      const changeDue = paymentMethodToSend === 'Cash' ? roundMoney(cashReceived - totals.total) : 0;

      const offlineReceipt = {
        saleId: offlineSaleId,
        timestamp: new Date().toISOString(),
        shopName: state.settings.shop_name || 'Demo Shop',
        shopAddress: state.settings.shop_address || '',
        shopPhone: state.settings.shop_phone || '',
        shopGstin: state.settings.shop_gstin || '',
        receiptFooter: state.settings.receipt_footer || 'Thank you for shopping with us!',
        upiId: state.settings.upi_id || '',
        currency: state.settings.currency || 'USD',
        taxRate: totals.taxRate,
        items: state.cart.map((c) => ({
          barcode: c.barcode,
          name: c.name,
          price: c.price,
          qty: c.qty,
          lineTotal: roundMoney(c.price * c.qty)
        })),
        itemsTotal: totals.subtotal,
        discountPct: totals.discountPct,
        discountAmount: totals.discountAmount,
        taxAmount: totals.taxAmount,
        totalAmount: totals.total,
        paymentMethod: paymentMethodToSend,
        cashReceived: roundMoney(cashReceived),
        upiAmount: upiDue,
        changeDue: changeDue,
        operator: state.user.username,
        operatorName: state.user.fullName,
        operatorRole: state.user.role,
        status: 'PENDING_SYNC'
      };

      // Optimistic local stock deduction
      state.cart.forEach((cartItem) => {
        const prod = state.products.find((p) => p.barcode === cartItem.barcode);
        if (prod) prod.stock = Math.max(0, prod.stock - cartItem.qty);
      });
      saveStorage(STORAGE_KEYS.PRODUCTS, state.products);

      state.pendingSales.push({
        offlineSaleId,
        operatorUsername: state.user ? state.user.username : '',
        createdAt: offlineReceipt.timestamp,
        payload: checkoutPayload
      });
      saveStorage(STORAGE_KEYS.PENDING_SALES, state.pendingSales);
      updatePendingSyncBadge();

      clearCart();
      renderCatalogGrid();
      renderFeaturedGrid();
      renderThermalReceipt(offlineReceipt);
      showToast(`Offline mode: Sale queued (${offlineSaleId}). Printing receipt.`, 'info');
      window.print();
    } else {
      showToast(err.message, 'error');
    }
  } finally {
    state.isCheckingOut = false;
    if (btn) {
      btn.disabled = false;
      btn.textContent = 'COMPLETE SALE & PRINT RECEIPT';
    }
  }
}

/* ============================================================================
 * 9. 80MM THERMAL RECEIPT RENDERER + SVG BARCODE
 * ========================================================================== */

function renderThermalReceipt(receipt) {
  if (!receipt) return;
  const saleMode = document.getElementById('rcpt-mode-sale');
  const zrMode = document.getElementById('rcpt-mode-zreport');
  if (saleMode) saleMode.hidden = false;
  if (zrMode) zrMode.hidden = true;

  const shopName = receipt.shopName || state.settings.shop_name || 'DEMO SHOP';
  const shopAddress = receipt.shopAddress !== undefined ? receipt.shopAddress : (state.settings.shop_address || '');
  const shopPhone = receipt.shopPhone !== undefined ? receipt.shopPhone : (state.settings.shop_phone || '');
  const shopGstin = receipt.shopGstin !== undefined ? receipt.shopGstin : (state.settings.shop_gstin || '');
  const footerMsg = receipt.receiptFooter || state.settings.receipt_footer || 'Thank you for shopping with us!';
  const upiId = receipt.upiId !== undefined ? receipt.upiId : (state.settings.upi_id || '');

  document.getElementById('rcpt-shop-name').textContent = shopName;

  const addrEl = document.getElementById('rcpt-shop-address');
  if (addrEl) {
    addrEl.textContent = shopAddress;
    addrEl.hidden = !shopAddress;
  }
  const phoneEl = document.getElementById('rcpt-shop-phone');
  if (phoneEl) {
    phoneEl.textContent = shopPhone ? `Tel: ${shopPhone}` : '';
    phoneEl.hidden = !shopPhone;
  }
  const gstEl = document.getElementById('rcpt-shop-gstin');
  if (gstEl) {
    gstEl.textContent = shopGstin ? `GSTIN: ${shopGstin}` : '';
    gstEl.hidden = !shopGstin;
  }

  document.getElementById('rcpt-sale-id').textContent = receipt.saleId || '--';
  document.getElementById('rcpt-datetime').textContent = formatDateTime(receipt.timestamp);
  document.getElementById('rcpt-operator').textContent =
    (receipt.operatorName || receipt.operator || '--') + (receipt.operatorRole ? ` (${receipt.operatorRole})` : '');

  const voidBanner = document.getElementById('rcpt-void-banner');
  if (voidBanner) voidBanner.hidden = receipt.status !== 'VOIDED';

  const tbody = document.getElementById('rcpt-items-body');
  if (tbody) {
    tbody.replaceChildren();
    (receipt.items || []).forEach((item) => {
      const tr = document.createElement('tr');
      const tdName = createEl('td', '', `${item.name} @ ${formatMoney(item.price)}`);
      const tdQty = createEl('td', '', String(item.qty));
      const tdAmt = createEl('td', '', formatMoney(item.lineTotal !== undefined ? item.lineTotal : item.price * item.qty));
      tr.appendChild(tdName);
      tr.appendChild(tdQty);
      tr.appendChild(tdAmt);
      tbody.appendChild(tr);
    });
  }

  const itemsTotal = Number(receipt.itemsTotal) || 0;
  const discPct = Number(receipt.discountPct) || 0;
  const discAmt = receipt.discountAmount !== undefined
    ? Number(receipt.discountAmount)
    : roundMoney(itemsTotal * (discPct / 100));

  document.getElementById('rcpt-subtotal').textContent = formatMoney(itemsTotal);
  document.getElementById('rcpt-disc-pct').textContent = String(discPct);
  document.getElementById('rcpt-disc-amt').textContent = `-${formatMoney(discAmt)}`;
  document.getElementById('rcpt-tax-pct').textContent = String(receipt.taxRate !== undefined ? receipt.taxRate : (state.settings.tax_rate || 5));
  document.getElementById('rcpt-tax-amt').textContent = formatMoney(receipt.taxAmount);
  document.getElementById('rcpt-total').textContent = formatMoney(receipt.totalAmount);
  document.getElementById('rcpt-payment').textContent = receipt.paymentMethod || 'Cash';
  document.getElementById('rcpt-cash-received').textContent = formatMoney(receipt.cashReceived);

  const payStr = String(receipt.paymentMethod || '');
  const isSplitUpi = payStr.includes('Cash + UPI');
  const upiAmtVal = receipt.upiAmount !== undefined
    ? Number(receipt.upiAmount)
    : (isSplitUpi ? Math.max(0, roundMoney((Number(receipt.totalAmount) || 0) - (Number(receipt.cashReceived) || 0))) : (payStr.toUpperCase().includes('UPI') ? (Number(receipt.totalAmount) || 0) : 0));

  const upiAmtRow = document.getElementById('rcpt-upi-amt-row');
  const upiAmtEl = document.getElementById('rcpt-upi-amt');
  if (upiAmtRow) upiAmtRow.hidden = !(isSplitUpi && upiAmtVal > 0);
  if (upiAmtEl) upiAmtEl.textContent = formatMoney(upiAmtVal);

  document.getElementById('rcpt-change-due').textContent = formatMoney(receipt.changeDue);

  renderBarcodeSvg(document.getElementById('rcpt-barcode-svg'), receipt.saleId || 'POS');
  document.getElementById('rcpt-barcode-text').textContent = receipt.saleId || '';

  const upiWrap = document.getElementById('rcpt-upi-qr-wrap');
  const upiSvgBox = document.getElementById('rcpt-upi-qr-svg');
  const upiTextEl = document.getElementById('rcpt-upi-id-text');
  const showUpiQr = Boolean(upiId && payStr.toUpperCase().includes('UPI') && upiAmtVal > 0 && receipt.status !== 'VOIDED');

  if (upiWrap) upiWrap.hidden = !showUpiQr;
  if (showUpiQr && upiSvgBox) {
    const uri = buildUpiUri(upiId, shopName, upiAmtVal, receipt.saleId || 'POS');
    renderQrSvg(upiSvgBox, uri);
    if (upiTextEl) upiTextEl.textContent = `Scan to Pay ${formatMoney(upiAmtVal)} via UPI: ${upiId}`;
  } else if (upiSvgBox) {
    upiSvgBox.replaceChildren();
  }

  const footerEl = document.getElementById('rcpt-footer');
  if (footerEl) footerEl.textContent = footerMsg;
}

function buildUpiUri(upiId, shopName, amount, note) {
  const params = new URLSearchParams({
    pa: String(upiId || '').trim().slice(0, 60),
    pn: String(shopName || 'Shop').trim().slice(0, 30),
    cu: 'INR'
  });
  if (Number(amount) > 0) {
    params.set('am', Number(amount).toFixed(2));
  }
  if (note) {
    params.set('tn', String(note).slice(0, 30));
  }
  return 'upi://pay?' + params.toString();
}

function computeUpiSplit(total) {
  const cashPart = Math.min(Math.max(0, roundMoney(state.upiCashPart || 0)), total);
  const upiDue = roundMoney(Math.max(0, total - cashPart));
  return { cashPart, upiDue };
}

function updateCheckoutUpiQr(total) {
  const upiBox = document.getElementById('upi-tender-controls');
  const qrBox = document.getElementById('checkout-upi-qr-svg');
  const amtEl = document.getElementById('checkout-upi-amount-label');
  const idEl = document.getElementById('checkout-upi-id-label');
  if (!upiBox) return;

  const isUpi = state.paymentMethod === 'UPI';
  upiBox.hidden = !isUpi;
  if (!isUpi) return;

  const { cashPart, upiDue } = computeUpiSplit(total);
  const upiId = String((state.settings && state.settings.upi_id) || '').trim();
  const shopName = String((state.settings && state.settings.shop_name) || 'Demo Shop').trim();
  if (amtEl) amtEl.textContent = formatMoney(upiDue);

  if (upiDue <= 0 && total > 0) {
    if (qrBox) qrBox.replaceChildren(createEl('span', 'section-sub', 'Paid Cash'));
    if (idEl) idEl.textContent = `Cash ${formatMoney(cashPart)} covers full bill`;
    return;
  }

  if (!upiId) {
    if (qrBox) qrBox.replaceChildren(createEl('span', 'section-sub', 'No UPI ID'));
    if (idEl) idEl.textContent = 'Set UPI ID in Settings to display scannable QR';
    return;
  }

  if (idEl) {
    idEl.textContent = cashPart > 0
      ? `UPI: ${upiId} (Cash ${formatMoney(cashPart)} deducted)`
      : `UPI: ${upiId}`;
  }
  if (qrBox) {
    renderQrSvg(qrBox, buildUpiUri(upiId, shopName, upiDue, 'POS Payment'));
  }
}

function openUpiPaymentModal() {
  if (state.cart.length === 0) {
    showToast('Add items to cart first.', 'error');
    return;
  }
  const modal = document.getElementById('upi-payment-modal');
  if (!modal) return;
  const totals = calculateCartTotals();
  const modalInp = document.getElementById('upi-modal-cash-input');
  if (modalInp) {
    modalInp.value = state.upiCashPart > 0 ? String(state.upiCashPart) : '';
  }
  updateUpiModalDisplay(totals.total);
  if (!modal.open) modal.showModal();
}

function updateUpiModalDisplay(total) {
  const billEl = document.getElementById('upi-modal-bill-total');
  const dueEl = document.getElementById('upi-modal-upi-due');
  const noteEl = document.getElementById('upi-modal-split-note');
  const qrBox = document.getElementById('upi-modal-qr-svg');
  const idEl = document.getElementById('upi-modal-upi-id');
  const confirmBtn = document.getElementById('upi-modal-confirm-btn');

  const { cashPart, upiDue } = computeUpiSplit(total);
  const upiId = String((state.settings && state.settings.upi_id) || '').trim();
  const shopName = String((state.settings && state.settings.shop_name) || 'Demo Shop').trim();

  if (billEl) billEl.textContent = formatMoney(total);
  if (dueEl) dueEl.textContent = formatMoney(upiDue);
  if (noteEl) {
    if (cashPart > 0 && upiDue > 0) {
      noteEl.textContent = `Split: Cash ${formatMoney(cashPart)} + UPI ${formatMoney(upiDue)}`;
    } else if (cashPart >= total && total > 0) {
      noteEl.textContent = `Full amount covered by Cash (${formatMoney(cashPart)})`;
    } else {
      noteEl.textContent = `Paying 100% via UPI (${formatMoney(upiDue)})`;
    }
  }

  if (confirmBtn) {
    confirmBtn.textContent = upiDue <= 0 && total > 0
      ? '✓ Cash Received & Print Receipt'
      : `✓ Payment Paid (${formatMoney(upiDue)} UPI) & Print`;
  }

  if (upiDue <= 0 && total > 0) {
    if (qrBox) qrBox.replaceChildren(createEl('span', 'section-sub', 'No UPI balance due'));
    if (idEl) idEl.textContent = 'Full bill covered by Cash';
    return;
  }

  if (!upiId) {
    if (qrBox) qrBox.replaceChildren(createEl('span', 'section-sub', 'Configure UPI ID in Settings'));
    if (idEl) idEl.textContent = 'UPI ID: Not configured in Settings';
    return;
  }

  if (idEl) idEl.textContent = `UPI ID: ${upiId}`;
  if (qrBox) {
    renderQrSvg(qrBox, buildUpiUri(upiId, shopName, upiDue, 'POS Payment'));
  }
}

/* ============================================================================
 * PURE-JS ISO 18004 QR CODE SVG GENERATOR (VERSIONS 1-9, BYTE MODE, ECC M)
 * ========================================================================== */

const QR_SPEC_M = [
  null,
  { ver: 1, total: 26, data: 16, ecPerBlk: 10, b1: 1, d1: 16, b2: 0, d2: 0, align: [] },
  { ver: 2, total: 44, data: 28, ecPerBlk: 16, b1: 1, d1: 28, b2: 0, d2: 0, align: [6, 18] },
  { ver: 3, total: 70, data: 44, ecPerBlk: 26, b1: 1, d1: 44, b2: 0, d2: 0, align: [6, 22] },
  { ver: 4, total: 100, data: 64, ecPerBlk: 18, b1: 2, d1: 32, b2: 0, d2: 0, align: [6, 26] },
  { ver: 5, total: 134, data: 86, ecPerBlk: 24, b1: 2, d1: 43, b2: 0, d2: 0, align: [6, 30] },
  { ver: 6, total: 172, data: 108, ecPerBlk: 16, b1: 4, d1: 27, b2: 0, d2: 0, align: [6, 34] },
  { ver: 7, total: 196, data: 124, ecPerBlk: 18, b1: 4, d1: 31, b2: 0, d2: 0, align: [6, 22, 38] },
  { ver: 8, total: 242, data: 154, ecPerBlk: 22, b1: 2, d1: 38, b2: 2, d2: 39, align: [6, 24, 42] },
  { ver: 9, total: 292, data: 182, ecPerBlk: 22, b1: 3, d1: 36, b2: 2, d2: 37, align: [6, 26, 46] }
];

const QR_GF_EXP = new Uint8Array(512);
const QR_GF_LOG = new Uint8Array(256);
(function initQrGf() {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    QR_GF_EXP[i] = x;
    QR_GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) QR_GF_EXP[i] = QR_GF_EXP[i - 255];
})();

function qrGfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return QR_GF_EXP[QR_GF_LOG[a] + QR_GF_LOG[b]];
}

function qrRsGeneratorPoly(degree) {
  let poly = [1];
  for (let i = 0; i < degree; i++) {
    const next = new Array(poly.length + 1).fill(0);
    const factor = QR_GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= qrGfMul(poly[j], factor);
    }
    poly = next;
  }
  return poly;
}

function qrRsComputeEcc(data, ecCount) {
  const gen = qrRsGeneratorPoly(ecCount);
  const res = new Array(data.length + ecCount).fill(0);
  for (let i = 0; i < data.length; i++) res[i] = data[i];
  for (let i = 0; i < data.length; i++) {
    const factor = res[i];
    if (factor !== 0) {
      for (let j = 0; j < gen.length; j++) {
        res[i + j] ^= qrGfMul(gen[j], factor);
      }
    }
  }
  return res.slice(data.length);
}

function qrBuildMatrix(text) {
  const bytes = new TextEncoder().encode(String(text || ''));
  let spec = null;
  for (let v = 1; v < QR_SPEC_M.length; v++) {
    if (bytes.length + 2 <= QR_SPEC_M[v].data) {
      spec = QR_SPEC_M[v];
      break;
    }
  }
  if (!spec) spec = QR_SPEC_M[QR_SPEC_M.length - 1];
  const maxBytes = spec.data - 2;
  const payload = bytes.slice(0, maxBytes);

  // Bitstream: Mode 0100 (4 bits) + Length (8 bits) + Payload + Terminator + Pad
  const bits = [];
  const pushBits = (val, len) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >> i) & 1);
  };
  pushBits(0b0100, 4);
  pushBits(payload.length, 8);
  for (let i = 0; i < payload.length; i++) pushBits(payload[i], 8);
  const totalDataBits = spec.data * 8;
  const termLen = Math.min(4, totalDataBits - bits.length);
  pushBits(0, termLen);
  while (bits.length % 8 !== 0) bits.push(0);
  const padBytes = [0xec, 0x11];
  let padIdx = 0;
  while (bits.length < totalDataBits) {
    pushBits(padBytes[padIdx % 2], 8);
    padIdx++;
  }

  const dataCodewords = [];
  for (let i = 0; i < bits.length; i += 8) {
    let b = 0;
    for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j];
    dataCodewords.push(b);
  }

  // Split into RS blocks & interleave
  const blocks = [];
  const eccBlocks = [];
  let offset = 0;
  for (let b = 0; b < spec.b1; b++) {
    const blk = dataCodewords.slice(offset, offset + spec.d1);
    offset += spec.d1;
    blocks.push(blk);
    eccBlocks.push(qrRsComputeEcc(blk, spec.ecPerBlk));
  }
  for (let b = 0; b < spec.b2; b++) {
    const blk = dataCodewords.slice(offset, offset + spec.d2);
    offset += spec.d2;
    blocks.push(blk);
    eccBlocks.push(qrRsComputeEcc(blk, spec.ecPerBlk));
  }

  const codewords = [];
  const maxDataLen = Math.max(spec.d1, spec.d2);
  for (let i = 0; i < maxDataLen; i++) {
    for (let b = 0; b < blocks.length; b++) {
      if (i < blocks[b].length) codewords.push(blocks[b][i]);
    }
  }
  for (let i = 0; i < spec.ecPerBlk; i++) {
    for (let b = 0; b < eccBlocks.length; b++) {
      codewords.push(eccBlocks[b][i]);
    }
  }

  const size = spec.ver * 4 + 17;
  const modules = Array.from({ length: size }, () => new Int8Array(size));
  const isFunc = Array.from({ length: size }, () => new Uint8Array(size));

  const setFunc = (r, c, dark) => {
    if (r >= 0 && r < size && c >= 0 && c < size) {
      modules[r][c] = dark ? 1 : 0;
      isFunc[r][c] = 1;
    }
  };

  const drawFinder = (r0, c0) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = r0 + dr;
        const c = c0 + dc;
        if (r < 0 || r >= size || c < 0 || c >= size) continue;
        const inside = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const border = dr === 0 || dr === 6 || dc === 0 || dc === 6;
        const center = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
        setFunc(r, c, inside && (border || center));
      }
    }
  };

  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  // Alignment patterns
  const ap = spec.align;
  for (let i = 0; i < ap.length; i++) {
    for (let j = 0; j < ap.length; j++) {
      if ((i === 0 && j === 0) || (i === 0 && j === ap.length - 1) || (i === ap.length - 1 && j === 0)) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
          setFunc(ap[i] + dr, ap[j] + dc, dark);
        }
      }
    }
  }

  // Timing patterns & dark module
  for (let i = 8; i < size - 8; i++) {
    setFunc(6, i, i % 2 === 0);
    setFunc(i, 6, i % 2 === 0);
  }
  setFunc(size - 8, 8, true);

  // Reserve format info areas
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) {
      setFunc(8, i, false);
      setFunc(i, 8, false);
    }
  }
  for (let i = 0; i < 8; i++) setFunc(8, size - 1 - i, false);
  for (let i = 0; i < 7; i++) setFunc(size - 1 - i, 8, false);

  // Version info for V7+
  if (spec.ver >= 7) {
    let rem = spec.ver;
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >> 11) * 0x1f25);
    const verBits = (spec.ver << 12) | rem;
    for (let i = 0; i < 18; i++) {
      const bit = ((verBits >> i) & 1) === 1;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      setFunc(a, b, bit);
      setFunc(b, a, bit);
    }
  }

  // Place data bits in zigzag
  let bitIdx = 0;
  const totalStreamBits = codewords.length * 8;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) {
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        const upward = ((right + 1) & 2) === 0;
        const y = upward ? size - 1 - vert : vert;
        if (!isFunc[y][x] && bitIdx < totalStreamBits) {
          const cw = codewords[bitIdx >> 3];
          modules[y][x] = (cw >> (7 - (bitIdx & 7))) & 1;
          bitIdx++;
        }
      }
    }
  }

  // Evaluate masks 0..7 & pick best
  const applyFormat = (mat, mask) => {
    const ecLevelBits = 0b00; // ECC M = 00
    const data = (ecLevelBits << 3) | mask;
    let rem = data;
    for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >> 9) * 0x537);
    const fmt = ((data << 10) | rem) ^ 0x5412;
    for (let i = 0; i <= 5; i++) mat[8][i] = (fmt >> (14 - i)) & 1;
    mat[8][7] = (fmt >> 8) & 1;
    mat[8][8] = (fmt >> 7) & 1;
    mat[7][8] = (fmt >> 6) & 1;
    for (let i = 0; i <= 5; i++) mat[i][8] = (fmt >> i) & 1;
    for (let i = 0; i < 7; i++) mat[size - 1 - i][8] = (fmt >> (14 - i)) & 1;
    for (let i = 0; i < 8; i++) mat[8][size - 1 - i] = (fmt >> i) & 1;
    mat[size - 8][8] = 1;
  };

  const maskFn = (mask, r, c) => {
    switch (mask) {
      case 0: return (r + c) % 2 === 0;
      case 1: return r % 2 === 0;
      case 2: return c % 3 === 0;
      case 3: return (r + c) % 3 === 0;
      case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
      case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
      case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
      case 7: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
      default: return false;
    }
  };

  let bestPenalty = Infinity;
  let bestMat = null;

  for (let mask = 0; mask < 8; mask++) {
    const cand = modules.map((row, r) => row.map((val, c) => (isFunc[r][c] ? val : val ^ (maskFn(mask, r, c) ? 1 : 0))));
    applyFormat(cand, mask);
    let penalty = 0;
    for (let r = 0; r < size; r++) {
      let run = 1;
      for (let c = 1; c < size; c++) {
        if (cand[r][c] === cand[r][c - 1]) {
          run++;
          if (run === 5) penalty += 3;
          else if (run > 5) penalty += 1;
        } else {
          run = 1;
        }
      }
    }
    for (let c = 0; c < size; c++) {
      let run = 1;
      for (let r = 1; r < size; r++) {
        if (cand[r][c] === cand[r - 1][c]) {
          run++;
          if (run === 5) penalty += 3;
          else if (run > 5) penalty += 1;
        } else {
          run = 1;
        }
      }
    }
    for (let r = 0; r < size - 1; r++) {
      for (let c = 0; c < size - 1; c++) {
        const s = cand[r][c] + cand[r][c + 1] + cand[r + 1][c] + cand[r + 1][c + 1];
        if (s === 0 || s === 4) penalty += 3;
      }
    }
    if (penalty < bestPenalty) {
      bestPenalty = penalty;
      bestMat = cand;
    }
  }

  return bestMat;
}

function renderQrSvg(container, text) {
  if (!container) return;
  const mat = qrBuildMatrix(text);
  const size = mat.length;
  const quiet = 2;
  const viewSize = size + quiet * 2;
  const svgNS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(svgNS, 'svg');
  svg.setAttribute('viewBox', `0 0 ${viewSize} ${viewSize}`);
  svg.setAttribute('shape-rendering', 'crispEdges');

  const bg = document.createElementNS(svgNS, 'rect');
  bg.setAttribute('width', String(viewSize));
  bg.setAttribute('height', String(viewSize));
  bg.setAttribute('fill', '#ffffff');
  svg.appendChild(bg);

  let d = '';
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (mat[r][c]) {
        d += `M${c + quiet},${r + quiet}h1v1h-1z`;
      }
    }
  }
  const path = document.createElementNS(svgNS, 'path');
  path.setAttribute('d', d);
  path.setAttribute('fill', '#000000');
  svg.appendChild(path);

  container.replaceChildren(svg);
}

/**
 * Renders a deterministic Code-128 style crisp SVG barcode for 80mm thermal receipts.
 */
function renderBarcodeSvg(container, text) {
  if (!container) return;
  const str = String(text || 'POS');
  const bars = [2, 1, 2, 2, 1, 1]; // Start guard

  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    bars.push(((code >> 5) & 3) + 1);
    bars.push(((code >> 3) & 1) + 1);
    bars.push(((code >> 1) & 3) + 1);
    bars.push((code & 1) + 1);
  }
  bars.push(2, 1, 1, 2, 1, 2); // Stop guard

  let x = 2;
  const height = 42;
  bars.forEach((w) => { x += w; });

  const svgNS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(svgNS, 'svg');
  svg.setAttribute('viewBox', `0 0 ${x + 2} ${height}`);
  svg.setAttribute('preserveAspectRatio', 'none');

  let curX = 2;
  bars.forEach((w, idx) => {
    if (idx % 2 === 0) {
      const r = document.createElementNS(svgNS, 'rect');
      r.setAttribute('x', String(curX));
      r.setAttribute('y', '0');
      r.setAttribute('width', String(w));
      r.setAttribute('height', String(height));
      r.setAttribute('fill', '#000000');
      svg.appendChild(r);
    }
    curX += w;
  });

  container.replaceChildren(svg);
}

/* ============================================================================
 * 10. DASHBOARD & SVG HOURLY CHART
 * ========================================================================== */

function applySaleToLocalDashboard(receipt) {
  if (!state.dashboard || !receipt) return;
  const dash = state.dashboard;
  const totalAmt = Number(receipt.totalAmount) || 0;
  const qtySum = (receipt.items || []).reduce((acc, it) => acc + (Number(it.qty) || 0), 0);
  dash.todayRevenue = roundMoney((Number(dash.todayRevenue) || 0) + totalAmt);
  dash.todayItemsSold = (Number(dash.todayItemsSold) || 0) + qtySum;
  dash.todayTransactions = (Number(dash.todayTransactions) || 0) + 1;

  const h = new Date(receipt.timestamp || Date.now()).getHours();
  if (Array.isArray(dash.hourlySales) && dash.hourlySales[h]) {
    dash.hourlySales[h].revenue = roundMoney((Number(dash.hourlySales[h].revenue) || 0) + totalAmt);
    dash.hourlySales[h].count = (Number(dash.hourlySales[h].count) || 0) + 1;
  }

  if (Array.isArray(dash.recentSales)) {
    dash.recentSales.unshift({
      saleId: receipt.saleId,
      date: receipt.date,
      timestamp: receipt.timestamp,
      totalAmount: totalAmt,
      paymentMethod: receipt.paymentMethod,
      status: receipt.status || 'COMPLETED',
      operator: receipt.operator,
      operatorRole: receipt.operatorRole
    });
    dash.recentSales = dash.recentSales.slice(0, 10);
  }

  const lowList = state.products
    .filter((p) => p.stock < 5)
    .map((p) => ({ barcode: p.barcode, name: p.name, stock: p.stock, category: p.category }));
  dash.lowStockCount = lowList.length;
  dash.lowStockItems = lowList;
}

function renderDashboard() {
  const lowFromProducts = state.products
    .filter((p) => p.stock < 5)
    .map((p) => ({ barcode: p.barcode, name: p.name, stock: p.stock, category: p.category }));

  const dash = state.dashboard || {
    date: 'Today',
    todayRevenue: 0,
    todayItemsSold: 0,
    todayTransactions: 0,
    lowStockCount: lowFromProducts.length,
    lowStockItems: lowFromProducts,
    hourlySales: [],
    recentSales: []
  };

  document.getElementById('kpi-today-revenue').textContent = formatMoney(dash.todayRevenue);
  document.getElementById('kpi-items-sold').textContent = String(dash.todayItemsSold || 0);
  document.getElementById('kpi-tx-count').textContent = String(dash.todayTransactions || 0);
  document.getElementById('kpi-low-stock').textContent = String(dash.lowStockCount ?? lowFromProducts.length);

  const dateBadge = document.getElementById('chart-date-badge');
  if (dateBadge) dateBadge.textContent = dash.date || 'Today';

  renderHourlySvgChart(dash.hourlySales || []);
  renderLowStockWatchlist(dash.lowStockItems || lowFromProducts);
  renderRecentSalesTable(dash.recentSales || []);
}

function renderHourlySvgChart(hourlyData) {
  const container = document.getElementById('hourly-chart-container');
  if (!container) return;

  const data = hourlyData.length === 24 ? hourlyData : Array.from({ length: 24 }, (_, h) => ({
    hour: h,
    label: String(h).padStart(2, '0') + ':00',
    revenue: 0,
    count: 0
  }));

  const maxRev = Math.max(10, ...data.map((d) => Number(d.revenue) || 0));
  const width = 620;
  const height = 210;
  const padL = 44;
  const padR = 12;
  const padT = 18;
  const padB = 28;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;
  const barSlot = plotW / data.length;
  const barW = Math.max(8, barSlot - 6);

  const svgNS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(svgNS, 'svg');
  svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
  svg.style.width = '100%';
  svg.style.height = '210px';

  // Horizontal grid lines
  [0, 0.5, 1].forEach((ratio) => {
    const y = padT + plotH * (1 - ratio);
    const line = document.createElementNS(svgNS, 'line');
    line.setAttribute('x1', String(padL));
    line.setAttribute('x2', String(width - padR));
    line.setAttribute('y1', String(y));
    line.setAttribute('y2', String(y));
    line.setAttribute('stroke', '#f1f5f9');
    line.setAttribute('stroke-width', '1');
    svg.appendChild(line);

    const lbl = document.createElementNS(svgNS, 'text');
    lbl.setAttribute('x', String(padL - 6));
    lbl.setAttribute('y', String(y + 4));
    lbl.setAttribute('text-anchor', 'end');
    lbl.setAttribute('font-size', '10');
    lbl.setAttribute('fill', '#9ca3af');
    lbl.textContent = Math.round(maxRev * ratio).toString();
    svg.appendChild(lbl);
  });

  data.forEach((d, i) => {
    const rev = Number(d.revenue) || 0;
    const barH = rev > 0 ? Math.max(4, (rev / maxRev) * plotH) : 2;
    const x = padL + i * barSlot + (barSlot - barW) / 2;
    const y = padT + plotH - barH;

    const rect = document.createElementNS(svgNS, 'rect');
    rect.setAttribute('x', String(x));
    rect.setAttribute('y', String(y));
    rect.setAttribute('width', String(barW));
    rect.setAttribute('height', String(barH));
    rect.setAttribute('rx', '4');
    rect.setAttribute('fill', rev > 0 ? '#f97316' : '#e5e7eb');

    const title = document.createElementNS(svgNS, 'title');
    title.textContent = `${d.label}: ${formatMoney(rev)} (${d.count || 0} sales)`;
    rect.appendChild(title);
    svg.appendChild(rect);

    if (i % 3 === 0) {
      const xl = document.createElementNS(svgNS, 'text');
      xl.setAttribute('x', String(x + barW / 2));
      xl.setAttribute('y', String(height - 8));
      xl.setAttribute('text-anchor', 'middle');
      xl.setAttribute('font-size', '10');
      xl.setAttribute('fill', '#9ca3af');
      xl.textContent = String(d.hour).padStart(2, '0');
      svg.appendChild(xl);
    }
  });

  container.replaceChildren(svg);
}

function renderLowStockWatchlist(items) {
  const container = document.getElementById('dashboard-low-stock-list');
  if (!container) return;
  container.replaceChildren();

  if (items.length === 0) {
    container.appendChild(createEl('div', 'cart-empty-state', 'All products have healthy stock (>= 5).'));
    return;
  }

  items.forEach((item) => {
    const row = createEl('div', 'low-stock-row');
    const left = createEl('div');
    left.appendChild(createEl('strong', '', item.name));
    left.appendChild(createEl('div', 'section-sub', `#${item.barcode}`));

    const right = createEl('div', 'table-actions-cell');
    right.appendChild(createEl('span', 'product-stock-pill product-stock-pill--low', `${item.stock} left`));
    const restockBtn = createEl('button', 'tbl-btn', '+10');
    restockBtn.type = 'button';
    restockBtn.addEventListener('click', () => quickRestockProduct(item.barcode, 10));
    right.appendChild(restockBtn);

    row.appendChild(left);
    row.appendChild(right);
    container.appendChild(row);
  });
}

function renderRecentSalesTable(sales) {
  const tbody = document.getElementById('dashboard-recent-sales-body');
  if (!tbody) return;
  tbody.replaceChildren();

  if (sales.length === 0) {
    const tr = document.createElement('tr');
    const td = createEl('td', '', 'No sales recorded yet.');
    td.colSpan = 6;
    tr.appendChild(td);
    tbody.appendChild(tr);
    return;
  }

  sales.forEach((s) => {
    const tr = document.createElement('tr');
    tr.appendChild(createCell('Sale ID', s.saleId));
    tr.appendChild(createCell('Time', formatDateTime(s.timestamp)));
    tr.appendChild(createCell('Operator', `${s.operator} (${s.operatorRole})`));
    tr.appendChild(createCell('Payment', s.paymentMethod));
    tr.appendChild(createCell('Total', formatMoney(s.totalAmount)));
    tr.appendChild(createCell('Status', s.status || 'COMPLETED'));
    tbody.appendChild(tr);
  });
}

function createCell(label, text) {
  const td = createEl('td', '', text);
  td.setAttribute('data-label', label);
  return td;
}

/* ============================================================================
 * 11. PRODUCTS CRUD MANAGER (ADMIN & MANAGER, DELETE ADMIN ONLY)
 * ========================================================================== */

function renderProductsTable() {
  const tbody = document.getElementById('products-table-body');
  if (!tbody) return;

  const q = String(document.getElementById('products-table-search')?.value || '').trim().toLowerCase();
  const lowOnly = Boolean(document.getElementById('products-low-stock-only')?.checked);
  const isAdmin = state.user && String(state.user.role).toUpperCase() === 'ADMIN';

  const list = state.products.filter((p) => {
    if (lowOnly && p.stock >= 5) return false;
    if (!q) return true;
    return (
      String(p.barcode).toLowerCase().includes(q) ||
      String(p.name).toLowerCase().includes(q) ||
      String(p.category).toLowerCase().includes(q)
    );
  });

  tbody.replaceChildren();
  if (list.length === 0) {
    const tr = document.createElement('tr');
    const td = createEl('td', '', 'No products match your filter.');
    td.colSpan = 6;
    tr.appendChild(td);
    tbody.appendChild(tr);
    return;
  }

  list.forEach((p) => {
    const tr = document.createElement('tr');
    tr.appendChild(createCell('Barcode', p.barcode));
    tr.appendChild(createCell('Name', p.name));
    tr.appendChild(createCell('Category', p.category));
    tr.appendChild(createCell('Price', formatMoney(p.price)));

    const stockTd = document.createElement('td');
    stockTd.setAttribute('data-label', 'Stock');
    const badgeCls = p.stock <= 0 ? 'product-stock-pill--out' : p.stock < 5 ? 'product-stock-pill--low' : '';
    const stockBadge = createEl('span', `product-stock-pill ${badgeCls}`, String(p.stock));
    stockBadge.style.position = 'static';
    stockTd.appendChild(stockBadge);
    tr.appendChild(stockTd);

    const actionTd = document.createElement('td');
    actionTd.setAttribute('data-label', 'Actions');
    const actionWrap = createEl('div', 'table-actions-cell');

    const restockBtn = createEl('button', 'tbl-btn', '+5 Stock');
    restockBtn.type = 'button';
    restockBtn.addEventListener('click', () => quickRestockProduct(p.barcode, 5));
    actionWrap.appendChild(restockBtn);

    const editBtn = createEl('button', 'tbl-btn', 'Edit');
    editBtn.type = 'button';
    editBtn.addEventListener('click', () => openProductModal(p));
    actionWrap.appendChild(editBtn);

    if (isAdmin) {
      const delBtn = createEl('button', 'tbl-btn tbl-btn--danger', 'Delete');
      delBtn.type = 'button';
      delBtn.addEventListener('click', () => deleteProduct(p));
      actionWrap.appendChild(delBtn);
    }

    actionTd.appendChild(actionWrap);
    tr.appendChild(actionTd);
    tbody.appendChild(tr);
  });
}

function openProductModal(product = null) {
  const modal = document.getElementById('product-modal');
  if (!modal) return;

  document.getElementById('product-modal-title').textContent = product ? 'Edit Product' : 'Add Product';
  document.getElementById('prod-original-barcode').value = product ? product.barcode : '';
  document.getElementById('prod-barcode').value = product ? product.barcode : '';
  document.getElementById('prod-name').value = product ? product.name : '';
  document.getElementById('prod-category').value = product ? product.category : 'General';
  document.getElementById('prod-price').value = product ? String(product.price) : '';
  document.getElementById('prod-stock').value = product ? String(product.stock) : '20';
  document.getElementById('prod-image-url').value = product ? (product.imageUrl || '') : '';

  modal.showModal();
}

async function quickRestockProduct(barcode, addQty) {
  const prod = state.products.find((p) => p.barcode === barcode);
  if (!prod) return;
  try {
    await apiCall('edit_product', {
      originalBarcode: prod.barcode,
      barcode: prod.barcode,
      name: prod.name,
      category: prod.category,
      price: prod.price,
      stock: prod.stock + addQty,
      imageUrl: prod.imageUrl || ''
    });
    showToast(`Restocked ${prod.name} (+${addQty})`, 'success');
    await refreshStoreData({ force: true });
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function deleteProduct(product) {
  if (!confirm(`Delete "${product.name}" (#${product.barcode}) permanently?`)) return;
  try {
    await apiCall('delete_product', { barcode: product.barcode });
    showToast(`Deleted ${product.name}`, 'success');
    await refreshStoreData({ force: true });
  } catch (err) {
    showToast(err.message, 'error');
  }
}

/* ============================================================================
 * 12. SALES HISTORY & VOID / REPRINT
 * ========================================================================== */

async function loadSalesHistory(opts = {}) {
  const startDate = document.getElementById('sales-start-date')?.value || '';
  const endDate = document.getElementById('sales-end-date')?.value || '';

  try {
    const res = await apiCall('get_sales', { startDate, endDate });
    state.salesHistory = res.sales || [];
    renderSalesHistoryTable();
  } catch (err) {
    if (!opts.silent) {
      showToast(err.message, 'error');
    }
  }
}

function renderSalesHistoryTable() {
  const tbody = document.getElementById('sales-history-body');
  if (!tbody) return;

  const q = String(document.getElementById('sales-search-input')?.value || '').trim().toLowerCase();
  const isAdmin = state.user && String(state.user.role).toUpperCase() === 'ADMIN';

  const list = state.salesHistory.filter((s) => {
    if (!q) return true;
    return (
      String(s.saleId).toLowerCase().includes(q) ||
      String(s.operator).toLowerCase().includes(q)
    );
  });

  tbody.replaceChildren();
  if (list.length === 0) {
    const tr = document.createElement('tr');
    const td = createEl('td', '', 'No sales transactions found.');
    td.colSpan = 8;
    tr.appendChild(td);
    tbody.appendChild(tr);
    return;
  }

  list.forEach((sale) => {
    const tr = document.createElement('tr');
    const itemCount = (sale.items || []).reduce((acc, it) => acc + (Number(it.qty) || 0), 0);

    tr.appendChild(createCell('Sale ID', sale.saleId));
    tr.appendChild(createCell('Date/Time', formatDateTime(sale.timestamp)));
    tr.appendChild(createCell('Operator', `${sale.operator} (${sale.operatorRole})`));
    tr.appendChild(createCell('Items', `${itemCount} pcs`));
    tr.appendChild(createCell('Discount', `${sale.discountPct}%`));
    tr.appendChild(createCell('Total', formatMoney(sale.totalAmount)));
    tr.appendChild(createCell('Payment', `${sale.paymentMethod} • ${sale.status}`));

    const actionTd = document.createElement('td');
    actionTd.setAttribute('data-label', 'Actions');
    const wrap = createEl('div', 'table-actions-cell');

    const reprintBtn = createEl('button', 'tbl-btn', 'Reprint');
    reprintBtn.type = 'button';
    reprintBtn.addEventListener('click', () => {
      renderThermalReceipt({
        saleId: sale.saleId,
        timestamp: sale.timestamp,
        shopName: state.settings.shop_name || 'Demo Shop',
        taxRate: state.settings.tax_rate || 5,
        items: sale.items || [],
        itemsTotal: sale.itemsTotal,
        discountPct: sale.discountPct,
        taxAmount: sale.taxAmount,
        totalAmount: sale.totalAmount,
        paymentMethod: sale.paymentMethod,
        cashReceived: sale.cashReceived,
        changeDue: sale.changeDue,
        operator: sale.operator,
        operatorRole: sale.operatorRole,
        status: sale.status
      });
      window.print();
    });
    wrap.appendChild(reprintBtn);

    if (isAdmin && sale.status !== 'VOIDED') {
      const voidBtn = createEl('button', 'tbl-btn tbl-btn--danger', 'Void');
      voidBtn.type = 'button';
      voidBtn.addEventListener('click', () => voidSale(sale.saleId));
      wrap.appendChild(voidBtn);
    }

    actionTd.appendChild(wrap);
    tr.appendChild(actionTd);
    tbody.appendChild(tr);
  });
}

async function voidSale(saleId) {
  if (!confirm(`Void sale ${saleId}? Stock will be restored to inventory.`)) return;
  try {
    await apiCall('void_sale', { saleId });
    showToast(`Sale ${saleId} voided and stock restored.`, 'success');
    await loadSalesHistory();
    await refreshStoreData({ force: true });
  } catch (err) {
    showToast(err.message, 'error');
  }
}

/* ============================================================================
 * 13. USERS & RBAC MANAGER (ADMIN ONLY)
 * ========================================================================== */

async function loadUsersList() {
  try {
    const res = await apiCall('get_users');
    state.usersList = res.users || [];
    renderUsersTable();
  } catch (err) {
    showToast(err.message, 'error');
  }
}

function renderUsersTable() {
  const tbody = document.getElementById('users-table-body');
  if (!tbody) return;
  tbody.replaceChildren();

  state.usersList.forEach((u) => {
    const tr = document.createElement('tr');
    tr.appendChild(createCell('User ID', u.userId));
    tr.appendChild(createCell('Username', u.username));
    tr.appendChild(createCell('Full Name', u.fullName));

    const roleTd = document.createElement('td');
    roleTd.setAttribute('data-label', 'Role');
    roleTd.appendChild(createEl('span', roleBadgeClass(u.role), u.role));
    tr.appendChild(roleTd);

    tr.appendChild(createCell('Status', u.status));
    tr.appendChild(createCell('Last Login', u.lastLogin ? formatDateTime(u.lastLogin) : 'Never'));

    const actionTd = document.createElement('td');
    actionTd.setAttribute('data-label', 'Actions');
    const editBtn = createEl('button', 'tbl-btn', 'Edit / Reset PIN');
    editBtn.type = 'button';
    editBtn.addEventListener('click', () => openUserModal(u));
    actionTd.appendChild(editBtn);
    tr.appendChild(actionTd);

    tbody.appendChild(tr);
  });
}

function openUserModal(user = null) {
  const modal = document.getElementById('user-modal');
  if (!modal) return;

  document.getElementById('user-modal-title').textContent = user ? `Edit User (${user.userId})` : 'Add New User';
  document.getElementById('user-edit-id').value = user ? user.userId : '';
  const usernameInp = document.getElementById('user-username');
  usernameInp.value = user ? user.username : '';
  usernameInp.readOnly = Boolean(user && state.user && user.username === state.user.username);
  document.getElementById('user-fullname').value = user ? user.fullName : '';
  document.getElementById('user-role').value = user ? user.role : 'CASHIER';
  document.getElementById('user-status').value = user ? user.status : 'ACTIVE';

  const pinInput = document.getElementById('user-pin');
  pinInput.value = '';
  pinInput.required = !user;

  modal.showModal();
}

/* ============================================================================
 * 14. SETTINGS & DATABASE SETUP / RESET (ADMIN ONLY)
 * ========================================================================== */

function populateSettingsForm() {
  document.getElementById('setting-shop-name').value = state.settings.shop_name || 'Demo Shop';
  document.getElementById('setting-currency').value = state.settings.currency || 'USD';
  document.getElementById('setting-tax-rate').value = String(state.settings.tax_rate ?? 5);
  document.getElementById('setting-api-url').value = state.apiUrl || '';
  document.getElementById('setting-shop-address').value = state.settings.shop_address || '';
  document.getElementById('setting-shop-phone').value = state.settings.shop_phone || '';
  document.getElementById('setting-shop-gstin').value = state.settings.shop_gstin || '';
  document.getElementById('setting-upi-id').value = state.settings.upi_id || '';
  document.getElementById('setting-receipt-footer').value = state.settings.receipt_footer || 'Thank you for shopping with us!';
}

async function saveCombinedStoreSettings(e) {
  e.preventDefault();
  const submitBtn = e.target ? e.target.querySelector('button[type="submit"]') : null;
  const origBtnText = submitBtn ? submitBtn.textContent : '';
  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.textContent = 'Saving...';
  }

  const payload = {
    shop_name: document.getElementById('setting-shop-name').value.trim(),
    currency: document.getElementById('setting-currency').value,
    tax_rate: Number(document.getElementById('setting-tax-rate').value),
    shop_address: document.getElementById('setting-shop-address').value.trim(),
    shop_phone: document.getElementById('setting-shop-phone').value.trim(),
    shop_gstin: document.getElementById('setting-shop-gstin').value.trim(),
    upi_id: document.getElementById('setting-upi-id').value.trim(),
    receipt_footer: document.getElementById('setting-receipt-footer').value.trim() || 'Thank you for shopping with us!'
  };

  try {
    const res = await apiCall('update_settings', payload);
    const backendSupportsReceipt = res.settings && ('upi_id' in res.settings || 'receipt_footer' in res.settings);
    state.settings = Object.assign({}, state.settings, payload, res.settings || {});
    saveStorage(STORAGE_KEYS.SETTINGS, state.settings);
    applySettingsToUI();
    renderCatalogGrid();
    renderFeaturedGrid();
    updateCartUI();
    if (state.dashboard) renderDashboard();
    if (!backendSupportsReceipt) {
      showToast('Saved locally! Redeploy Code.gs (New version) in Apps Script to sync Receipt & UPI fields to Sheets.', 'error');
    } else {
      showToast('Store & Receipt settings saved to Google Sheets!', 'success');
    }
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    if (submitBtn) {
      submitBtn.disabled = false;
      submitBtn.textContent = origBtnText;
    }
  }
}

function runTest80mmPrint() {
  const shopName = document.getElementById('setting-shop-name').value.trim() || state.settings.shop_name || 'Demo Shop';
  const shopAddress = document.getElementById('setting-shop-address').value.trim();
  const shopPhone = document.getElementById('setting-shop-phone').value.trim();
  const shopGstin = document.getElementById('setting-shop-gstin').value.trim();
  const upiId = document.getElementById('setting-upi-id').value.trim();
  const receiptFooter = document.getElementById('setting-receipt-footer').value.trim() || 'Thank you for shopping with us!';
  const taxRate = Number(document.getElementById('setting-tax-rate').value || state.settings.tax_rate || 5);

  const sampleItems = [
    { barcode: '100001', name: 'Test Item A', price: 100, qty: 2, lineTotal: 200 },
    { barcode: '100002', name: 'Test Item B', price: 50, qty: 1, lineTotal: 50 }
  ];
  const itemsTotal = 250;
  const taxAmount = roundMoney(itemsTotal * (taxRate / 100));
  const totalAmount = roundMoney(itemsTotal + taxAmount);

  renderThermalReceipt({
    saleId: 'TEST-80MM-0001',
    timestamp: new Date().toISOString(),
    shopName,
    shopAddress,
    shopPhone,
    shopGstin,
    receiptFooter,
    upiId,
    taxRate,
    items: sampleItems,
    itemsTotal,
    discountPct: 0,
    discountAmount: 0,
    taxAmount,
    totalAmount,
    paymentMethod: upiId ? 'UPI (TEST)' : 'Cash (TEST)',
    cashReceived: totalAmount,
    changeDue: 0,
    operator: state.user ? state.user.username : 'admin',
    operatorName: state.user ? state.user.fullName : 'System Admin',
    operatorRole: state.user ? state.user.role : 'ADMIN',
    status: 'COMPLETED'
  });

  showToast('Opening 80mm thermal print preview...', 'info');
  window.print();
}

function initFormsAndModals() {
  // Light-dismiss fallback for browsers without <dialog closedby="any">
  if (!('closedBy' in HTMLDialogElement.prototype)) {
    const outside = (e, dialog) => {
      const r = dialog.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    document.querySelectorAll('dialog[closedby="any"]').forEach((dialog) => {
      let pressedOutside = false;
      dialog.addEventListener('pointerdown', (e) => { pressedOutside = outside(e, dialog); });
      dialog.addEventListener('pointerup', (e) => {
        if (pressedOutside && outside(e, dialog)) dialog.close();
      });
    });
  }

  document.querySelectorAll('[data-close-dialog]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const dlg = document.getElementById(btn.dataset.closeDialog);
      if (dlg) dlg.close();
    });
  });

  // Products view controls
  document.getElementById('add-product-btn')?.addEventListener('click', () => openProductModal(null));
  document.getElementById('products-table-search')?.addEventListener('input', renderProductsTable);
  document.getElementById('products-low-stock-only')?.addEventListener('change', renderProductsTable);

  document.getElementById('product-modal-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const origBarcode = document.getElementById('prod-original-barcode').value.trim();
    const payload = {
      originalBarcode: origBarcode || undefined,
      barcode: document.getElementById('prod-barcode').value.trim(),
      name: document.getElementById('prod-name').value.trim(),
      category: document.getElementById('prod-category').value.trim() || 'General',
      price: Number(document.getElementById('prod-price').value),
      stock: parseInt(document.getElementById('prod-stock').value, 10),
      imageUrl: document.getElementById('prod-image-url').value.trim()
    };

    try {
      await apiCall(origBarcode ? 'edit_product' : 'add_product', payload);
      document.getElementById('product-modal').close();
      showToast(origBarcode ? 'Product updated.' : 'Product added.', 'success');
      await refreshStoreData({ force: true });
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  // Sales History view controls
  document.getElementById('sales-filter-btn')?.addEventListener('click', loadSalesHistory);
  document.getElementById('sales-reset-btn')?.addEventListener('click', () => {
    document.getElementById('sales-start-date').value = '';
    document.getElementById('sales-end-date').value = '';
    document.getElementById('sales-search-input').value = '';
    loadSalesHistory();
  });
  document.getElementById('sales-search-input')?.addEventListener('input', renderSalesHistoryTable);

  // Dashboard refresh & Day-End Z-Report (Admin & Manager)
  document.getElementById('dashboard-refresh-btn')?.addEventListener('click', async () => {
    await refreshStoreData({ force: true, forceDashboard: true });
    showToast('Dashboard refreshed.', 'success');
  });
  document.getElementById('open-zreport-btn')?.addEventListener('click', openZReportModal);
  document.getElementById('sales-zreport-btn')?.addEventListener('click', openZReportModal);
  document.getElementById('zreport-load-btn')?.addEventListener('click', loadZReport);
  document.getElementById('zreport-opening-cash')?.addEventListener('input', updateZReportDrawerTally);
  document.getElementById('zreport-counted-cash')?.addEventListener('input', updateZReportDrawerTally);
  document.getElementById('zreport-print-btn')?.addEventListener('click', print80mmZReport);

  // Users view controls
  document.getElementById('add-user-btn')?.addEventListener('click', () => openUserModal(null));
  document.getElementById('user-modal-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const payload = {
      userId: document.getElementById('user-edit-id').value.trim(),
      username: document.getElementById('user-username').value.trim(),
      fullName: document.getElementById('user-fullname').value.trim(),
      role: document.getElementById('user-role').value,
      status: document.getElementById('user-status').value,
      pin: document.getElementById('user-pin').value.trim()
    };

    try {
      await apiCall('save_user', payload);
      document.getElementById('user-modal').close();
      showToast('User saved successfully.', 'success');
      await loadUsersList();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  // Settings forms & Test 80mm Print
  document.getElementById('shop-settings-form')?.addEventListener('submit', saveCombinedStoreSettings);
  document.getElementById('receipt-settings-form')?.addEventListener('submit', saveCombinedStoreSettings);
  document.getElementById('settings-test-print-btn')?.addEventListener('click', runTest80mmPrint);

  // Customer Facing Display Pairing Modal
  document.getElementById('open-customer-display-btn')?.addEventListener('click', openCustomerDisplayPairingModal);
  document.getElementById('cust-pair-copy-btn')?.addEventListener('click', async () => {
    const inp = document.getElementById('cust-pair-url-input');
    if (!inp) return;
    try {
      await navigator.clipboard.writeText(inp.value);
      showToast('Customer Display link copied!', 'success');
    } catch (e) {
      inp.select();
      document.execCommand('copy');
      showToast('Link selected — press Ctrl+C to copy.', 'info');
    }
  });
  document.getElementById('cust-pair-open-btn')?.addEventListener('click', () => {
    const url = document.getElementById('cust-pair-url-input')?.value;
    if (url) {
      window.open(url, 'AdvancePosCustomerDisplay', 'width=1100,height=720');
      document.getElementById('customer-display-link-modal')?.close();
    }
  });
  document.getElementById('cust-pair-rotate-btn')?.addEventListener('click', async () => {
    if (!confirm('Rotate pairing key? Old counter phones/tablets will need the new QR link.')) return;
    try {
      const res = await apiCall('rotate_display_key');
      state.displayKey = res.displayKey;
      openCustomerDisplayPairingModal();
      showToast('Customer Display key rotated.', 'success');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  document.getElementById('settings-save-url-btn')?.addEventListener('click', () => {
    showToast('Web App URL is locked.', 'info');
  });

  document.getElementById('settings-run-setup-btn')?.addEventListener('click', async () => {
    const note = document.getElementById('settings-conn-result');
    if (note) note.textContent = 'Verifying / running DB setup...';
    try {
      const res = await apiCall('setup', { resetDemo: false });
      if (note) note.textContent = `${res.message} (${state.lastLatencyMs}ms)`;
      showToast(res.message, 'success');
      await refreshStoreData({ force: true });
    } catch (err) {
      if (note) note.textContent = err.message;
      showToast(err.message, 'error');
    }
  });

  document.getElementById('settings-reset-demo-btn')?.addEventListener('click', () => {
    showToast('Reset Demo Products & Settings is locked.', 'info');
  });
}

/* ============================================================================
 * 14B. DAY-END CLOSING REPORT (Z-REPORT ON 80MM — ADMIN & MANAGER ONLY)
 * ========================================================================== */

function getLocalTodayYmd() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function openZReportModal() {
  if (!state.user || (state.user.role !== 'ADMIN' && state.user.role !== 'MANAGER')) {
    showToast('Unauthorized: Only Admin and Manager can access Z-Report.', 'error');
    return;
  }
  const modal = document.getElementById('zreport-modal');
  const dateInp = document.getElementById('zreport-date-input');
  if (!modal) return;
  if (dateInp && !dateInp.value) {
    dateInp.value = getLocalTodayYmd();
  }
  modal.showModal();
  loadZReport();
}

async function loadZReport() {
  const dateInp = document.getElementById('zreport-date-input');
  const targetDate = (dateInp && dateInp.value) ? dateInp.value : getLocalTodayYmd();
  const loadBtn = document.getElementById('zreport-load-btn');
  if (loadBtn) {
    loadBtn.disabled = true;
    loadBtn.textContent = 'Loading...';
  }

  try {
    const res = await apiCall('get_z_report', { date: targetDate });
    state.currentZReport = res.report;
    renderZReportModal(res.report);
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    if (loadBtn) {
      loadBtn.disabled = false;
      loadBtn.textContent = 'Load Report';
    }
  }
}

function renderZReportModal(report) {
  if (!report) return;
  document.getElementById('zr-cash-total').textContent = formatMoney(report.cashTotal);
  document.getElementById('zr-upi-total').textContent = formatMoney(report.upiTotal);
  document.getElementById('zr-card-total').textContent = formatMoney(report.cardTotal);
  document.getElementById('zr-net-revenue').textContent = formatMoney(report.netRevenue);

  document.getElementById('zr-completed-count').textContent = String(report.completedCount || 0);
  document.getElementById('zr-items-sold').textContent = String(report.itemsSold || 0);
  document.getElementById('zr-gross-sales').textContent = formatMoney(report.grossSales);
  document.getElementById('zr-discount-total').textContent = `-${formatMoney(report.totalDiscount)}`;
  document.getElementById('zr-tax-total').textContent = formatMoney(report.totalTax);
  document.getElementById('zr-void-count').textContent = String(report.voidCount || 0);
  document.getElementById('zr-void-total').textContent = formatMoney(report.voidTotal);

  const opList = document.getElementById('zr-operator-list');
  if (opList) {
    opList.replaceChildren();
    const ops = report.byOperator || [];
    if (ops.length === 0) {
      opList.appendChild(createEl('span', 'section-sub', 'No completed sales for this date.'));
    } else {
      ops.forEach((op) => {
        const row = createEl('div', 'zr-line');
        row.appendChild(createEl('span', '', `${op.operator} (${op.role || 'STAFF'}) • ${op.count} bills`));
        row.appendChild(createEl('strong', '', formatMoney(op.total)));
        opList.appendChild(row);
      });
    }
  }

  updateZReportDrawerTally();
}

function updateZReportDrawerTally() {
  const report = state.currentZReport;
  const cashCollected = report ? (Number(report.cashTotal) || 0) : 0;
  const opening = Math.max(0, Number(document.getElementById('zreport-opening-cash')?.value || 0) || 0);
  const countedRaw = document.getElementById('zreport-counted-cash')?.value;
  const expected = roundMoney(opening + cashCollected);

  const expEl = document.getElementById('zr-expected-cash');
  const varEl = document.getElementById('zr-cash-variance');
  if (expEl) expEl.textContent = formatMoney(expected);

  if (varEl) {
    if (countedRaw === '' || countedRaw === null || countedRaw === undefined) {
      varEl.textContent = formatMoney(0);
      varEl.style.color = '';
    } else {
      const counted = Math.max(0, Number(countedRaw) || 0);
      const variance = roundMoney(counted - expected);
      const sign = variance > 0 ? '+' : '';
      varEl.textContent = `${sign}${formatMoney(variance)}`;
      varEl.style.color = variance === 0 ? '#10b981' : variance > 0 ? '#d97706' : '#dc2626';
    }
  }
}

function print80mmZReport() {
  const report = state.currentZReport;
  if (!report) {
    showToast('Load Z-Report data first.', 'error');
    return;
  }

  const saleMode = document.getElementById('rcpt-mode-sale');
  const zrMode = document.getElementById('rcpt-mode-zreport');
  if (saleMode) saleMode.hidden = true;
  if (zrMode) zrMode.hidden = false;

  const shopName = report.shopName || state.settings.shop_name || 'DEMO SHOP';
  const shopAddress = report.shopAddress !== undefined ? report.shopAddress : (state.settings.shop_address || '');
  const shopPhone = report.shopPhone !== undefined ? report.shopPhone : (state.settings.shop_phone || '');
  const shopGstin = report.shopGstin !== undefined ? report.shopGstin : (state.settings.shop_gstin || '');

  document.getElementById('zr-rcpt-shop-name').textContent = shopName;
  const addrEl = document.getElementById('zr-rcpt-shop-address');
  if (addrEl) {
    addrEl.textContent = shopAddress;
    addrEl.hidden = !shopAddress;
  }
  const phoneEl = document.getElementById('zr-rcpt-shop-phone');
  if (phoneEl) {
    phoneEl.textContent = shopPhone ? `Tel: ${shopPhone}` : '';
    phoneEl.hidden = !shopPhone;
  }
  const gstEl = document.getElementById('zr-rcpt-shop-gstin');
  if (gstEl) {
    gstEl.textContent = shopGstin ? `GSTIN: ${shopGstin}` : '';
    gstEl.hidden = !shopGstin;
  }

  document.getElementById('zr-rcpt-date').textContent = report.date || '--';
  document.getElementById('zr-rcpt-printed-at').textContent = formatDateTime(new Date().toISOString());
  document.getElementById('zr-rcpt-by').textContent = report.generatedBy || '--';

  document.getElementById('zr-rcpt-completed').textContent = String(report.completedCount || 0);
  document.getElementById('zr-rcpt-items').textContent = String(report.itemsSold || 0);
  document.getElementById('zr-rcpt-gross').textContent = formatMoney(report.grossSales);
  document.getElementById('zr-rcpt-discount').textContent = `-${formatMoney(report.totalDiscount)}`;
  document.getElementById('zr-rcpt-tax').textContent = formatMoney(report.totalTax);
  document.getElementById('zr-rcpt-net').textContent = formatMoney(report.netRevenue);
  document.getElementById('zr-rcpt-void-count').textContent = String(report.voidCount || 0);
  document.getElementById('zr-rcpt-void-total').textContent = formatMoney(report.voidTotal);

  const opening = Math.max(0, Number(document.getElementById('zreport-opening-cash')?.value || 0) || 0);
  const countedRaw = document.getElementById('zreport-counted-cash')?.value;
  const cashCollected = Number(report.cashTotal) || 0;
  const expected = roundMoney(opening + cashCollected);
  const counted = (countedRaw !== '' && countedRaw !== undefined) ? Math.max(0, Number(countedRaw) || 0) : expected;
  const variance = roundMoney(counted - expected);

  document.getElementById('zr-rcpt-opening').textContent = formatMoney(opening);
  document.getElementById('zr-rcpt-cash').textContent = formatMoney(cashCollected);
  document.getElementById('zr-rcpt-expected').textContent = formatMoney(expected);
  document.getElementById('zr-rcpt-counted').textContent = formatMoney(counted);
  document.getElementById('zr-rcpt-variance').textContent = `${variance > 0 ? '+' : ''}${formatMoney(variance)}`;
  document.getElementById('zr-rcpt-upi').textContent = formatMoney(report.upiTotal);
  document.getElementById('zr-rcpt-card').textContent = formatMoney(report.cardTotal);

  const opsBox = document.getElementById('zr-rcpt-operators');
  if (opsBox) {
    opsBox.replaceChildren();
    const ops = report.byOperator || [];
    if (ops.length === 0) {
      opsBox.appendChild(createEl('div', 'rcpt-meta-row', 'No sales recorded'));
    } else {
      ops.forEach((op) => {
        const row = createEl('div', 'rcpt-meta-row');
        row.appendChild(createEl('span', '', `${op.operator} (${op.count})`));
        row.appendChild(createEl('span', '', formatMoney(op.total)));
        opsBox.appendChild(row);
      });
    }
  }

  window.print();
}

/* ============================================================================
 * 15. OFFLINE SYNC QUEUE
 * ========================================================================== */

function updatePendingSyncBadge() {
  const btn = document.getElementById('pending-sync-btn');
  const countEl = document.getElementById('pending-sync-count');
  const count = state.pendingSales.length;
  if (countEl) countEl.textContent = String(count);
  if (btn) btn.hidden = count === 0;
}

async function syncPendingSales(isManual = false) {
  updatePendingSyncBadge();
  if (state.isSyncingQueue || state.pendingSales.length === 0 || !state.token || !state.apiUrl) {
    return;
  }

  const activeUsername = state.user ? String(state.user.username || '').toLowerCase() : '';
  const ownSales = [];
  const otherUsersSales = [];

  state.pendingSales.forEach((entry) => {
    const owner = String(entry.operatorUsername || '').toLowerCase();
    if (!owner || owner === activeUsername) {
      ownSales.push(entry);
    } else {
      otherUsersSales.push(entry);
    }
  });

  if (ownSales.length === 0) {
    if (isManual && otherUsersSales.length > 0) {
      showToast(`${otherUsersSales.length} pending offline sale(s) belong to another operator.`, 'info');
    }
    return;
  }

  state.isSyncingQueue = true;
  setSyncPillState(true);
  let syncedCount = 0;
  let remaining = otherUsersSales.slice();

  try {
    if (ownSales.length === 1) {
      const entry = ownSales[0];
      try {
        const res = await apiCall('checkout', entry.payload);
        syncedCount = 1;
        if (Array.isArray(res.updatedStocks)) {
          res.updatedStocks.forEach((upd) => {
            const prod = state.products.find((p) => p.barcode === upd.barcode);
            if (prod) prod.stock = upd.stock;
          });
          saveStorage(STORAGE_KEYS.PRODUCTS, state.products);
        }
      } catch (err) {
        remaining.push(entry);
        if (!err.isNetworkError || isManual) {
          showToast(`Offline sync error (${entry.offlineSaleId}): ${err.message}`, 'error');
        }
      }
    } else {
      // Single batch HTTP request for multiple queued offline sales
      try {
        const res = await apiCall('batch_checkout', { sales: ownSales });
        syncedCount = Array.isArray(res.synced) ? res.synced.length : 0;
        const failedIds = new Set((res.failed || []).map((f) => f.offlineSaleId));
        remaining = remaining.concat(ownSales.filter((e) => failedIds.has(e.offlineSaleId)));
        if (Array.isArray(res.products)) {
          state.products = res.products;
          saveStorage(STORAGE_KEYS.PRODUCTS, state.products);
        }
        (res.failed || []).forEach((f) => {
          showToast(`Offline sync error (${f.offlineSaleId}): ${f.error}`, 'error');
        });
      } catch (err) {
        remaining = remaining.concat(ownSales);
        if (!err.isNetworkError || isManual) {
          showToast(`Batch offline sync error: ${err.message}`, 'error');
        }
      }
    }
  } finally {
    state.pendingSales = remaining;
    saveStorage(STORAGE_KEYS.PENDING_SALES, state.pendingSales);
    updatePendingSyncBadge();
    state.isSyncingQueue = false;
    setSyncPillState(false);

    if (syncedCount > 0) {
      state.dashboardDirty = true;
      renderCatalogGrid();
      renderFeaturedGrid();
      if (state.activeView === 'dashboard') {
        refreshStoreData({ force: true, forceDashboard: true });
      }
      showToast(`Synced ${syncedCount} offline sale(s) to Google Sheets.`, 'success');
    }
  }
}

function sanitizeCartAgainstProducts() {
  if (!Array.isArray(state.cart) || state.cart.length === 0) return;
  let changed = false;
  const nextCart = [];

  state.cart.forEach((item) => {
    const prod = state.products.find((p) => p.barcode === item.barcode);
    if (!prod || prod.stock <= 0) {
      changed = true;
      return;
    }
    const intQty = Math.floor(Number(item.qty));
    if (!Number.isFinite(intQty) || intQty <= 0) {
      changed = true;
      return;
    }
    if (intQty !== item.qty) {
      item.qty = intQty;
      changed = true;
    }
    if (item.qty > prod.stock) {
      item.qty = prod.stock;
      changed = true;
    }
    item.price = Number(prod.price);
    item.name = prod.name;
    nextCart.push(item);
  });

  if (changed) {
    state.cart = nextCart;
    saveStorage(STORAGE_KEYS.CART, state.cart);
    showToast('Cart quantities adjusted to match latest stock.', 'info');
  }
}

/* ============================================================================
 * 15B. SMART UPSELL PREDICTOR & CUSTOMER-FACING 2ND SCREEN DISPLAY
 * ========================================================================== */

function renderCartUpsellSuggestion() {
  const strip = document.getElementById('cart-upsell-strip');
  if (!strip) return;

  if (state.cart.length === 0 || state.products.length === 0) {
    strip.hidden = true;
    strip.replaceChildren();
    return;
  }

  const inCartSet = new Set(state.cart.map((c) => c.barcode));
  const pairs = (state.upsellData && state.upsellData.pairs) || {};
  const topItems = (state.upsellData && state.upsellData.topItems) || [];

  const candidateScores = {};
  state.cart.forEach((cartItem) => {
    const list = pairs[cartItem.barcode] || [];
    list.forEach((pair) => {
      if (inCartSet.has(pair.barcode)) return;
      if (!candidateScores[pair.barcode]) {
        candidateScores[pair.barcode] = { score: 0, pct: pair.pct || 0 };
      }
      candidateScores[pair.barcode].score += (pair.count || 1);
      candidateScores[pair.barcode].pct = Math.max(candidateScores[pair.barcode].pct, pair.pct || 0);
    });
  });

  let chosenProduct = null;
  let matchPct = 0;

  const rankedBarcodes = Object.keys(candidateScores).sort((a, b) => candidateScores[b].score - candidateScores[a].score);
  for (let i = 0; i < rankedBarcodes.length; i++) {
    const prod = state.products.find((p) => p.barcode === rankedBarcodes[i] && p.stock > 0);
    if (prod) {
      chosenProduct = prod;
      matchPct = candidateScores[rankedBarcodes[i]].pct;
      break;
    }
  }

  // Fallback to top-selling items or popular Sides/Beverages/Desserts if no pair history yet
  if (!chosenProduct) {
    for (let i = 0; i < topItems.length; i++) {
      if (!inCartSet.has(topItems[i])) {
        const prod = state.products.find((p) => p.barcode === topItems[i] && p.stock > 0);
        if (prod) {
          chosenProduct = prod;
          break;
        }
      }
    }
  }

  if (!chosenProduct) {
    chosenProduct = state.products.find((p) => {
      if (inCartSet.has(p.barcode) || p.stock <= 0) return false;
      const cat = String(p.category || '').toLowerCase();
      return cat.includes('side') || cat.includes('bev') || cat.includes('drink') || cat.includes('dessert') || cat.includes('momo');
    }) || state.products.find((p) => !inCartSet.has(p.barcode) && p.stock > 0);
  }

  if (!chosenProduct) {
    strip.hidden = true;
    strip.replaceChildren();
    return;
  }

  const copy = createEl('div', 'upsell-copy');
  const eyebrowText = matchPct > 0
    ? `💡 Customers also add (${matchPct}% orders)`
    : '💡 Popular combo add-on';
  copy.appendChild(createEl('span', 'upsell-eyebrow', eyebrowText));
  copy.appendChild(createEl('span', 'upsell-item-name', `${chosenProduct.name} • ${formatMoney(chosenProduct.price)}`));

  const addBtn = createEl('button', 'upsell-add-btn', '+ Add');
  addBtn.type = 'button';
  addBtn.addEventListener('click', () => addToCart(chosenProduct.barcode, false));

  strip.replaceChildren(copy, addBtn);
  strip.hidden = false;
}

function getCustomerDisplayUrl() {
  const baseUrl = window.location.origin + window.location.pathname;
  const params = new URLSearchParams();
  params.set('display', 'customer');
  if (state.displayKey) {
    params.set('key', state.displayKey);
  }
  return baseUrl + '?' + params.toString();
}

function openCustomerDisplayPairingModal() {
  const modal = document.getElementById('customer-display-link-modal');
  const urlInp = document.getElementById('cust-pair-url-input');
  const qrBox = document.getElementById('cust-pair-qr-svg');
  if (!modal) return;

  const url = getCustomerDisplayUrl();
  if (urlInp) urlInp.value = url;
  if (qrBox) renderQrSvg(qrBox, url);
  publishCustomerDisplay('LIVE');
  modal.showModal();
}

function buildCustomerDisplaySnapshot(mode = 'LIVE', saleId = '') {
  const totals = calculateCartTotals();
  const isUpi = state.paymentMethod === 'UPI';
  const { cashPart, upiDue } = isUpi ? computeUpiSplit(totals.total) : { cashPart: 0, upiDue: 0 };
  const upiId = String((state.settings && state.settings.upi_id) || '').trim();
  const shopName = String((state.settings && state.settings.shop_name) || 'Demo Shop').trim();

  return {
    mode: mode,
    saleId: saleId || '',
    shopName: shopName,
    currency: (state.settings && state.settings.currency) || 'USD',
    items: state.cart.map((c) => ({
      name: c.name,
      qty: c.qty,
      price: c.price,
      lineTotal: roundMoney(c.price * c.qty)
    })),
    totalCount: totals.totalCount,
    subtotal: totals.subtotal,
    discountPct: totals.discountPct,
    discountAmount: totals.discountAmount,
    taxAmount: totals.taxAmount,
    total: totals.total,
    paymentMethod: isUpi ? (cashPart > 0 ? 'Cash + UPI' : 'UPI') : state.paymentMethod,
    cashPart: cashPart,
    upiDue: upiDue,
    upiId: upiId,
    upiUri: (isUpi && upiId && upiDue > 0) ? buildUpiUri(upiId, shopName, upiDue, 'POS Payment') : '',
    timestamp: Date.now()
  };
}

function publishCustomerDisplay(mode = 'LIVE', saleId = '') {
  if (!state.token) return;
  const snapshot = buildCustomerDisplaySnapshot(mode, saleId);

  if (customerBroadcast) {
    try {
      customerBroadcast.postMessage(snapshot);
    } catch (e) {}
  }
  saveStorage(CUSTOMER_DISPLAY_STORAGE_KEY, snapshot);

  clearTimeout(state.displayPushTimer);
  state.displayPushTimer = setTimeout(() => {
    if (!state.token || !state.apiUrl) return;
    apiCall('push_customer_display', { snapshot }, { skipAuthReset: true }).catch(() => {});
  }, mode === 'COMPLETED' ? 10 : 250);
}

function initCustomerDisplayMode() {
  const params = new URLSearchParams(window.location.search);
  if (params.get('display') !== 'customer') return false;

  const pairKey = params.get('key') || '';
  document.getElementById('auth-overlay').hidden = true;
  document.getElementById('app-shell').hidden = true;
  document.getElementById('customer-display-view').hidden = false;

  let lastShownSaleId = '';

  const applySnapshot = (snap) => {
    if (!snap) return;
    if (snap.currency) state.settings.currency = snap.currency;
    if (snap.shopName) {
      state.settings.shop_name = snap.shopName;
      document.getElementById('cd-shop-name').textContent = snap.shopName;
    }

    const paidCard = document.getElementById('cd-paid-card');
    const welcomeCard = document.getElementById('cd-welcome-card');
    const upiCard = document.getElementById('cd-upi-card');

    if (snap.mode === 'COMPLETED' && snap.saleId && snap.saleId !== lastShownSaleId) {
      lastShownSaleId = snap.saleId;
      state.lastPaidBannerUntil = Date.now() + 4500;
      document.getElementById('cd-paid-sale-id').textContent =
        `Receipt #${snap.saleId} — Thank you!`;
      setTimeout(() => {
        if (Date.now() >= state.lastPaidBannerUntil && paidCard && !paidCard.hidden) {
          paidCard.hidden = true;
          if (welcomeCard && upiCard && upiCard.hidden) {
            welcomeCard.hidden = false;
          }
        }
      }, 4600);
    }

    const showPaid = Date.now() < state.lastPaidBannerUntil && (!snap.items || snap.items.length === 0);
    const items = Array.isArray(snap.items) ? snap.items : [];
    const listEl = document.getElementById('cd-items-list');
    document.getElementById('cd-item-count').textContent = `${snap.totalCount || 0} items`;

    if (listEl) {
      listEl.replaceChildren();
      if (items.length === 0) {
        listEl.appendChild(createEl('div', 'cart-empty-state', 'Waiting for cashier to add items...'));
      } else {
        items.forEach((it) => {
          const row = createEl('div', 'cd-item-row');
          row.appendChild(createEl('span', '', `${it.name} × ${it.qty}`));
          row.appendChild(createEl('strong', '', formatMoney(it.lineTotal)));
          listEl.appendChild(row);
        });
      }
    }

    document.getElementById('cd-subtotal').textContent = formatMoney(snap.subtotal || 0);
    const discRow = document.getElementById('cd-discount-row');
    if (discRow) discRow.hidden = !(Number(snap.discountPct) > 0);
    document.getElementById('cd-discount-pct').textContent = String(snap.discountPct || 0);
    document.getElementById('cd-discount-amt').textContent = `-${formatMoney(snap.discountAmount || 0)}`;
    document.getElementById('cd-tax').textContent = formatMoney(snap.taxAmount || 0);
    document.getElementById('cd-total').textContent = formatMoney(snap.total || 0);

    const showUpi = !showPaid && items.length > 0 && String(snap.paymentMethod || '').includes('UPI') && Number(snap.upiDue) > 0 && Boolean(snap.upiUri);

    if (paidCard) paidCard.hidden = !showPaid;
    if (upiCard) upiCard.hidden = !showUpi;
    if (welcomeCard) welcomeCard.hidden = showPaid || showUpi;

    if (showUpi) {
      document.getElementById('cd-upi-amount').textContent = formatMoney(snap.upiDue);
      document.getElementById('cd-upi-id').textContent = `UPI ID: ${snap.upiId}`;
      const splitNote = document.getElementById('cd-split-note');
      if (splitNote) {
        splitNote.hidden = !(Number(snap.cashPart) > 0);
        if (Number(snap.cashPart) > 0) {
          splitNote.textContent = `Cash Paid: ${formatMoney(snap.cashPart)} • Remaining UPI: ${formatMoney(snap.upiDue)}`;
        }
      }
      renderQrSvg(document.getElementById('cd-upi-qr-svg'), snap.upiUri);
    }
  };

  // Layer 1: Same-device BroadcastChannel (< 5ms)
  if (customerBroadcast) {
    customerBroadcast.addEventListener('message', (ev) => applySnapshot(ev.data));
  }

  // Layer 2: Same-device localStorage event (< 10ms)
  window.addEventListener('storage', (ev) => {
    if (ev.key === CUSTOMER_DISPLAY_STORAGE_KEY && ev.newValue) {
      try { applySnapshot(JSON.parse(ev.newValue)); } catch (e) {}
    }
  });

  // Initial local render
  const initialLocal = loadStorage(CUSTOMER_DISPLAY_STORAGE_KEY, null);
  if (initialLocal) applySnapshot(initialLocal);

  // Layer 3: Cross-device cloud polling via Apps Script CacheService (for separate phone/tablet)
  if (pairKey && state.apiUrl) {
    const pollRemoteDisplay = async () => {
      try {
        const res = await apiCall('get_customer_display', { key: pairKey }, { skipToken: true, skipAuthReset: true });
        if (res.snapshot) {
          applySnapshot(res.snapshot);
        } else if (res.shopName) {
          state.settings.currency = res.currency || state.settings.currency;
          document.getElementById('cd-shop-name').textContent = res.shopName;
        }
      } catch (e) {
        // Ignore transient network hiccups in display polling
      }
    };
    pollRemoteDisplay();
    setInterval(pollRemoteDisplay, 1800);
  }

  return true;
}

/* ============================================================================
 * 16. LIVE CLOCK & BOOTSTRAP
 * ========================================================================== */

function startLiveClock() {
  const el = document.getElementById('live-clock');
  if (!el) return;
  const tick = () => {
    el.textContent = new Date().toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit'
    });
  };
  tick();
  setInterval(tick, 1000);
}

document.addEventListener('DOMContentLoaded', () => {
  if (initCustomerDisplayMode()) {
    return;
  }

  startLiveClock();
  applySettingsToUI();
  renderPinDots();
  updatePendingSyncBadge();

  initAuthUI();
  initNavigation();
  initBarcodeScannerAndSearch();
  initCheckoutControls();
  initFormsAndModals();

  document.getElementById('pending-sync-btn')?.addEventListener('click', () => syncPendingSales(true));
  window.addEventListener('online', () => syncPendingSales(false));
  const syncOnReturn = () => {
    if (!state.token || document.hidden || state.isCheckingOut) return;
    if (Date.now() - state.lastSyncAt < 2500) return;
    refreshStoreData({ force: true, silent: true });
    if (state.activeView === 'sales') loadSalesHistory({ silent: true });
  };
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) syncOnReturn();
  });
  window.addEventListener('focus', syncOnReturn);

  if (state.token && state.user) {
    enterAuthenticatedShell();
  } else {
    document.getElementById('auth-overlay').hidden = false;
    document.getElementById('app-shell').hidden = true;
  }
});
