// WhatTheFund web app — reads and writes your Google Sheet through the Apps Script API.
// The API URL and key are stored only on this device (localStorage), never in these files.
import {
  EMPTY_FILTERS, EXPENSE, FEE_CATEGORY, FREQUENCY_NAMES, INCOME, RANGES, TRANSFER,
  activeFilterCount, byCategory, cashFlow, categorySlots, compactNumber, niceMax, dayLabel, filterTransactions, formatDateTime, formatMoney, formatNumber, splitNumber,
  goalProgress, groupByCurrency, inMonth, isBaseWallet, isCustomCycle, monthInsights, monthLabel, monthPlan, monthTotals,
  occurrences, periodBounds, periodDays, periodOf, periodRange, prepareTransactions, rangeBounds, setPayCycle, spendingParts, summarize,
  timeAgo, toCsv, walletBalances, walletFlow,
} from './calc.js';
import { openBalanceSheet } from './balance.js';
import { openBudgetSheet } from './budgets.js';
import { cardHtml, openCardSheet, parseCard } from './cards.js';
import { cashFlowChart, lineChart, readout, ringChart } from './charts.js';
import { demoData } from './demo.js';
import { openEntrySheet } from './entry.js';
import { openFilterSheet } from './filters.js';
import { openAddMoneySheet, openGoalSheet } from './goals.js';
import { applyCategoryEdit } from './catedit.js';
import { openNameSheet } from './categories.js';
import { openNewBudgetSheet } from './newbudget.js';
import { DEFAULT_PREFS, evaluate, unreadCount } from './notify.js';
import { createOutbox } from './outbox.js';
import { openPaydaySheet } from './payday.js';
import { openWalletSheet } from './wallets.js';
import { ICONS, autoCategoryColour, autoCategoryIcon, categoryColour, categoryIcon, categoryStyle, esc, highlight, icon, reducedMotion, setCategoryStyles } from './ui.js';

const ADJUST_CATEGORY = 'Balance adjustment'; // same name as in the sheet script
const APP_VERSION = '5.9.0';
const KEYS = { settings: 'expense-tracker.settings', cache: 'expense-tracker.cache', appearance: 'expense-tracker.appearance', notify: 'expense-tracker.notifications', outbox: 'expense-tracker.outbox', name: 'expense-tracker.name' };
const REFRESH_AFTER_MS = 60 * 1000; // refresh when reopening the app after a minute
const TABS = ['home', 'wallets', 'budgets', 'reports', 'more'];
const TAB_TITLES = { home: 'Home', wallets: 'Wallets', budgets: 'Budgets', reports: 'Reports', more: 'More' };
const VIEW_TITLES = { settings: 'Settings', transactions: 'Transactions', recurring: 'Recurring', notifications: 'Notifications', categories: 'Categories' };

// ---------- storage (wrapped: private mode or cleared data must not break the app) ----------

const storage = {
  get(key) {
    try { return JSON.parse(localStorage.getItem(key)); } catch { return null; }
  },
  set(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* storage unavailable */ }
  },
  remove(key) {
    try { localStorage.removeItem(key); } catch { /* storage unavailable */ }
  },
};

// ---------- state ----------

const isDemo = new URLSearchParams(location.search).has('demo');
let settings = storage.get(KEYS.settings) || {};
const cached = isDemo ? null : storage.get(KEYS.cache);
const today = new Date();
const freshFilters = () => ({ ...EMPTY_FILTERS, wallets: [], categories: [] });

const state = {
  tab: 'home',
  plan: 'budgets',            // Plan tab: 'budgets' | 'goals'
  catType: 'Expense',         // Categories screen: which list is shown
  view: null,                 // null | 'settings' | 'transactions' | 'recurring' | { wallet: name }
  month: { year: today.getFullYear(), month: today.getMonth() },
  filters: freshFilters(),    // Transactions: type chips + the Filters sheet
  search: '',
  expanded: new Set(),        // expanded categories in reports
  limit: 100,                 // transactions shown before "Show more"
  data: isDemo ? demoData() : cached?.data || null,
  fetchedAt: isDemo ? Date.now() : cached?.fetchedAt || null,
  loading: false,
  error: null,
  reorder: false,             // Wallets tab: reordering mode
  menu: false,                // the ⋯ menu at the top right is open
  fresh: new Set(),           // notifications that were unread when the list was opened (they stay highlighted)
  animate: true,              // play the entrance animation on the next render (navigation only)
};

// The pay cycle (day your month starts) lives in the sheet, so the Telegram bot shares it
const syncCycle = () => setPayCycle(state.data?.settings || {});
syncCycle();
state.month = periodOf(today);

const decimals = () => Number(settings.decimals) || 0;
const currency = () => settings.currency || (isDemo ? 'Rp' : '');
const money = (value) => formatMoney(value, { currency: currency(), decimals: decimals() });

// ---------- appearance: light, dark, or follow the iPhone (index.html applies it before first paint) ----------

let appearance = storage.get(KEYS.appearance) || 'auto'; // 'auto' | 'light' | 'dark'
const darkQuery = window.matchMedia?.('(prefers-color-scheme: dark)');
const isDark = () => document.documentElement.dataset.theme === 'dark';

function applyTheme() {
  const dark = appearance === 'dark' || (appearance === 'auto' && !!darkQuery?.matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  // Colour of the iPhone status bar area
  document.querySelectorAll('meta[name="theme-color"]').forEach((m) => m.setAttribute('content', dark ? '#070c1c' : '#e8edfb'));
}
function setAppearance(value) {
  appearance = value;
  storage.set(KEYS.appearance, value);
  applyTheme();
  render();
}
darkQuery?.addEventListener?.('change', () => { if (appearance === 'auto') { applyTheme(); render(); } });
applyTheme();

// ---------- currencies: a wallet may have its own; without one it uses the default (Settings) ----------

const walletOf = (name) => (state.data?.wallets || []).find((w) => w.name === name);
const walletCurrency = (name) => walletOf(name)?.currency || currency();
const moneyFor = (name, value) => formatMoney(value, { currency: walletCurrency(name), decimals: decimals() });
const isBase = (wallet) => isBaseWallet(wallet, currency());

let memo = null;
/**
 * Transactions with parsed dates + wallet balances, recalculated only when the data changes.
 * `baseTxs` and `baseBalances` leave out wallets in another currency: net worth, cash flow, budgets and reports
 * only add up money in the default currency.
 */
function computed() {
  if (memo?.source !== state.data || memo.cur !== currency()) {
    const wallets = state.data.wallets || [];
    const txs = prepareTransactions(state.data.transactions || []);
    // While only recent entries are loaded, `carry` holds what the older ones add up to per wallet
    const carry = state.data.carry;
    const balances = walletBalances(carry ? wallets.map((w) => ({ ...w, openingBalance: (w.openingBalance || 0) + (carry[w.name] || 0) })) : wallets, txs);
    const baseNames = new Set(wallets.filter(isBase).map((w) => w.name));
    memo = {
      source: state.data, cur: currency(), txs, balances, baseNames,
      baseTxs: txs.filter((t) => baseNames.has(t.wallet)),
      baseBalances: new Map([...balances].filter(([name]) => baseNames.has(name))),
    };
  }
  return memo;
}

// ---------- categories ----------

/** Runs one category change: on the sheet (the answer says what changed) or, in the sample data, locally. */
async function runCategoryOp(op) {
  // Worked out on the phone first (same rules as the script), so a mistake shows up in the sheet before it closes
  const patch = applyCategoryEdit(state.data, op);
  const body = op.op === 'addCategory' ? { action: 'addCategory', type: op.type, name: op.name } : { action: 'editCategory', ...op };
  commit({ patch, body, label: "Couldn't save the category" });
}

function openCategorySheet(kind, category, sub) {
  const type = state.catType;
  const lower = type.toLowerCase();
  const done = (message) => toast(message);
  if (kind === 'new-category') {
    openNameSheet({
      title: `New ${lower} category`, label: 'Name', saveLabel: 'Add category',
      style: { icon: '', colour: '', autoIcon: 'tag', autoColour: '#2f80ed' },
      hint: 'Pick an icon and colour, or leave them on Auto.',
      onSave: async (name, look) => {
        await runCategoryOp({ op: 'addCategory', type, name });
        const added = name.replace(/\s+/g, ' ').trim();
        if (look.icon || look.colour) await runCategoryOp({ op: 'setStyle', type, category: added, icon: look.icon, colour: look.colour });
        done('Category added');
      },
    });
  } else if (kind === 'edit-category') {
    const mine = categoryStyle(category);
    openNameSheet({
      title: 'Edit category', label: 'Name', value: category, saveLabel: 'Save',
      style: { icon: mine.icon || '', colour: mine.colour || '', autoIcon: autoCategoryIcon(category), autoColour: autoCategoryColour(category) },
      hint: 'Renaming also updates your budgets, entries and recurring items that use it.',
      onSave: async (name, look) => {
        const next = name.replace(/\s+/g, ' ').trim();
        let target = category;
        if (next && next !== category) { await runCategoryOp({ op: 'renameCategory', type, category, newName: next }); target = next; }
        if (look.icon !== (mine.icon || '') || look.colour !== (mine.colour || '')) {
          await runCategoryOp({ op: 'setStyle', type, category: target, icon: look.icon, colour: look.colour });
        }
        done('Category saved');
      },
      onDelete: async () => { await runCategoryOp({ op: 'deleteCategory', type, category }); done('Category deleted'); },
    });
  } else if (kind === 'new-sub') {
    openNameSheet({
      title: `New subcategory in ${category}`, label: 'Name', saveLabel: 'Add subcategory',
      onSave: async (name) => { await runCategoryOp({ op: 'addSubcategory', type, category, name }); done('Subcategory added'); },
    });
  } else if (kind === 'edit-sub') {
    openNameSheet({
      title: `Edit subcategory`, label: `Name (in ${category})`, value: sub, saveLabel: 'Save',
      hint: 'Renaming also updates the entries that use it. Deleting it leaves those entries in the category without a subcategory.',
      onSave: async (name) => {
        if (name.trim() === sub) return;
        await runCategoryOp({ op: 'renameSubcategory', type, category, name: sub, newName: name });
        done('Subcategory renamed');
      },
      onDelete: async () => { await runCategoryOp({ op: 'deleteSubcategory', type, category, name: sub }); done('Subcategory deleted'); },
    });
  }
}

function renderCategories() {
  if (!state.data) return '<p class="empty">Loading your data…</p>';
  const type = state.catType;
  const groups = state.data.categories?.[type] || {};
  const names = Object.keys(groups);
  const list = names.map((name) => `
      <li class="card cat-card">
        <button class="cat-head" data-action="edit-category" data-name="${esc(name)}" aria-label="Edit ${esc(name)}">
          <span class="cat-dot" style="--cat:${categoryColour(name)}">${categoryIcon(name)}</span>
          <span class="cat-name">${esc(name)}</span>
          <span class="muted small">${groups[name].length ? `${groups[name].length} sub` : ''}</span>
          <span class="row-chevron">${ICONS.chevron}</span>
        </button>
        <div class="cat-subs">
          ${groups[name].map((s) => `<button class="chip" data-action="edit-sub" data-name="${esc(name)}" data-sub="${esc(s)}">${esc(s)}</button>`).join('')}
          <button class="chip add-chip" data-action="new-sub" data-name="${esc(name)}">+ Subcategory</button>
        </div>
      </li>`).join('');
  return `
    <div class="segmented two" role="tablist">
      ${[['Expense', 'Expenses'], ['Income', 'Income']].map(([v, label]) => `
        <button type="button" role="tab" aria-selected="${type === v}" class="seg ${type === v ? 'active' : ''}" data-action="cat-type" data-type="${v}">${label}</button>`).join('')}
    </div>
    <ul class="cat-list">${list || `<li class="empty">No ${type.toLowerCase()} categories yet.</li>`}</ul>
    <button class="btn-secondary" data-action="new-category">+ New category</button>
    <p class="hint small">Tap a category or subcategory to rename or delete it. A category that entries still use can't be deleted, but you can rename it. Budgets are set under Budgets.</p>`;
}

// ---------- notifications (see notify.js) ----------

let notifyStore = isDemo ? null : storage.get(KEYS.notify); // {items, seen, prefs}; sample data keeps them in memory only
let notifyKey = '';

const notifyPrefs = () => ({ ...DEFAULT_PREFS, ...(notifyStore?.prefs || {}) });
const saveNotify = () => { if (!isDemo) storage.set(KEYS.notify, notifyStore); };

function describeEntry(tx) {
  if (tx.type === TRANSFER) return `Transfer ${moneyFor(tx.wallet, tx.amount)} · ${tx.wallet} → ${tx.toWallet}`;
  const category = tx.subcategory ? `${tx.category} › ${tx.subcategory}` : tx.category;
  return `${tx.type === EXPENSE ? '−' : '+'}${moneyFor(tx.wallet, tx.amount)} · ${category} · ${tx.wallet}${tx.note ? ` · ${tx.note}` : ''}`;
}

/** Works out new notifications (cheap; at most once a minute unless the data changed). */
function checkNotifications() {
  if (!state.data) return;
  const key = `${Math.floor(Date.now() / 60000)}|${(state.data.transactions || []).length}|${(state.data.transactions || []).reduce((m, t) => Math.max(m, t.id), 0)}|${JSON.stringify(notifyPrefs())}`;
  if (key === notifyKey) return;
  notifyKey = key;
  const { txs, baseTxs } = computed();
  const result = evaluate(notifyStore, { txs, baseTxs, now: new Date(), fmt: (v) => money(v), describe: describeEntry });
  notifyStore = result.store;
  if (result.changed) saveNotify();
}

/** An entry made in this app is not news: remember its ID so it doesn't show up as "added outside the app". */
function markSeen(id) {
  if (!(id > 0)) return;
  const seen = new Set(notifyStore?.seen || []);
  seen.add(id);
  notifyStore = { items: [], prefs: {}, ...(notifyStore || {}), seen: [...seen].sort((a, b) => a - b).slice(-1000) };
  saveNotify();
}

function openNotifications() {
  if (state.view === 'notifications') { window.scrollTo(0, 0); return; } // already here: don't stack another history entry
  checkNotifications();
  state.fresh = new Set((notifyStore?.items || []).filter((i) => !i.read).map((i) => i.id));
  if (state.fresh.size) {
    notifyStore = { ...notifyStore, items: notifyStore.items.map((i) => ({ ...i, read: true })) };
    saveNotify();
  }
  openView('notifications');
}

function setNotifyPref(name, value) {
  notifyStore = { items: [], seen: undefined, ...(notifyStore || {}), prefs: { ...notifyPrefs(), [name]: value } };
  if (!notifyStore.seen) delete notifyStore.seen;
  saveNotify();
  // The schedule for Telegram lives on the server, so the bot sends the same things while the app is closed
  if (!isDemo && ['reminder', 'reminderTime', 'daily', 'weekly', 'insightTime', 'telegram', 'entries'].includes(name)) {
    commit({ body: { action: 'setNotify', [name]: value }, label: "Couldn't save for Telegram", key: `notify:${name}` });
  }
  checkNotifications();
  const scroll = window.scrollY;
  render();
  window.scrollTo(0, scroll);
}

const NOTIFY_ICONS = { reminder: 'bell-ringing', daily: 'chart-bar', weekly: 'calendar-check', activity: 'plus-circle' };

function renderNotifications() {
  const items = notifyStore?.items || [];
  const prefs = notifyPrefs();
  const row = (name, title, sub, extra = '') => `
    <label class="switch-row">
      <span><strong>${title}</strong><span class="muted small">${sub}</span>${extra}</span>
      <input type="checkbox" class="switch" data-notify="${name}" role="switch" ${prefs[name] ? 'checked' : ''}>
    </label>`;
  const time = (name, label) => `<span class="notify-time"><span class="muted small">${label}</span><input type="time" data-notify-time="${name}" value="${esc(prefs[name])}" aria-label="${label}"></span>`;
  const list = items.length ? `
    <ul class="card list notifs">
      ${items.map((n) => {
        const tag = n.txId ? `button class="notif-main" data-action="open-entry" data-id="${n.txId}"` : 'div class="notif-main"';
        const tagName = n.txId ? 'button' : 'div';
        return `
        <li class="notif ${state.fresh.has(n.id) ? 'fresh' : ''}">
          <${tag}>
            <span class="notif-ico ${n.kind}">${icon(NOTIFY_ICONS[n.kind] || 'bell')}</span>
            <span class="notif-text">
              <span class="notif-title">${esc(n.title)}</span>
              <span class="notif-body">${esc(n.body)}</span>
              <span class="notif-time muted small">${esc(timeAgo(n.at))}</span>
            </span>
          </${tagName}>
        </li>`;
      }).join('')}
    </ul>
    <button class="btn-secondary" data-action="clear-notifications">Clear all</button>` : `
    <section class="card empty-card">
      <p class="empty-icon">${icon('bell')}</p>
      <h2>You're all caught up</h2>
      <p class="muted">Reminders, daily and weekly insights, and entries added outside the app will show up here.</p>
    </section>`;
  return `
    ${list}
    <h3 class="group-title"><span>Notify me about</span></h3>
    <section class="card notify-settings">
      ${row('reminder', 'Reminder to add entries', 'If nothing is logged for today by the time you choose.', time('reminderTime', 'Remind me at'))}
      ${row('daily', 'Daily insight', 'Yesterday\'s total expense, your biggest category and how it compares with a usual day.')}
      ${row('weekly', 'Weekly insight', 'Last week\'s spending, the change from the week before, your top category and income.')}
      ${row('telegram', 'Also send them to Telegram', 'The bot sends the reminder and the insights even while the app is closed. Needs the bot connected and its timer set up (see the README).')}
      ${row('entries', 'Telegram message for every new entry', 'When an entry is added from the app or a Shortcut, the bot tells you on Telegram. Entries you make in Telegram are confirmed in the chat already.')}
      ${row('activity', 'Entries added outside the app', 'A note for entries made from a Shortcut, Telegram or the sheet.')}
      <div class="notify-foot">${time('insightTime', 'Insights appear from')}</div>
    </section>
    <p class="hint small">Notifications are worked out when you open the app or come back to it, and kept on this device. An iPhone web app can't wake itself up in the background, so nothing arrives while it is closed.</p>`;
}

// ---------- API ----------

async function request(url, init = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30000);
  try {
    // No custom headers: GET and text/plain POST don't need a CORS preflight (Apps Script can't answer one)
    const response = await fetch(url, { ...init, signal: controller.signal });
    if (!response.ok) throw Object.assign(new Error(`The server answered with HTTP ${response.status}.`), { retry: response.status >= 500 || response.status === 429 });
    let json;
    try {
      json = await response.json();
    } catch {
      throw new Error('Unexpected response. Check that the URL ends in /exec and the deployment allows "Anyone".');
    }
    if (!json.ok) throw new Error(json.error || 'Unknown error from the API.');
    return json;
  } catch (error) {
    if (error.name === 'AbortError') throw Object.assign(new Error('The server took too long to respond. Try again.'), { retry: true });
    if (error instanceof TypeError) throw Object.assign(new Error('Could not reach the server. Check your internet connection.'), { retry: true });
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

const apiGet = (action, url = settings.url, key = settings.key) =>
  request(`${url}?key=${encodeURIComponent(key)}&action=${action}`);

// A string body is sent as text/plain, which Apps Script reads from e.postData.contents
const apiPost = (body) =>
  request(settings.url, { method: 'POST', body: JSON.stringify({ ...body, key: settings.key }) });

// ---------- syncing with Google ----------
// Saving: the change shows straight away (commit) and goes to Google in the background, in order (outbox).
// Loading: the app sends the version it already has; when nothing changed Google answers "unchanged" in a moment.

let edits = 0;          // local changes made so far; a download that started before one of them is out of date
let needRefresh = false;

const outbox = createOutbox({
  send: (body) => apiPost(body),
  load: () => (isDemo ? [] : storage.get(KEYS.outbox)),
  save: (items) => { if (!isDemo) storage.set(KEYS.outbox, items); },
  onStatus: () => { if (app.querySelector('.topbar')) renderHeader(); },
  // Only reload when needed: after the app's own saves its copy already matches the sheet (see commit)
  onIdle: () => { if (needRefresh) { needRefresh = false; refresh(); } },
  onError: (item, error) => { needRefresh = true; toast(`${item.label || 'Not saved'}: ${error.message}`); },
});
const syncing = () => state.loading || outbox.pending() > 0;
if (outbox.pending()) needRefresh = true; // left over from last time: their answers aren't known here

// Data parts the server sends back after a save; with nothing else waiting they replace the phone's guess
const EXACT_KEYS = ['wallets', 'budgets', 'goals', 'categories', 'categoryStyles', 'recurring', 'settings'];
const TX_KEYS = ['id', 'date', 'type', 'amount', 'wallet', 'toWallet', 'category', 'subcategory', 'note'];
/** Entries arrive as rows [id, date, type, …] (half the size); the app works with objects. */
const fromRows = (list) => (list || []).map((r) => (Array.isArray(r) ? Object.fromEntries(TX_KEYS.map((k, i) => [k, r[i]])) : r));
const saveCache = () => { if (!isDemo && state.data) storage.set(KEYS.cache, { data: state.data, fetchedAt: state.fetchedAt }); };

/**
 * After a save, the server says which version it changed from and to. If it changed from the version this phone
 * has, nobody else changed anything in between, so the phone's copy is current: no reload needed.
 */
function handshake(body, result) {
  if (!result || result.versionBefore === undefined || !state.data) return;
  if (state.data.version === result.versionBefore) state.data.version = result.version;
  else needRefresh = true;
  if (result.created) needRefresh = true; // recurring catch-up entries the phone doesn't have yet
  if (!outbox.pending()) {
    const exact = {};
    for (const k of EXACT_KEYS) if (result[k] && typeof result[k] === 'object') exact[k] = result[k];
    if (body.action === 'editCategory' && Array.isArray(result.transactions)) exact.transactions = result.transactions;
    if (Object.keys(exact).length) { setData(exact); return; }
  }
  saveCache();
}

/**
 * Shows a change at once and sends it to Google in the background. If Google refuses it, the change is undone
 * (straight away when nothing else changed since, otherwise by reloading once the rest has been sent) with a message.
 */
function commit({ patch = null, body = null, label = '', key = '', onDone, onFail }) {
  if (patch) {
    const before = Object.fromEntries(Object.keys(patch).map((k) => [k, state.data[k]]));
    setData(patch);
    edits++;
    var undo = (left) => { if (!left) setData(before); };
  }
  if (isDemo || !body) return;
  outbox.push(body, {
    label, key,
    onDone: (result) => { handshake(body, result); onDone?.(result); },
    onFail: (error, left) => {
      needRefresh = true;
      if (onFail) onFail(error, left); else undo?.(left);
      toast(`${label ? `${label}: ` : ''}${error.message}`);
    },
  });
  if (outbox.offline() && !offlineNoted) { offlineNoted = true; toast('Saved on this phone. It goes to Google when you are back online.'); }
}
let offlineNoted = false;

/** The day from which the first download brings entries; the rest follows right after (loadOlder). */
const recentFrom = () => {
  const d = new Date();
  d.setDate(d.getDate() - 62); // the current pay cycle, the one before it, and the last weeks for the insights
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

function useData(data) {
  delete data.ok;
  delete data.txFormat;
  data.transactions = fromRows(data.transactions);
  const cycleChanged = JSON.stringify(data.settings) !== JSON.stringify(state.data?.settings);
  state.data = data;
  syncCycle();
  if (cycleChanged) state.month = periodOf(new Date());
  if (data.notify) { // the server's choices (shared with the Telegram bot) win
    notifyStore = { items: [], ...(notifyStore || {}), prefs: { ...notifyPrefs(), ...data.notify } };
    if (!notifyStore.seen) delete notifyStore.seen;
    saveNotify();
  }
}

/** Only what changed since the phone's version: replaced wallets/budgets/…, added or edited entries, deleted ids. */
function useDelta(delta) {
  const next = { ...state.data, version: delta.version };
  for (const k of [...EXACT_KEYS, 'notify', 'sheet']) if (delta[k] !== undefined) next[k] = delta[k];
  const gone = new Set(delta.deletes || []);
  const txs = (state.data.transactions || []).filter((t) => !gone.has(t.id));
  const at = new Map(txs.map((t, i) => [t.id, i]));
  for (const t of fromRows(delta.upserts)) {
    if (at.has(t.id)) txs[at.get(t.id)] = t; else txs.push(t);
  }
  next.transactions = txs;
  useData(next);
}

let olderLoading = false;
/** Second part of the first download: everything before `from`, added under the recent entries. */
async function loadOlder() {
  if (olderLoading || !state.data?.partial || isDemo) return;
  olderLoading = true;
  try {
    const older = await apiGet(`data&compact=1&scope=older&from=${state.data.from}`);
    if (!state.data?.partial) return;
    if (older.version !== state.data.version) {
      state.data.version = ''; // something else changed meanwhile: the next refresh downloads everything
      needRefresh = true;
      return;
    }
    const next = { ...state.data, transactions: [...fromRows(older.transactions), ...state.data.transactions] };
    delete next.partial;
    delete next.carry;
    delete next.from;
    state.data = next;
    saveCache();
    render();
  } catch (error) {
    // tried again on the next refresh
  } finally {
    olderLoading = false;
    if (needRefresh && !outbox.pending()) { needRefresh = false; refresh(); }
  }
}

async function refresh() {
  if (isDemo || state.loading || olderLoading || !settings.url || !settings.key) return;
  if (outbox.pending()) { needRefresh = true; outbox.run(); return; } // send what's waiting first; this runs again after
  state.loading = true;
  state.error = null;
  renderHeader();
  const startedAt = edits;
  try {
    // First time on this phone: just the last two months (enough for Home), the rest right after.
    // Otherwise: the version the phone has, so Google can answer "unchanged" or send only what changed.
    let query = '';
    if (!state.data) query = `&scope=recent&from=${recentFrom()}`;
    else if (state.data.version && !state.data.partial) query = `&since=${encodeURIComponent(state.data.version)}`;
    const data = await apiGet(`data&compact=1${query}`);
    if (edits !== startedAt || outbox.pending()) {
      needRefresh = true; // something changed on this phone meanwhile: this copy is already out of date
    } else if (data.unchanged) {
      // nothing new
    } else if (data.delta) {
      useDelta(data);
    } else {
      useData(data);
    }
    if (!needRefresh) state.fetchedAt = Date.now();
    saveCache();
  } catch (error) {
    state.error = error.message;
  } finally {
    state.loading = false;
    render();
    if (state.data?.partial) loadOlder();
    else if (needRefresh && !outbox.pending()) { needRefresh = false; setTimeout(refresh, 300); }
  }
}

// ---------- saving / deleting ----------

/** Applies a change to the local copy right away, so the app updates without waiting for a reload. */
function setData(patch) {
  state.data = { ...state.data, ...patch };
  if (patch.settings) { syncCycle(); state.month = periodOf(new Date()); }
  if (!isDemo) storage.set(KEYS.cache, { data: state.data, fetchedAt: state.fetchedAt });
  render();
}
const applyLocal = (change) => setData({ transactions: change([...(state.data.transactions || [])]) });

/**
 * Saving is optimistic: the change shows up and the sheet closes straight away, and the request to Google
 * (which takes a second or two) finishes in the background. If it fails, the change is undone with a message.
 * A new entry has a temporary negative ID until Google answers with the real one.
 */
async function saveTransaction(withFee, id = null) {
  const { fee, ...transaction } = withFee;
  const list = () => [...(state.data.transactions || [])];
  if (id) {
    commit({
      patch: { transactions: list().map((t) => (t.id === id ? { id, ...transaction } : t)) },
      body: { action: 'update', id, transaction },
      label: `Couldn't update #${id}`,
    });
    toast(`Updated #${id}`);
    return;
  }
  const temp = isDemo ? Math.max(0, ...list().map((t) => t.id)) + 1 : -Date.now();
  if (isDemo) markSeen(temp); // before it shows up, so it isn't reported as added outside the app
  commit({
    patch: { transactions: [...list(), { id: temp, ...transaction }] },
    body: { action: 'add', transaction, source: 'app' },
    label: 'Not saved',
    onDone: (result) => {
      markSeen(result.id);
      applyLocal((txs) => txs.map((t) => (t.id === temp ? { ...t, id: result.id } : t)));
    },
    onFail: () => applyLocal((txs) => txs.filter((t) => t.id !== temp)),
  });
  // BI-FAST / RTO: the bank's fee is its own expense from the same wallet, saved right after the transfer
  if (fee) {
    const feeTx = {
      type: EXPENSE, amount: fee.amount, wallet: transaction.wallet, toWallet: '', category: FEE_CATEGORY, subcategory: fee.method,
      note: `${fee.method} fee · to ${transaction.toWallet}`, date: transaction.date,
    };
    const feeTemp = isDemo ? temp + 1 : temp - 1;
    if (isDemo) markSeen(feeTemp);
    commit({
      patch: { transactions: [...list(), { id: feeTemp, ...feeTx }] },
      body: { action: 'add', transaction: feeTx, source: 'app' },
      label: `${fee.method} fee not saved`,
      onDone: (result) => {
        markSeen(result.id);
        applyLocal((txs) => txs.map((t) => (t.id === feeTemp ? { ...t, id: result.id } : t)));
      },
      onFail: () => applyLocal((txs) => txs.filter((t) => t.id !== feeTemp)),
    });
  }
  toast(isDemo ? `Saved #${temp}${fee ? ` + ${fee.method} fee` : ''}` : fee ? `Saved, with the ${fee.method} fee` : 'Saved');
}

async function deleteTransaction(id) {
  commit({
    patch: { transactions: (state.data.transactions || []).filter((t) => t.id !== id) },
    body: { action: 'delete', id },
    label: `Couldn't delete #${id}`,
  });
  toast(`Deleted #${id}`);
}

function openEntry(id = null) {
  if (!state.data) return;
  const tx = id ? (state.data.transactions || []).find((t) => t.id === id) : null;
  if (id && !tx) return;
  if (id && id < 0) { toast('Still saving, one moment…'); return; }
  openEntrySheet({
    data: state.data,
    money,
    moneyFor,
    decimals: decimals(),
    tx,
    onSave: (transaction) => saveTransaction(transaction, tx ? tx.id : null),
    onDelete: tx ? (txId) => deleteTransaction(txId) : null,
  });
}

async function saveBudgets(budgets) {
  const clean = Object.fromEntries(Object.entries(budgets).filter(([, v]) => Number(v) > 0).map(([k, v]) => [k, Number(v)]));
  commit({ patch: { budgets: clean }, body: { action: 'setBudgets', budgets: clean }, label: "Couldn't save the budgets" });
  toast('Budgets saved');
}

function openBudgets() {
  if (!state.data) return;
  const { baseTxs: txs } = computed();
  const current = periodOf(new Date());
  const last = new Date(current.year, current.month - 1, 1);
  const lastMonth = Object.fromEntries(
    byCategory(inMonth(txs, last.getFullYear(), last.getMonth()), EXPENSE).map((c) => [c.category, c.total]),
  );
  openBudgetSheet({
    categories: Object.keys(state.data.categories?.Expense || {}),
    budgets: state.data.budgets || {},
    lastMonth,
    lastMonthLabel: Object.keys(lastMonth).length ? monthLabel(last.getFullYear(), last.getMonth()) : '',
    money,
    onSave: saveBudgets,
  });
}

// Goals: only these fields go to the sheet (progress numbers are calculated, not stored)
const goalFields = (g) => ({ name: g.name, target: g.target, wallet: g.wallet || '', saved: g.wallet ? 0 : g.saved || 0, targetDate: g.targetDate || '' });

async function saveGoal(goal, original) {
  const clean = goalFields(goal);
  const same = (a, b) => a.toLowerCase() === b.toLowerCase();
  if ((state.data.goals || []).some((g) => same(g.name, clean.name) && !(original && same(g.name, original)))) {
    throw new Error(`A goal called “${clean.name}” already exists.`);
  }
  const goals = [...(state.data.goals || [])];
  const at = goals.findIndex((g) => g.name === (original || clean.name));
  if (at === -1) goals.push(clean); else goals[at] = clean;
  commit({ patch: { goals }, body: { action: 'setGoal', goal: clean, original }, label: "Couldn't save the goal" });
  toast(original ? 'Goal updated' : 'Goal created');
}

async function deleteGoal(name) {
  commit({ patch: { goals: (state.data.goals || []).filter((g) => g.name !== name) }, body: { action: 'deleteGoal', name }, label: "Couldn't delete the goal" });
  toast('Goal deleted');
}

/**
 * Adjusting a balance adds an entry (income when it goes up, expense when it goes down, category "Balance
 * adjustment") instead of editing the opening balance, so Cash Flow and Net Worth always move together.
 */
async function saveBalance(name, balance) {
  const current = computed().balances.get(name) || 0;
  const difference = Math.round((balance - current) * 100) / 100;
  if (difference === 0) return;
  const date = formatDateTime(new Date());
  const temp = isDemo ? Math.max(0, ...(state.data.transactions || []).map((t) => t.id)) + 1 : -Date.now();
  if (isDemo) markSeen(temp);
  const entry = {
    id: temp, date, type: difference > 0 ? INCOME : EXPENSE, amount: Math.abs(difference), wallet: name, toWallet: '',
    category: ADJUST_CATEGORY, subcategory: '', note: ADJUST_CATEGORY,
  };
  commit({
    patch: { transactions: [...(state.data.transactions || []), entry] },
    body: { action: 'setBalance', wallet: name, balance, date },
    label: `Couldn't adjust ${name}`,
    onDone: (result) => {
      if (result.transaction) markSeen(result.transaction.id);
      applyLocal((txs) => (result.transaction ? txs.map((t) => (t.id === temp ? result.transaction : t)) : txs.filter((t) => t.id !== temp)));
    },
    onFail: () => applyLocal((txs) => txs.filter((t) => t.id !== temp)),
  });
  toast(`${name} balance updated`);
}

async function saveCard(name, card) {
  commit({
    patch: { wallets: state.data.wallets.map((w) => (w.name === name ? { ...w, card } : w)) },
    body: { action: 'setWalletCard', wallet: name, card },
    label: "Couldn't save the card",
  });
  toast('Card saved');
}

function openCard(name) {
  const wallet = (state.data.wallets || []).find((w) => w.name === name);
  if (!wallet) return;
  const balance = computed().balances.get(name) || 0;
  openCardSheet({ wallet, amountHtml: cardMoney(balance, walletCurrency(name)), negative: balance < 0, onSave: (card) => saveCard(name, card) });
}

function openBalance(name) {
  const wallet = (state.data.wallets || []).find((w) => w.name === name);
  if (!wallet) return;
  openBalanceSheet({ wallet: name, type: wallet.type, current: computed().balances.get(name) || 0, money: (v) => moneyFor(name, v), onSave: (b) => saveBalance(name, b) });
}

// ---------- wallets: add / remove ----------

async function addWallet(wallet) {
  const clean = { name: wallet.name, openingBalance: Number(wallet.openingBalance) || 0, type: wallet.type || 'Other', card: '', currency: wallet.currency || '' };
  commit({ patch: { wallets: [...(state.data.wallets || []), clean] }, body: { action: 'addWallet', wallet }, label: `Couldn't add ${wallet.name}` });
  toast(`${wallet.name} added`);
}

function openNewWallet() {
  if (!state.data) return;
  openWalletSheet({ existing: (state.data.wallets || []).map((w) => w.name), defaultCurrency: currency(), types: (state.data.wallets || []).map((w) => w.type), onSave: addWallet });
}

async function removeWallet(name) {
  const txs = (state.data.transactions || []).filter((t) => t.wallet === name || t.toWallet === name);
  const scheduled = recurringItems().filter((r) => r.wallet === name || r.toWallet === name);
  const goals = (state.data.goals || []).filter((g) => g.wallet === name);
  const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
  const parts = [];
  if (txs.length) parts.push(plural(txs.length, 'transaction'));
  if (scheduled.length) parts.push(plural(scheduled.length, 'recurring item'));
  const warning = parts.length
    ? `Remove “${name}”?\n\nThis also deletes its ${parts.join(' and ')}. A transfer to or from another wallet disappears from that wallet too, so its balance changes. ${goals.length ? `Goals that follow it keep today's balance as their saved amount. ` : ''}This can't be undone.`
    : `Remove the wallet “${name}”?${goals.length ? ' Goals that follow it keep its balance as their saved amount.' : ''}`;
  if (!confirm(warning)) return;
  const balance = computed().balances.get(name) || 0;
  state.view = null;
  history.back();
  commit({
    patch: {
      wallets: state.data.wallets.filter((w) => w.name !== name),
      transactions: (state.data.transactions || []).filter((t) => t.wallet !== name && t.toWallet !== name),
      recurring: recurringItems().filter((r) => r.wallet !== name && r.toWallet !== name),
      goals: (state.data.goals || []).map((g) => (g.wallet === name ? { ...g, wallet: '', saved: Math.max(0, balance) } : g)),
    },
    body: { action: 'deleteWallet', name, force: true },
    label: `Couldn't remove ${name}`,
  });
  toast(`${name} removed`);
}

async function saveWalletEdit(oldName, { name, type, currency: walletCur, renameType = false }) {
  const oldType = (state.data.wallets || []).find((w) => w.name === oldName)?.type;
  const retype = (w) => (w.name === oldName ? { ...w, name, type, currency: walletCur } : renameType && w.type === oldType ? { ...w, type } : w);
  const swap = (v) => (v === oldName ? name : v);
  if (state.view?.wallet === oldName) {
    state.view = { wallet: name };
    history.replaceState({ view: state.view }, '');
  }
  commit({
    patch: {
      wallets: state.data.wallets.map(retype),
      transactions: (state.data.transactions || []).map((t) => ({ ...t, wallet: swap(t.wallet), toWallet: swap(t.toWallet) })),
      recurring: recurringItems().map((r) => ({ ...r, wallet: swap(r.wallet), toWallet: swap(r.toWallet) })),
      goals: (state.data.goals || []).map((g) => ({ ...g, wallet: swap(g.wallet) })),
    },
    body: { action: 'updateWallet', name: oldName, newName: name, type, currency: walletCur, renameType },
    label: `Couldn't update ${oldName}`,
  });
  toast('Wallet updated');
}

function openEditWallet(name) {
  const wallet = (state.data.wallets || []).find((w) => w.name === name);
  if (!wallet) return;
  openWalletSheet({
    existing: state.data.wallets.map((w) => w.name), wallet, defaultCurrency: currency(),
    types: state.data.wallets.map((w) => w.type), sameTypeCount: state.data.wallets.filter((w) => w.type === wallet.type).length,
    onSave: (values) => saveWalletEdit(name, values),
  });
}

/** Moves a wallet up or down; the order (= the order of the cards on Home) is saved in the sheet in the background. */
function moveWallet(name, direction) {
  const wallets = [...(state.data.wallets || [])];
  const i = wallets.findIndex((w) => w.name === name);
  const j = i + direction;
  if (i < 0 || j < 0 || j >= wallets.length) return;
  [wallets[i], wallets[j]] = [wallets[j], wallets[i]];
  // Only the latest order needs to reach Google, so a newer move replaces one that hasn't been sent yet
  commit({ patch: { wallets }, body: { action: 'setWalletOrder', names: wallets.map((w) => w.name) }, label: "Couldn't save the order", key: 'walletOrder' });
}

// ---------- new budget ----------

async function saveNewBudget({ category, limit, isNew }) {
  const categories = isNew
    ? { ...state.data.categories, Expense: { ...state.data.categories.Expense, [category]: [] } }
    : state.data.categories;
  const budgets = { ...(state.data.budgets || {}), [category]: limit };
  if (isNew) commit({ body: { action: 'addCategory', type: 'Expense', name: category }, label: `Couldn't add ${category}` });
  commit({ patch: { categories, budgets }, body: { action: 'setBudgets', budgets }, label: `Couldn't save the budget for ${category}` });
  toast(`Budget for ${category} added`);
}

function openNewBudget() {
  if (!state.data) return;
  openNewBudgetSheet({
    categories: Object.keys(state.data.categories?.Expense || {}),
    budgets: state.data.budgets || {},
    defaultCurrency: currency(),
    onSave: saveNewBudget,
  });
}

// ---------- recurring ----------

const recurringItems = () => state.data?.recurring || [];

async function saveRecurring(transaction, id = null) {
  if (id && id < 0) { toast('Still saving, one moment…'); return; }
  const item = { ...transaction, id: id || undefined, active: transaction.active !== false };
  delete item.date;
  const list = [...recurringItems()];
  const temp = isDemo ? Math.max(0, ...list.map((r) => r.id)) + 1 : -Date.now();
  const full = { ...item, day: Number(item.nextDate.slice(8, 10)), id: id || temp };
  const at = list.findIndex((r) => r.id === id);
  if (at === -1) list.push(full); else list[at] = full;
  commit({
    patch: { recurring: list },
    body: { action: 'setRecurring', item },
    label: "Couldn't save the recurring item",
    // Google may also have added catch-up entries; the reload after sending picks them up
    onDone: (result) => { if (!outbox.pending()) setData({ recurring: result.recurring }); if (result.created) toast(`${result.created} added to your transactions`); },
  });
  toast('Recurring saved');
}

async function deleteRecurring(id) {
  if (id < 0) { toast('Still saving, one moment…'); return; }
  commit({ patch: { recurring: recurringItems().filter((r) => r.id !== id) }, body: { action: 'deleteRecurring', id }, label: "Couldn't delete the recurring item" });
  toast('Recurring item deleted');
}

async function toggleRecurring(id) {
  const item = recurringItems().find((r) => r.id === id);
  if (!item) return;
  await saveRecurring({ ...item, active: !item.active }, id);
  toast(item.active ? 'Paused' : 'Resumed');
}

function openRecurring(id = null) {
  if (!state.data) return;
  const item = id ? recurringItems().find((r) => r.id === id) : null;
  if (id && !item) return;
  openEntrySheet({
    data: state.data,
    money,
    moneyFor,
    decimals: decimals(),
    tx: item ? { ...item, date: `${item.nextDate} 09:00` } : null,
    recurring: { frequency: item?.frequency || 'monthly' },
    onSave: (transaction) => saveRecurring({ ...transaction, active: item ? item.active : true }, item ? item.id : null),
    onDelete: item ? (rid) => deleteRecurring(rid) : null,
  });
}

// ---------- pay cycle ----------

async function saveCycle(values) {
  const clean = { payday: Number(values.payday) || 1, paydayWeekdays: !!values.paydayWeekdays };
  commit({ patch: { settings: clean }, body: { action: 'setSettings', ...clean }, label: "Couldn't save the pay cycle" });
  toast('Pay cycle saved');
}

function openCycle() {
  if (!state.data) return;
  const settingsNow = state.data.settings || { payday: 1, paydayWeekdays: false };
  openPaydaySheet({
    settings: settingsNow,
    preview: (payday, paydayWeekdays) => {
      setPayCycle({ payday, paydayWeekdays }); // try the choice, then put the saved one back
      const now = new Date();
      const { year, month } = periodOf(now);
      const { start, end } = periodBounds(year, month);
      const result = {
        current: periodRange(year, month),
        next: end.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' }),
        start,
      };
      syncCycle();
      return result;
    },
    onSave: saveCycle,
  });
}

const cycleSummary = () => {
  const s = state.data?.settings || { payday: 1, paydayWeekdays: false };
  return s.payday === 1 && !s.paydayWeekdays ? 'Calendar month' : `Starts on day ${s.payday}${s.paydayWeekdays ? ' · weekdays only' : ''}`;
};

const findGoal = (name) => (state.data.goals || []).find((g) => g.name === name);

function openGoal(name = null) {
  if (!state.data) return;
  const goal = name ? findGoal(name) : null;
  openGoalSheet({ goal, wallets: state.data.wallets || [], money, onSave: saveGoal, onDelete: goal ? deleteGoal : null });
}

function toast(message) {
  document.querySelector('.toast')?.remove();
  const el = document.createElement('div');
  el.className = 'toast';
  el.setAttribute('role', 'status');
  el.textContent = message;
  document.body.appendChild(el);
  setTimeout(() => el.classList.add('hide'), 2200);
  setTimeout(() => el.remove(), 2600);
}

// ---------- shared pieces ----------

function amountClass(tx, perspective) {
  if (tx.type === EXPENSE) return 'neg';
  if (tx.type === INCOME) return 'pos';
  if (perspective) return tx.toWallet === perspective ? 'pos' : 'neg';
  return 'neutral';
}

/**
 * A big serif amount: smaller currency symbol, the number counts up on arrival (see countUp()).
 * Signs use a true minus so the figure doesn't jump.
 */
function bigMoney(value, cur = currency()) {
  const { whole, fraction } = splitNumber(value, decimals());
  const count = Number(whole.replace(/\./g, ''));
  return `${cur ? `<span class="cur">${esc(cur)}</span>` : ''}${value < 0 && /[1-9]/.test(whole + fraction) ? '−' : ''}<span class="num" data-count="${count}">${esc(whole)}</span>${fraction ? `<sup class="dec">${fraction}</sup>` : ''}`;
}

/** Amount for a wallet card: smaller currency, true minus sign, no count-up animation inside sheets. */
function cardMoney(value, cur = currency()) {
  const { whole, fraction } = splitNumber(value, decimals());
  return `${cur ? `<span class="cur">${esc(cur)}</span>` : ''}${value < 0 && /[1-9]/.test(whole + fraction) ? '−' : ''}<span class="num">${esc(whole)}</span>${fraction ? `<sup class="dec">${fraction}</sup>` : ''}`;
}

/** Income (+, green) or spending (−, red) with a round icon, used wherever money in/out is shown. */
function flowStat(sign, label, html) {
  const plus = sign === '+';
  return `
    <div class="flow-stat">
      <span class="flow-ico ${plus ? 'pos' : 'neg'}" aria-hidden="true">${plus ? ICONS.plus : ICONS.minus}</span>
      <span class="flow-body"><span class="overline">${label}</span><strong class="${plus ? 'pos' : 'neg'}">${html}</strong></span>
    </div>`;
}

/** Budget circles at the top of Home: one ring per budget (or the biggest spending categories until you set budgets). */
function budgetRings(plan, monthTxs) {
  const rings = plan.budgets.length
    ? [...plan.budgets].sort((a, b) => b.fraction - a.fraction).map((b) => ({ name: b.category, fraction: b.fraction }))
    : byCategory(monthTxs, EXPENSE).slice(0, 6).map((c) => ({ name: c.category, fraction: c.share }));
  const items = rings.map((r) => {
    const pct = Math.round(r.fraction * 100);
    const fill = Math.max(0, Math.min(100, pct));
    return `
      <button class="bring" data-action="open-budget" data-name="${esc(r.name)}" aria-label="${esc(r.name)}: ${pct}%${plan.budgets.length ? ' of budget' : ' of spending'}">
        <span class="bring-ring ${plan.budgets.length && r.fraction > 1 ? 'neg' : ''}" style="--cat:${categoryColour(r.name)}">
          <svg viewBox="0 0 64 64" aria-hidden="true"><circle class="bring-track" cx="32" cy="32" r="29" pathLength="100"/><circle class="bring-fill" cx="32" cy="32" r="29" pathLength="100" stroke-dasharray="100" stroke-dashoffset="${100 - fill}"/></svg>
          <span class="bring-icon">${categoryIcon(r.name)}</span>
        </span>
        <span class="bring-name">${esc(r.name)}</span>
      </button>`;
  });
  items.push(`
      <button class="bring bring-add" data-action="edit-budgets" aria-label="${plan.budgets.length ? 'Edit budgets' : 'Set budgets'}">
        <span class="bring-ring"><span class="bring-icon">${ICONS.plus}</span></span>
        <span class="bring-name">${plan.budgets.length ? 'Edit' : 'Set budgets'}</span>
      </button>`);
  return `<section class="brings" aria-label="Budgets">${items.join('')}</section>`;
}

function txRow(tx, { perspective = null, query = '', hideSub = false } = {}) {
  const cls = amountClass(tx, perspective);
  const sign = cls === 'neg' ? '−' : cls === 'pos' ? '+' : '';
  // Three lines: category, wallet, note (small)
  let iconHtml, title, wallet;
  if (tx.type === TRANSFER) {
    iconHtml = icon('arrows-left-right');
    title = esc('Transfer');
    wallet = `${highlight(tx.wallet, query)} → ${highlight(tx.toWallet, query)}`;
  } else {
    iconHtml = categoryIcon(tx.category);
    title = highlight(tx.category || 'Uncategorized', query) + (tx.subcategory && !hideSub ? ` <span class="tx-sub">› ${highlight(tx.subcategory, query)}</span>` : '');
    wallet = highlight(tx.wallet, query);
  }
  const time = tx.when.toTimeString().slice(0, 5);
  // Tap to edit; swipe left to reveal Delete
  return `
    <li class="swipe">
      <button class="swipe-delete" data-action="delete-tx" data-id="${tx.id}" tabindex="-1">${ICONS.trash}<span>Delete</span></button>
      <div class="tx" data-action="edit-tx" data-id="${tx.id}" role="button" tabindex="0">
        <span class="tx-icon tall ${tx.type.toLowerCase()}" style="--cat:${tx.type === TRANSFER ? 'var(--accent-text)' : categoryColour(tx.category)}">${iconHtml}</span>
        <span class="tx-main">
          <span class="tx-title">${title}</span>
          <span class="tx-detail">${wallet}</span>
          <span class="tx-note">${tx.note ? highlight(tx.note, query) : ''}</span>
        </span>
        <span class="tx-side">
          <span class="amount ${cls}">${sign}${listMoney(tx.amount, walletCurrency(tx.wallet))}</span>
          <span class="tx-time">${tx.id < 0 ? 'Saving…' : `#${tx.id}`} · ${time}</span>
        </span>
      </div>
    </li>`;
}

/** Transactions grouped by day; each day shows what went out that day. */
function txListByDay(txs, { perspective = null, limit = state.limit, showMore = true, query = '', hideSub = false } = {}) {
  if (!txs.length) return '<p class="empty">No transactions found.</p>';
  const now = new Date();
  const shown = txs.slice(0, limit);
  const days = [];
  for (const tx of shown) {
    const label = dayLabel(tx.when, now);
    if (days[days.length - 1]?.label !== label) days.push({ label, txs: [] });
    days[days.length - 1].txs.push(tx);
  }
  let html = days.map((day) => {
    const { baseNames } = computed();
    const out = day.txs.reduce((sum, t) => sum + (t.type === EXPENSE && baseNames.has(t.wallet) ? t.amount : 0), 0);
    return `
      <h3 class="day"><span>${esc(day.label)}</span>${out ? `<span class="day-total">−${listMoney(out)}</span>` : ''}</h3>
      <ul class="card list">${day.txs.map((tx) => txRow(tx, { perspective, query, hideSub })).join('')}</ul>`;
  }).join('');
  if (showMore && txs.length > limit) {
    html += `<button class="btn-secondary" data-action="more">Show more (${txs.length - limit} left)</button>`;
  }
  return html;
}

function bar(fraction, cls = '') {
  const width = Math.max(0, Math.min(100, fraction * 100));
  return `<span class="bar ${cls}"><span style="width:${width.toFixed(1)}%"></span></span>`;
}

const budgetClass = (fraction) => (fraction > 1 ? 'neg' : fraction >= 0.9 ? 'warn' : fraction >= 0.75 ? 'caution' : 'pos');

/** Amount for lists: "Rp 12.345" with the decimals (if on) as a small raised number. */
function listMoney(value, cur = currency()) {
  const { whole, fraction } = splitNumber(value, decimals());
  return `${esc(cur ? `${cur} ` : '')}${esc(whole)}${fraction ? `<sup class="dec">${fraction}</sup>` : ''}`;
}

/** An amount that never breaks across lines ("Rp" stays with the number). */
const nb = (value) => `<span class="nowrap">${esc(money(value))}</span>`;

/** One budget: icon in the category's colour, name and a bar (the dot is where you'd be if you spent evenly), spent on the right. */
function budgetRow(b, plan) {
  const over = b.fraction > 1;
  const pace = Math.round(plan.elapsed * 100);
  return `
    <li><button class="bud-row ${over ? 'over' : ''}" style="--cat:${categoryColour(b.category)}" data-action="open-budget" data-name="${esc(b.category)}" aria-label="${esc(b.category)}: ${esc(money(b.spent))} of ${esc(money(b.limit))}${over ? ', over budget' : ''}. Open details">
      <span class="bud-icon">${categoryIcon(b.category)}</span>
      <span class="bud-mid">
        <span class="bud-name">${esc(b.category)}</span>
        <span class="bud-bar"><span class="bud-fill" style="width:${Math.max(0, Math.min(100, b.fraction * 100)).toFixed(1)}%"></span>${plan.elapsed > 0 && plan.elapsed < 1 ? `<span class="bud-pace" style="left:${pace}%"></span>` : ''}</span>
      </span>
      <span class="bud-right">
        <strong class="${over ? 'neg' : ''}">${nb(b.spent)}</strong>
        <span class="muted">of ${esc(formatMoney(b.limit, { decimals: decimals() }))}</span>
      </span>
    </button></li>`;
}

function monthNav() {
  const { year, month } = state.month;
  const current = periodOf(new Date());
  const atCurrent = year > current.year || (year === current.year && month >= current.month);
  return `
    <div class="month-nav">
      <button class="icon-btn" data-action="month" data-delta="-1" aria-label="Previous month">${ICONS.left}</button>
      <h2>${esc(monthLabel(year, month))}${isCustomCycle() ? `<small>${esc(periodRange(year, month))}</small>` : ''}</h2>
      <button class="icon-btn" data-action="month" data-delta="1" aria-label="Next month" ${atCurrent ? 'disabled' : ''}>${ICONS.right}</button>
    </div>`;
}

const sectionTitle = (title, action = '') => `<h2 class="section-title"><span>${title}</span>${action}</h2>`;

/** Progress ring for a goal (single series: the number in the middle names it, no legend needed). */
function ring(fraction, cls = '') {
  const pct = Math.round(fraction * 100);
  return `
    <span class="ring ${cls}" role="img" aria-label="${pct}% saved">
      <svg viewBox="0 0 56 56" aria-hidden="true">
        <circle class="ring-track" cx="28" cy="28" r="24" pathLength="100"/>
        <circle class="ring-fill" cx="28" cy="28" r="24" pathLength="100" stroke-dasharray="100" stroke-dashoffset="${100 - pct}"/>
      </svg>
      <span class="ring-label">${pct}<small>%</small></span>
    </span>`;
}

function goalPace(g) {
  if (g.reached) return `<span class="pos">Reached ${icon('confetti')}</span>`;
  const date = g.targetDate ? new Date(`${g.targetDate}T12:00`).toLocaleDateString('en-GB', { month: 'short', year: 'numeric' }) : '';
  if (g.overdue) return `<span class="warn">Target date passed</span> · ${nb(g.remaining)} to go`;
  if (g.perMonth) return `≈ ${nb(g.perMonth)} a month until ${esc(date)}`;
  return `${nb(g.remaining)} to go`;
}

const goalsWithProgress = () => {
  const { balances } = computed();
  const now = new Date();
  return (state.data.goals || []).map((g) => goalProgress(g, balances, now));
};

// ---------- screens ----------

const HIDE_KEY = 'expense-tracker.hide-amounts';
state.hideAmounts = storage.get(HIDE_KEY) === true;
const MONTH_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** Overview on Home: net cash flow for the chosen period, income (+, green) and spending (−, red) as pills. */
function overviewCard(baseTxs, cycle) {
  const last = state.overviewPeriod === 'last';
  const d = last ? new Date(cycle.year, cycle.month - 1, 1) : new Date(cycle.year, cycle.month, 1);
  const totals = monthTotals(inMonth(baseTxs, d.getFullYear(), d.getMonth()));
  const hide = state.hideAmounts;
  const show = (value) => (hide ? `${esc(currency())} ••••••` : listMoney(Math.abs(value)));
  const net = totals.net;
  return `
    <section class="overview" aria-label="Overview">
      <div class="overview-head">
        <span class="overview-title">Overview</span>
        <button class="icon-btn overview-eye" data-action="toggle-amounts" aria-pressed="${hide}" aria-label="${hide ? 'Show amounts' : 'Hide amounts'}">${hide ? ICONS.eyeOff : ICONS.eye}</button>
        <label class="period-pill"><span class="sr-only">Period</span>
          <select data-overview-period>
            <option value="this" ${last ? '' : 'selected'}>This month</option>
            <option value="last" ${last ? 'selected' : ''}>Last month</option>
          </select>${ICONS.caret}</label>
      </div>
      <div class="overview-body">
        <strong class="overview-net ${hide ? '' : net < 0 ? 'neg' : 'pos'}">${hide ? '' : net < 0 ? '−' : '+'}${show(net)}</strong>
        <span class="muted small">Cash flow · ${esc(periodRange(d.getFullYear(), d.getMonth()))}</span>
        <div class="flow-pills">
          <span class="flow-pill pos" aria-label="Income ${esc(hide ? 'hidden' : money(totals.income))}"><span class="flow-pill-ico" aria-hidden="true">${ICONS.plus}</span>${show(totals.income)}</span>
          <span class="flow-pill neg" aria-label="Spending ${esc(hide ? 'hidden' : money(totals.expense))}"><span class="flow-pill-ico" aria-hidden="true">${ICONS.minus}</span>${show(totals.expense)}</span>
        </div>
      </div>
    </section>`;
}

/**
 * Spending for the last 6 months as single columns on one axis. This month's column adds what's still
 * scheduled before payday as a hatched cap, so you see where the month is heading.
 */
function spendChart(baseTxs, cycle, dueOut) {
  const months = cashFlow(baseTxs, cycle.year, cycle.month, 6);
  if (!months.some((m) => m.expense) && !dueOut) return '';
  const max = niceMax(Math.max(1, ...months.map((m, i) => m.expense + (i === months.length - 1 ? dueOut : 0))));
  const spent = months.filter((m) => m.expense > 0); // months without entries (before you started) don't count
  const avg = spent.reduce((sum, m) => sum + m.expense, 0) / Math.max(1, spent.length);
  const cols = months.map((m, i) => {
    const current = i === months.length - 1;
    const h = (v) => `${((v / max) * 100).toFixed(2)}%`;
    const label = `${MONTH_SHORT[m.month]} ${m.year}: spent ${money(m.expense)}${current && dueOut ? `, ${money(dueOut)} still scheduled` : ''}`;
    return `
      <div class="sc-col ${current ? 'current' : ''}" role="img" aria-label="${esc(label)}" title="${esc(label)}">
        <div class="sc-stack">
          ${current ? `<span class="sc-val">${esc(compactNumber(m.expense))}</span>` : ''}
          ${current && dueOut ? `<span class="sc-due" style="height:${h(dueOut)}"></span>` : ''}
          <span class="sc-bar" style="height:${h(m.expense)}"></span>
        </div>
        <span class="sc-month">${MONTH_SHORT[m.month]}</span>
      </div>`;
  }).join('');
  return `
    <section class="card spend-chart" aria-label="Spending, last 6 months">
      <span class="muted small">Spent · last 6 months</span>
      <strong class="spend-avg">${nb(avg)} <small class="muted">avg / month</small></strong>
      <div class="sc-plot"><span class="sc-grid" aria-hidden="true"></span>${cols}</div>
      <ul class="legend">
        <li><span class="swatch sc-swatch"></span>Spent</li>
        ${dueOut ? '<li><span class="swatch sc-swatch due"></span>Scheduled, still to come</li>' : ''}
      </ul>
    </section>`;
}

/**
 * Recurring items still to come before the next payday (only for the current month; a past month has none):
 * {count, out: default-currency spending still scheduled}.
 */
function scheduledFor(year, month) {
  const now = periodOf(new Date());
  if (year !== now.year || month !== now.month) return { count: 0, out: 0 };
  const end = periodBounds(year, month).end;
  let count = 0;
  let out = 0;
  for (const item of recurringItems().filter((r) => r.active)) {
    const dates = occurrences(item, end);
    count += dates.length;
    if (item.type === EXPENSE && isBase(walletOf(item.wallet))) out += dates.length * item.amount;
  }
  return { count, out };
}

function renderHome() {
  const { txs, baseTxs } = computed();
  const now = new Date();
  const cycle = periodOf(now);
  const monthTxs = inMonth(baseTxs, cycle.year, cycle.month);
  const plan = monthPlan(state.data.budgets, monthTxs, cycle.year, cycle.month, now);
  const { count: dueCount, out: dueOut } = scheduledFor(cycle.year, cycle.month);
  const scheduled = dueCount
    ? `<button class="card scheduled" data-action="open-view" data-view="recurring">
        <span class="scheduled-ico">${ICONS.repeat}</span>
        <span class="scheduled-text"><strong>Scheduled</strong><span class="muted small">${dueCount} coming up before payday</span></span>
        ${dueOut ? `<span class="scheduled-amount neg">−${nb(dueOut)}</span>` : ''}
      </button>`
    : '';

  return `
    ${overviewCard(baseTxs, cycle)}
    <section class="gap-lg">
      ${sectionTitle('Budgets', '<button class="link" data-action="plan" data-plan="budgets">See all</button>')}
      ${budgetRings(plan, monthTxs)}
    </section>
    ${spendChart(baseTxs, cycle, dueOut)}
    ${scheduled}
    <section class="gap-xl">
      ${sectionTitle('Recent', '<button class="link" data-action="open-view" data-view="transactions">See all</button>')}
      ${txs.length ? txListByDay(txs, { limit: 5, showMore: false, hideSub: true }) : '<p class="empty">No transactions yet. Tap <strong>+</strong> to add one.</p>'}
    </section>`;
}

const NW_RANGES = {
  '7d': { label: '7D', name: 'Last 7 days, day by day' },
  '2m': { label: '2M', name: 'Last 2 months, week by week' },
  '6m': { label: '6M', name: 'Last 6 months, month by month' },
  custom: { label: 'Custom', name: 'Your own dates' },
};
state.nwRange = '7d';
const isoDay = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const SHORT_DAY = (d) => d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });

/**
 * The ends of the periods to plot for a range, oldest first (each is "the moment that day ends"):
 * 7D = each of the last 7 days, 2M = every 7 days for 9 weeks, 6M = the end of each of the last 6 months
 * (pay cycles when you set a payday), the last point always being now. Custom picks days, weeks or months
 * by length.
 */
function worthPoints(range, now = new Date()) {
  const endOf = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1);
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const days = (n, step, last) => Array.from({ length: n }, (_, i) => new Date(last.getFullYear(), last.getMonth(), last.getDate() - (n - 1 - i) * step));
  if (range === '7d') return days(7, 1, today).map((d) => ({ at: endOf(d), label: d.toLocaleDateString('en-GB', { weekday: 'short' }), long: d.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'short' }) }));
  if (range === '2m') return days(9, 7, today).map((d) => ({ at: endOf(d), label: SHORT_DAY(d), long: `Week to ${SHORT_DAY(d)}` }));
  if (range === '6m') {
    const cur = periodOf(now);
    return Array.from({ length: 6 }, (_, i) => {
      const m = new Date(cur.year, cur.month - (5 - i), 1);
      const end = i === 5 ? endOf(today) : periodBounds(m.getFullYear(), m.getMonth()).end;
      return { at: end, label: m.toLocaleDateString('en-GB', { month: 'short' }), long: i === 5 ? `${monthLabel(m.getFullYear(), m.getMonth())} (so far)` : `End of ${monthLabel(m.getFullYear(), m.getMonth())}` };
    });
  }
  // custom: from–to, at most 12 points
  const from = new Date(`${state.nwFrom}T00:00`);
  const to = new Date(`${state.nwTo}T00:00`);
  if (!(from <= to)) return [];
  const span = Math.round((to - from) / 86400000) + 1;
  const step = span <= 14 ? 1 : span <= 98 ? 7 : Math.ceil(span / 12);
  const n = Math.min(14, Math.floor((span - 1) / step) + 1);
  return days(n, step, to).map((d) => ({ at: endOf(d), label: SHORT_DAY(d), long: step === 1 ? d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }) : `${step === 7 ? 'Week' : `${step} days`} to ${SHORT_DAY(d)} ${d.getFullYear()}` }));
}

/** Net worth (default-currency wallets) at the end of each point: opening balances plus every entry up to then. */
function worthSeries(points) {
  const { txs } = computed();
  const base = new Set((state.data.wallets || []).filter(isBase).map((w) => w.name));
  const opening = (state.data.wallets || []).filter(isBase).reduce((sum, w) => sum + (Number(w.openingBalance) || 0), 0);
  const effect = (t) => {
    if (t.type === INCOME) return base.has(t.wallet) ? t.amount : 0;
    if (t.type === EXPENSE) return base.has(t.wallet) ? -t.amount : 0;
    return (base.has(t.toWallet) ? t.amount : 0) - (base.has(t.wallet) ? t.amount : 0);
  };
  const sorted = [...txs].sort((a, b) => a.when - b.when);
  let i = 0;
  let value = opening;
  return points.map((p) => {
    while (i < sorted.length && sorted[i].when < p.at) value += effect(sorted[i++]);
    return { ...p, value: Math.round(value * 100) / 100 };
  });
}

/** Wallets: net worth over time, with 7D / 2M / 6M / custom ranges. */
function worthChart(wallets) {
  if (!wallets.length) return '';
  const range = NW_RANGES[state.nwRange] ? state.nwRange : '7d';
  if (!state.nwTo) state.nwTo = isoDay(new Date());
  if (!state.nwFrom) state.nwFrom = isoDay(new Date(Date.now() - 30 * 86400000));
  const tabs = Object.entries(NW_RANGES).map(([key, r]) => `<button role="tab" type="button" class="seg ${key === range ? 'active' : ''}" data-action="nw-range" data-range="${key}" aria-selected="${key === range}" aria-label="${r.name}">${r.label}</button>`).join('');
  const custom = range === 'custom' ? `
      <div class="nw-dates">
        <label>From <input type="date" data-nw-date="from" value="${state.nwFrom}" max="${isoDay(new Date())}"></label>
        <label>To <input type="date" data-nw-date="to" value="${state.nwTo}" max="${isoDay(new Date())}"></label>
      </div>` : '';
  let body;
  if (state.data.partial) {
    body = '<p class="muted small nw-wait">The chart appears once older entries have loaded…</p>';
  } else {
    const series = worthSeries(worthPoints(range));
    if (!series.length) {
      body = '<p class="muted small nw-wait">Choose a start date before the end date.</p>';
    } else {
      const first = series[0].value;
      const last = series[series.length - 1].value;
      const change = last - first;
      body = `
      <div class="nw-head">
        <strong class="worth-net ${last < 0 ? 'neg' : ''}">${bigMoney(last)}</strong>
        <span class="nw-change ${change < 0 ? 'neg' : change > 0 ? 'pos' : 'muted'}">${change > 0 ? '▲ +' : change < 0 ? '▼ −' : ''}${nb(Math.abs(change))} <span class="muted">${esc(range === 'custom' ? 'in this range' : `in ${NW_RANGES[range].name.split(',')[0].toLowerCase()}`)}</span></span>
      </div>
      <div class="nw-chart">${lineChart(series, money)}</div>`;
    }
  }
  return `
    <section class="worth-card" aria-label="Net worth over time">
      <div class="nw-top"><span class="muted small">Net worth</span></div>
      ${body}
      <div class="segmented four nw-tabs" role="tablist" aria-label="Range">${tabs}</div>
      ${custom}
    </section>`;
}

const stackOpen = {}; // per currency: which card is pulled out of the stack (none = the last one shows in full)

/** The wallets of one currency as a stack: each card shows its top strip; one card is pulled out in full. */
function walletStack(group) {
  const n = group.wallets.length;
  const open = Math.min(stackOpen[group.currency] ?? n - 1, n - 1);
  const cards = group.wallets.map((w, i) => {
    const style = parseCard(w.card, w.type);
    const cur = w.currency || currency();
    return cardHtml({
      title: w.name,
      kicker: w.type,
      caption: w.balance < 0 ? 'Owed' : 'Balance',
      amountHtml: cardMoney(w.balance, cur),
      footHtml: esc(style.label),
      style,
      wallet: w.name,
      negative: w.balance < 0,
      extraClass: i > open ? 'after' : '',
      extraStyle: `--i:${i}`,
      attrs: `data-action="stack-card" data-i="${i}" data-name="${esc(w.name)}" aria-expanded="${i === open}" aria-label="${esc(`${w.name}, ${w.type}: ${moneyFor(w.name, w.balance)}`)}"`,
    });
  });
  return `<div class="wstack"><div class="wstack-cards ${open < n - 1 ? 'has-open' : ''}" data-group="${esc(group.currency)}" data-n="${n}" style="--n:${n}">${cards.join('')}</div></div>`;
}

/** Tap a card in a stack: pull it out; tap the pulled-out card again to open the wallet. */
function pickStackCard(card) {
  const stack = card.closest('.wstack-cards');
  const n = Number(stack.dataset.n);
  const i = Number(card.dataset.i);
  const group = stack.dataset.group;
  const open = Math.min(stackOpen[group] ?? n - 1, n - 1);
  if (i === open) {
    openView({ wallet: card.dataset.name });
    return;
  }
  stackOpen[group] = i;
  stack.classList.toggle('has-open', i < n - 1);
  stack.querySelectorAll('.wcard').forEach((el, k) => {
    el.classList.toggle('after', k > i);
    el.setAttribute('aria-expanded', String(k === i));
  });
}

function renderWallets() {
  const { balances } = computed();
  const wallets = state.data.wallets || [];

  const summary = worthChart(wallets);

  let list;
  if (state.reorder) {
    // One flat list in card order, with up / down buttons
    list = `
      <div class="reorder-head"><span class="muted small">Move a wallet up or down. The stacks show the cards in this order.</span><button class="link" data-action="done-reorder">Done</button></div>
      <ul class="card list">
        ${wallets.map((w, i) => `
          <li class="reorder-row">
            <span class="row-label">${esc(w.name)} <small class="muted">${esc(w.type || 'Other')}</small></span>
            <button class="icon-btn move" data-action="move-wallet" data-name="${esc(w.name)}" data-dir="-1" aria-label="Move ${esc(w.name)} up" ${i === 0 ? 'disabled' : ''}>${icon('arrow-up')}</button>
            <button class="icon-btn move" data-action="move-wallet" data-name="${esc(w.name)}" data-dir="1" aria-label="Move ${esc(w.name)} down" ${i === wallets.length - 1 ? 'disabled' : ''}>${icon('arrow-down')}</button>
          </li>`).join('')}
      </ul>`;
  } else {
    // One stack per currency: the default one, then every other currency
    list = groupByCurrency(wallets, balances, currency()).map((group) => `
    <h3 class="group-title"><span>${esc(group.base ? (currency() || 'Accounts') : group.currency)}</span><span class="${group.total < 0 ? 'neg' : ''}">${listMoney(group.total, group.base ? currency() : group.currency)}</span></h3>
    ${walletStack(group)}`).join('');
  }
  return `
    ${summary}
    <section class="gap-lg">
      ${list || '<p class="empty">No wallets yet. Add your first one below.</p>'}
    </section>
    <button class="btn-secondary" data-action="add-wallet">+ New wallet</button>
    <p class="hint small">Tap a card to pull it out of the stack, and tap it again to open the wallet. Use ⋯ to reorder the wallets.</p>`;
}

function renderMore() {
  const active = recurringItems().filter((r) => r.active).length;
  const goals = (state.data.goals || []).length;
  const rows = [
    ['open-view', 'transactions', ICONS.transactions, 'Transactions', 'Search, filter and export'],
    ['open-view', 'recurring', ICONS.repeat, 'Recurring', recurringItems().length ? `${active} active` : 'Rent, subscriptions, salary…'],
    ['plan', 'goals', ICONS.goal, 'Goals', goals ? `${goals} saving goal${goals === 1 ? '' : 's'}` : 'Save for something'],
    ['open-view', 'categories', icon('tag'), 'Categories', 'Edit categories and subcategories'],
    ['notifications', '', icon('bell'), 'Notifications', unreadCount(notifyStore) ? `${unreadCount(notifyStore)} unread` : 'Reminders and insights'],
    ['cycle', '', ICONS.calendar, 'Pay cycle', cycleSummary()],
    ['settings', '', ICONS.settings, 'Settings', 'Connection, currency, decimals'],
  ];
  return `
    <ul class="card list menu">
      ${rows.map(([action, value, icon, label, sub]) => `
        <li>
          <button class="row menu-row" data-action="${action}" data-view="${value}" data-plan="${value}">
            <span class="menu-ico">${icon}</span>
            <span class="menu-text"><span class="row-label">${label}</span><span class="muted small">${esc(sub)}</span></span>
            <span class="row-chevron">${ICONS.chevron}</span>
          </button>
        </li>`).join('')}
    </ul>
    <section class="gap-lg">${appearancePicker()}</section>
    <p class="hint small">WhatTheFund ${APP_VERSION}</p>`;
}

function renderRecurring() {
  const items = [...recurringItems()].sort((a, b) => (a.active === b.active ? a.nextDate.localeCompare(b.nextDate) : a.active ? -1 : 1));
  if (!items.length) {
    return `
      <section class="card empty-card">
        <p class="empty-icon">${icon('repeat')}</p>
        <h2>Nothing repeats yet</h2>
        <p class="muted">Rent, subscriptions, a salary: set it once and it's added to your transactions on the day, every day, week, month or year.</p>
        <button class="btn-primary" data-action="new-recurring">New recurring item</button>
      </section>`;
  }
  const now = new Date();
  const horizon = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 31);
  let out = 0;
  let inc = 0;
  for (const item of items.filter((r) => r.active)) {
    const count = occurrences(item, horizon).length;
    if (!isBase(walletOf(item.wallet))) continue;
    if (item.type === EXPENSE) out += count * item.amount;
    if (item.type === INCOME) inc += count * item.amount;
  }
  const row = (item) => {
    const title = item.type === TRANSFER ? 'Transfer' : item.note || item.subcategory || item.category;
    const iconHtml = item.type === TRANSFER ? icon('arrows-left-right') : categoryIcon(item.category);
    const cls = item.type === EXPENSE ? 'neg' : item.type === INCOME ? 'pos' : 'neutral';
    const sign = item.type === EXPENSE ? '−' : item.type === INCOME ? '+' : '';
    const next = item.nextDate ? new Date(`${item.nextDate}T12:00`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' }) : '—';
    const where = item.type === TRANSFER ? `${esc(item.wallet)} → ${esc(item.toWallet)}` : esc(item.wallet);
    return `
      <li class="card recur ${item.active ? '' : 'paused'}">
        <button class="recur-main" data-action="edit-recurring" data-id="${item.id}" aria-label="Edit ${esc(title)}">
          <span class="tx-icon ${item.type.toLowerCase()}">${iconHtml}</span>
          <span class="tx-main">
            <span class="tx-title">${esc(title)}</span>
            <span class="tx-detail">${esc(FREQUENCY_NAMES[item.frequency] || item.frequency)} · ${where}</span>
          </span>
          <span class="tx-side"><span class="amount ${cls}">${sign}${listMoney(item.amount, walletCurrency(item.wallet))}</span></span>
        </button>
        <div class="goal-foot">
          <span class="muted small">${item.active ? `Next: ${esc(next)}` : 'Paused'}</span>
          <button class="pill-btn" data-action="toggle-recurring" data-id="${item.id}">${item.active ? 'Pause' : 'Resume'}</button>
        </div>
      </li>`;
  };
  return `
    <section class="card cash-card">
      <span class="tile-head"><span class="overline">Next 30 days</span></span>
      <div class="flow-pair">
        ${flowStat('+', 'Coming in', nb(inc))}
        ${flowStat('−', 'Going out', nb(out))}
      </div>
    </section>
    <ul class="goal-list gap-lg">${items.map(row).join('')}</ul>
    <button class="btn-secondary" data-action="new-recurring">+ New recurring item</button>
    <p class="hint small">Items are added to your transactions on their day, also when you haven't opened the app.</p>`;
}

function planSwitch() {
  return `
    <div class="segmented two" role="tablist">
      ${[['budgets', 'Budgets'], ['goals', 'Goals']].map(([v, label]) => `
        <button type="button" role="tab" aria-selected="${state.plan === v}" class="seg ${state.plan === v ? 'active' : ''}" data-action="plan" data-plan="${v}">${label}</button>`).join('')}
    </div>`;
}

function renderPlan() {
  return planSwitch() + (state.plan === 'goals' ? renderGoals() : renderBudgets());
}

const digitsOf = (text) => { const d = String(text ?? '').replace(/[^\d]/g, ''); return d ? Number(d) : 0; };
const $input = (selector) => app.querySelector(selector);

/**
 * One budget category, for the month picked on Budgets: spent against the limit (with where you'd be at an even
 * pace), the limit to edit or remove, a ring of spending by subcategory, the last 6 months against the limit,
 * a few numbers, and the month's entries.
 */
function renderBudget(name) {
  const { baseTxs } = computed();
  const { year, month } = state.month;
  const limit = Number(state.data.budgets?.[name]) || 0;
  const mine = (txs) => txs.filter((t) => t.type === EXPENSE && t.category === name);
  const entries = mine(inMonth(baseTxs, year, month));
  const spent = entries.reduce((sum, t) => sum + t.amount, 0);
  const plan = monthPlan(limit ? { [name]: limit } : {}, entries, year, month, new Date());
  const colour = categoryColour(name);
  const fraction = limit ? spent / limit : 0;
  const over = limit > 0 && spent > limit;
  const left = limit - spent;

  // ---- summary ----
  const status = !limit
    ? '<span class="muted">No budget set for this category yet.</span>'
    : over
      ? `<span class="neg">Over by ${nb(-left)}</span>`
      : plan.daysLeft > 0
        ? `${nb(left)} left · ≈ <strong>${nb(left / plan.daysLeft)}</strong> a day for ${plan.daysLeft} day${plan.daysLeft === 1 ? '' : 's'}`
        : `${nb(left)} left`;
  const pace = Math.round(plan.elapsed * 100);
  const summary = `
    <section class="card bdet-sum ${over ? 'over' : ''}" style="--cat:${colour}">
      <div class="bdet-top">
        <span class="bud-icon">${categoryIcon(name)}</span>
        <span class="bdet-amounts"><strong class="${over ? 'neg' : ''}">${nb(spent)}</strong><span class="muted">${limit ? `of ${nb(limit)} budgeted` : 'spent'}</span></span>
        ${limit ? `<span class="bdet-pct ${budgetClass(fraction)}">${Math.round(fraction * 100)}%</span>` : ''}
      </div>
      ${limit ? `<span class="bud-bar bdet-bar"><span class="bud-fill" style="width:${Math.max(0, Math.min(100, fraction * 100)).toFixed(1)}%"></span>${plan.elapsed > 0 && plan.elapsed < 1 ? `<span class="bud-pace" style="left:${pace}%" title="Where an even pace would be"></span>` : ''}</span>` : ''}
      <p class="bdet-status">${status}</p>
      ${limit && plan.elapsed > 0 && plan.elapsed < 1 ? '<p class="muted small bdet-legend"><span class="bdet-dot"></span>where you\'d be at an even pace</p>' : ''}
    </section>`;

  // ---- edit ----
  const edit = `
    <section class="card bdet-edit">
      <label class="field-label" for="bdet-limit">Monthly budget${currency() ? ` (${esc(currency())})` : ''}</label>
      <div class="bdet-edit-row">
        <input id="bdet-limit" class="note-input" data-budget-limit inputmode="numeric" placeholder="0" value="${limit ? esc(formatNumber(limit)) : ''}">
        <button class="btn-primary bdet-save" data-action="budget-save">${limit ? 'Save' : 'Set budget'}</button>
      </div>
      ${limit ? '<button class="link danger bdet-remove" data-action="budget-remove">Remove this budget</button>' : ''}
    </section>`;

  // ---- breakdown by subcategory (colours follow the subcategory's place in the Categories tab) ----
  const subsOrder = state.data.categories?.Expense?.[name] || [];
  const bySub = new Map();
  for (const t of entries) {
    const key = t.subcategory || '';
    bySub.set(key, (bySub.get(key) || 0) + t.amount);
  }
  const subParts = [...bySub].sort((a, b) => b[1] - a[1]).map(([sub, value]) => {
    const i = subsOrder.indexOf(sub);
    return { name: sub || 'No subcategory', value, slot: sub && i >= 0 && i < 7 ? i + 1 : 0 };
  });
  const breakdown = spent > 0 ? `
    <section class="gap-lg">
      ${sectionTitle('Breakdown')}
      <div class="card bdet-chart">${ringChart({
        parts: subParts,
        centre: `<span class="rc-kicker">${entries.length} entr${entries.length === 1 ? 'y' : 'ies'}</span><strong class="rc-big">${nb(spent)}</strong>`,
        label: `${name} by subcategory`,
        money,
      })}</div>
    </section>` : '';

  // ---- last 6 months against the limit ----
  const months = Array.from({ length: 6 }, (_, i) => {
    const d = new Date(year, month - (5 - i), 1);
    const total = mine(inMonth(baseTxs, d.getFullYear(), d.getMonth())).reduce((sum, t) => sum + t.amount, 0);
    return { year: d.getFullYear(), month: d.getMonth(), total };
  });
  const top = niceMax(Math.max(1, limit, ...months.map((m) => m.total)) * 1.15); // headroom so the budget line never sits on the edge
  const h = (v) => `${((v / top) * 100).toFixed(2)}%`;
  const avg6 = months.reduce((sum, m) => sum + m.total, 0) / months.filter((m) => m.total > 0).length || 0;
  const history = months.some((m) => m.total) ? `
    <section class="gap-lg">
      ${sectionTitle('Last 6 months')}
      <div class="card spend-chart bdet-hist">
        <span class="muted small">Average ${nb(avg6)} a month${limit ? ` · budget ${nb(limit)}` : ''}</span>
        <div class="sc-plot">
          <span class="sc-grid" aria-hidden="true"></span>
          ${limit ? `<span class="bdet-limit" style="bottom:calc(22px + (100% - 22px) * ${(limit / top).toFixed(4)})" aria-hidden="true"></span>` : ''}
          ${months.map((m, i) => {
            const label = `${MONTH_SHORT[m.month]} ${m.year}: spent ${money(m.total)}${limit ? ` of ${money(limit)}` : ''}`;
            return `<div class="sc-col ${i === 5 ? 'current' : ''}" role="img" aria-label="${esc(label)}" title="${esc(label)}">
              <div class="sc-stack">${i === 5 ? `<span class="sc-val">${esc(compactNumber(m.total))}</span>` : ''}<span class="sc-bar ${limit && m.total > limit ? 'over' : ''}" style="height:${h(m.total)}"></span></div>
              <span class="sc-month">${MONTH_SHORT[m.month]}</span></div>`;
          }).join('')}
        </div>
        <ul class="legend"><li><span class="swatch sc-swatch"></span>Spent</li>${limit ? '<li><span class="swatch bdet-limit-swatch"></span>Budget</li>' : ''}${limit && months.some((m) => m.total > limit) ? '<li><span class="swatch" style="--slot:var(--neg)"></span>Over budget</li>' : ''}</ul>
      </div>
    </section>` : '';

  // ---- numbers ----
  const biggest = entries.reduce((b, t) => (!b || t.amount > b.amount ? t : b), null);
  const daysIn = Math.max(1, Math.round(plan.elapsed * periodDays(year, month)) || periodDays(year, month));
  const tiles = entries.length ? `
    <section class="tiles gap-lg">
      <div class="card tile"><span class="overline">Entries</span><strong class="serif tile-big">${entries.length}</strong></div>
      <div class="card tile"><span class="overline">Average entry</span><strong class="serif tile-big">${nb(spent / entries.length)}</strong></div>
      <div class="card tile"><span class="overline">Per day</span><strong class="serif tile-big">${nb(spent / daysIn)}</strong><span class="tile-sub">over ${daysIn} day${daysIn === 1 ? '' : 's'}</span></div>
      <div class="card tile"><span class="overline">Biggest</span><strong class="serif tile-big">${nb(biggest.amount)}</strong><span class="tile-sub">${esc(biggest.note || biggest.subcategory || dayLabel(biggest.when, new Date()))}</span></div>
    </section>` : '';

  return `
    ${monthNav()}
    ${summary}
    ${edit}
    ${breakdown}
    ${history}
    ${tiles}
    <section class="gap-xl">
      ${sectionTitle('Entries', `<span class="muted small">${entries.length}</span>`)}
      ${entries.length ? txListByDay(entries, { showMore: true }) : '<p class="empty">No entries in this category this month.</p>'}
    </section>`;
}

const BUDGET_SORT_KEY = 'expense-tracker.budget-sort';
state.budgetSort = storage.get(BUDGET_SORT_KEY) || 'high';
const BUDGET_SORTS = {
  high: { label: 'Highest spent', compare: (a, b) => b.spent - a.spent },
  budget: { label: 'Highest budget', compare: (a, b) => b.limit - a.limit || b.spent - a.spent },
  used: { label: 'Most used (%)', compare: (a, b) => b.fraction - a.fraction },
  name: { label: 'Name A–Z', compare: (a, b) => a.category.localeCompare(b.category) },
};

function renderBudgets() {
  const { baseTxs: txs } = computed();
  const { year, month } = state.month;
  const plan = monthPlan(state.data.budgets, inMonth(txs, year, month), year, month, new Date());
  if (!plan.budgets.length) {
    return `
      ${monthNav()}
      <section class="card empty-card">
        <p class="empty-icon">${icon('target')}</p>
        <h2>No budgets yet</h2>
        <p class="muted">Set a monthly limit for the categories you want to watch. You'll see what's left to spend, a daily allowance, and warnings at 75% and 90%.</p>
        <button class="btn-primary" data-action="edit-budgets">Set budgets</button>
      </section>`;
  }
  const order = BUDGET_SORTS[state.budgetSort] ? state.budgetSort : 'high';
  const sorted = [...plan.budgets].sort(BUDGET_SORTS[order].compare);
  const over = plan.left < 0;
  const centre = over
    ? `<span class="rc-kicker">Over by</span><strong class="rc-big neg">${nb(-plan.left)}</strong><span class="rc-sub">of ${nb(plan.total)}</span>`
    : `<span class="rc-kicker">Available</span><strong class="rc-big">${nb(plan.left)}</strong><span class="rc-sub">of ${nb(plan.total)}</span>`;
  const parts = sorted.map((b) => ({ name: b.category, value: b.spent, colour: categoryColour(b.category) }));
  if (!over) parts.push({ name: 'Available', value: plan.left, colour: 'var(--bar-bg)' });
  const perDay = !over && plan.daysLeft > 0 && plan.left > 0
    ? `≈ <strong>${nb(plan.perDay)}</strong> a day · ${plan.daysLeft} day${plan.daysLeft === 1 ? '' : 's'} left`
    : '';
  return `
    ${monthNav()}
    <section class="card budget-chart" aria-label="Budget: spent and available">
      <div class="budget-chart-head"><span class="muted small">Spent ${nb(plan.used)} of ${nb(plan.total)}</span>${perDay ? `<span class="muted small">${perDay}</span>` : ''}</div>
      ${ringChart({ parts, centre, label: 'Budget spent by category and still available', money })}
    </section>
    <section class="gap-lg">
      ${sectionTitle('By category', '<button class="link" data-action="edit-budgets">Edit</button>')}
      <div class="card bud-card">
        <div class="bud-head">
          <label class="sort-by"><span>Sorted by</span>
            <span class="sort-pick"><select data-budget-sort aria-label="Sort categories by">${Object.entries(BUDGET_SORTS).map(([key, s]) => `<option value="${key}" ${key === order ? 'selected' : ''}>${s.label}</option>`).join('')}</select>${ICONS.caret}</span>
          </label>
          <span>Spent / Budget</span>
        </div>
        <ul class="bud-list">${sorted.map((b) => budgetRow(b, plan)).join('')}</ul>
      </div>
    </section>
    <button class="btn-secondary" data-action="new-budget">+ New budget</button>
    <p class="hint small">Budgets repeat every month. The Telegram bot uses the same limits.</p>`;
}

function renderGoals() {
  const goals = goalsWithProgress();
  if (!goals.length) {
    return `
      <section class="card empty-card">
        <p class="empty-icon">${icon('flag')}</p>
        <h2>Save for what matters</h2>
        <p class="muted">Set a target, and optionally a date. Link a savings wallet and progress follows its balance, or add money by hand. You'll see how much to put aside each month.</p>
        <button class="btn-primary" data-action="add-goal">Create a goal</button>
      </section>`;
  }
  const saved = goals.reduce((sum, g) => sum + Math.min(g.current, g.target), 0);
  const target = goals.reduce((sum, g) => sum + g.target, 0);
  const wallets = new Map((state.data.wallets || []).map((w) => [w.name, w.type]));
  return `
    <section class="hero-block">
      <p class="overline">Saved towards goals</p>
      <p class="display">${bigMoney(saved)}</p>
      <p class="hero-sub">of ${nb(target)} across ${goals.length} goal${goals.length === 1 ? '' : 's'}</p>
      ${bar(target ? saved / target : 0, 'thick accent')}
    </section>
    <ul class="goal-list gap-lg">
      ${goals.map((g) => `
        <li class="card goal">
          <button class="goal-main" data-action="edit-goal" data-name="${esc(g.name)}" aria-label="Edit ${esc(g.name)}">
            ${ring(g.fraction, g.reached ? 'done' : '')}
            <span class="goal-text">
              <span class="goal-name">${esc(g.name)}</span>
              <span class="goal-amounts">${nb(g.current)} <span class="muted">of ${nb(g.target)}</span></span>
              <span class="goal-pace">${goalPace(g)}</span>
            </span>
            <span class="row-chevron">${ICONS.chevron}</span>
          </button>
          <div class="goal-foot">
            <span class="muted small">${g.wallet ? `Follows ${esc(g.wallet)}` : `${icon('pencil-simple')} Updated by you`}</span>
            ${g.wallet || g.reached ? '' : `<button class="pill-btn" data-action="add-money" data-name="${esc(g.name)}">+ Add money</button>`}
          </div>
        </li>`).join('')}
    </ul>
    <button class="btn-secondary" data-action="add-goal">+ New goal</button>
    <p class="hint small">Goals are saved in the Goals tab of your sheet. Telegram: /goals</p>`;
}

function renderReports() {
  const { baseTxs: txs } = computed();
  const { year, month } = state.month;
  const monthTxs = inMonth(txs, year, month);
  const totals = monthTotals(monthTxs);
  const insights = monthInsights(txs, year, month, new Date());
  const slots = categorySlots(Object.keys(state.data.categories?.Expense || {}));
  const parts = spendingParts(monthTxs, slots);
  const flow = cashFlow(txs, year, month, 6);

  // Ranked list: one neutral bar colour (they're all the same measure); the swatch carries identity
  const categoryList = (type) => byCategory(monthTxs, type).map((c) => {
    const open = state.expanded.has(`${type}:${c.category}`);
    const slot = type === EXPENSE ? slots.get(c.category) || 0 : null;
    return `
      <li>
        <button class="cat-row" data-action="toggle-cat" data-key="${esc(`${type}:${c.category}`)}" aria-expanded="${open}">
          <span class="cat-icon">${categoryIcon(c.category)}</span>
          <span class="cat-main">
            <span class="cat-line"><span>${slot !== null ? `<span class="swatch" data-slot="${slot}"></span>` : ''}${esc(c.category)}</span><span>${esc(money(c.total))}</span></span>
            ${bar(c.share, 'ink')}
          </span>
          <span class="cat-share">${Math.round(c.share * 100)}%</span>
        </button>
        ${open ? `<ul class="subs">${c.subs.map((s) => `<li><span>${esc(s.name)}</span><span>${esc(money(s.total))}</span></li>`).join('')}</ul>` : ''}
      </li>`;
  }).join('');

  const prevName = insights.previousMonth.toLocaleDateString('en-GB', { month: 'short' });
  const change = insights.expenseChange;
  const delta = change === null || !isFinite(change) ? '' : `
    <span class="delta ${change > 0 ? 'neg' : 'pos'}" title="${insights.comparedToDate ? `Compared with the same days of ${prevName}` : `Compared with ${prevName}`}">
      ${change > 0 ? '▲' : '▼'} ${Math.abs(Math.round(change * 100))}% vs ${insights.comparedToDate ? `same days in ${prevName}` : prevName}
    </span>`;

  const biggest = insights.biggest;
  const tiles = insights.count ? `
    <section class="tiles gap-lg">
      <div class="card tile"><span class="overline">Average per day</span><strong class="serif tile-big">${nb(insights.avgPerDay)}</strong></div>
      <div class="card tile"><span class="overline">Busiest day</span><strong class="serif tile-big">${insights.busiestDay ? esc(insights.busiestDay.name) : '—'}</strong>
        ${insights.busiestDay ? `<span class="tile-sub">${esc(money(insights.busiestDay.total))} spent</span>` : ''}</div>
      <div class="card tile"><span class="overline">Biggest expense</span><strong class="serif tile-big">${biggest ? nb(biggest.amount) : '—'}</strong>
        ${biggest ? `<span class="tile-sub">${categoryIcon(biggest.category)} ${esc(biggest.subcategory || biggest.category)}</span>` : ''}</div>
      <div class="card tile"><span class="overline">Transactions</span><strong class="serif tile-big">${insights.count}</strong>
        ${totals.income > 0 ? `<span class="tile-sub">Saved ${Math.round(Math.max(0, totals.net) / totals.income * 100)}% of income</span>` : ''}</div>
    </section>` : '';

  const incomeList = categoryList(INCOME);
  const hasFlow = flow.some((m) => m.income || m.expense);
  const due = scheduledFor(year, month);
  const pieParts = parts.map((p) => ({ name: p.name, value: p.total, slot: p.slot }));
  if (due.out > 0) pieParts.push({ name: 'Scheduled', value: due.out, slot: 'due', hatched: true });
  const pie = pieParts.length ? ringChart({
    parts: pieParts,
    centre: `<span class="rc-kicker">Spent</span><strong class="rc-big">${nb(totals.expense)}</strong>${due.out ? `<span class="rc-sub">+ ${nb(due.out)} scheduled</span>` : ''}`,
    label: 'Spending by category' + (due.out ? ', with what is still scheduled this month' : ''),
    money,
  }) : '';
  return `
    ${monthNav()}
    ${pie ? `<section class="card report-pie" aria-label="Spending by category">${pie}
      <div class="report-flow">
        <span class="pos">+${nb(totals.income)}</span><span class="neg">−${nb(totals.expense)}</span><span class="${totals.net < 0 ? 'neg' : ''}">Net ${totals.net < 0 ? '−' : ''}${nb(Math.abs(totals.net))}</span>
      </div>
      ${delta ? `<p class="report-delta">${delta}</p>` : ''}
    </section>` : ''}
    ${monthTxs.length ? '' : '<p class="empty">No transactions in this month.</p>'}
    ${parts.length ? `
      <section class="gap-lg">
        ${sectionTitle('Where it went')}
        <ul class="card list cats">${categoryList(EXPENSE)}</ul>
      </section>` : ''}
    ${tiles}
    ${hasFlow ? `
      <section class="gap-xl">
        ${sectionTitle('Cash flow', '<span class="muted small">tap a month</span>')}
        <div class="card chart-card">${cashFlowChart(flow, state.month, money)}</div>
      </section>` : ''}
    ${incomeList ? `<section class="gap-lg">${sectionTitle('Income by category')}<ul class="card list cats">${incomeList}</ul></section>` : ''}`;
}

/** Shows a month's numbers under the cash-flow chart (on hover/focus); back to the selected month after. */
function showCashFlowReadout(hit) {
  const box = app.querySelector('.cf-readout');
  if (!box) return;
  const target = hit || app.querySelector('.cf-group.selected .cf-hit');
  if (!target) return;
  const d = target.dataset;
  box.innerHTML = readout({ year: +d.year, month: +d.month, income: +d.income, expense: +d.expense, net: +d.net }, money);
}

// ---------- transactions: search + filters ----------

const filtered = (filters = state.filters) => filterTransactions(computed().txs, state.search, filters, new Date());
const isFiltering = () => state.search.trim() !== '' || state.filters.type !== 'all' || activeFilterCount(state.filters) > 0;

/** Removable pills for the filters that are on. */
function activePills() {
  const f = state.filters;
  const pills = [];
  if (f.range !== 'all' && rangeBounds(f.range, new Date(), f.from, f.to)) {
    let label = RANGES.find(([v]) => v === f.range)?.[1];
    if (f.range === 'custom') {
      const fmt = (d) => (d ? new Date(`${d}T12:00`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }) : '…');
      label = `${fmt(f.from)} – ${fmt(f.to)}`;
    }
    pills.push(['range', '', `${icon('calendar-blank')} ${esc(label)}`, label]);
  }
  f.wallets.forEach((w) => pills.push(['wallet', w, esc(w), w]));
  f.categories.forEach((c) => pills.push(['category', c, `${categoryIcon(c)} ${esc(c)}`, c]));
  if (Number(f.min) > 0 || Number(f.max) > 0) {
    const label = f.min && f.max ? `${money(f.min)} – ${money(f.max)}` : f.min ? `≥ ${money(f.min)}` : `≤ ${money(f.max)}`;
    pills.push(['amount', '', esc(label), label]);
  }
  if (!pills.length) return '';
  return `<div class="pills">${pills.map(([kind, value, html, label]) => `
    <button class="pill" data-action="remove-filter" data-kind="${kind}" data-v="${esc(value)}" aria-label="Remove filter ${esc(label)}">${html}${ICONS.close}</button>`).join('')}
    <button class="link small" data-action="clear-filters">Clear all</button></div>`;
}

function resultsHtml() {
  const txs = filtered();
  const query = state.search.trim();
  let summary = '';
  if (isFiltering()) {
    const s = summarize(txs);
    summary = `
      <div class="card result-summary">
        <div><span class="overline">${s.count === 1 ? 'Result' : 'Results'}</span><strong class="serif">${s.count}</strong></div>
        ${flowStat('−', 'Out', nb(s.out))}
        ${flowStat('+', 'In', nb(s.in))}
        <button class="icon-btn" data-action="export" aria-label="Export these transactions as CSV" ${s.count ? '' : 'disabled'}>${ICONS.share}</button>
      </div>`;
  }
  return summary + txListByDay(txs, { query });
}

function renderTransactions() {
  const f = state.filters;
  const chips = [['all', 'All'], [EXPENSE, 'Expenses'], [INCOME, 'Income'], [TRANSFER, 'Transfers']]
    .map(([value, label]) => `<button class="chip ${f.type === value ? 'active' : ''}" data-action="type" data-type="${value}" aria-pressed="${f.type === value}">${label}</button>`)
    .join('');
  const count = activeFilterCount(f);
  return `
    <div class="searchbar">
      <label class="search-field">
        ${ICONS.search}
        <input id="search" type="search" placeholder="Search notes, categories, amounts…" value="${esc(state.search)}" autocomplete="off" enterkeyhint="search">
        <button type="button" class="clear-search ${state.search ? '' : 'hidden'}" data-action="clear-search" aria-label="Clear search">${ICONS.close}</button>
      </label>
      <button class="filter-btn ${count ? 'on' : ''}" data-action="open-filters" aria-label="Filters${count ? ` (${count} on)` : ''}">${ICONS.filter}${count ? `<span class="badge">${count}</span>` : ''}</button>
    </div>
    <div class="chips">${chips}</div>
    ${activePills()}
    <div id="tx-results">${resultsHtml()}</div>
    <p class="hint small">Tap a transaction to edit it · swipe left to delete</p>`;
}

function openFilters() {
  openFilterSheet({
    filters: state.filters,
    wallets: state.data.wallets || [],
    categories: state.data.categories || {},
    count: (f) => filtered(f).length,
    onApply: (f) => {
      state.filters = f;
      state.limit = 100;
      render();
    },
  });
}

async function exportCsv() {
  const txs = filtered();
  const name = `transactions-${new Date().toISOString().slice(0, 10)}.csv`;
  const file = new File([toCsv(txs)], name, { type: 'text/csv' });
  // On iPhone the share sheet lets you save to Files, AirDrop or mail it
  if (navigator.canShare?.({ files: [file] })) {
    try {
      await navigator.share({ files: [file], title: name });
      return;
    } catch (error) {
      if (error.name === 'AbortError') return;
    }
  }
  const link = document.createElement('a');
  link.href = URL.createObjectURL(file);
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

function renderWallet(name) {
  const { txs, balances } = computed();
  const wallet = (state.data.wallets || []).find((w) => w.name === name);
  const type = wallet?.type || 'Other';
  const cur = walletCurrency(name);
  const nbw = (value) => `<span class="nowrap">${esc(formatMoney(value, { currency: cur, decimals: decimals() }))}</span>`;
  const mine = txs.filter((tx) => tx.wallet === name || tx.toWallet === name);
  const cycle = periodOf(new Date());
  const flow = walletFlow(name, inMonth(mine, cycle.year, cycle.month));
  const balance = balances.get(name) || 0;
  const style = parseCard(wallet?.card, type);
  return `
    <section class="wallet-head">
      ${cardHtml({
        title: name,
        kicker: type,
        caption: balance < 0 ? 'Owed' : 'Balance',
        amountHtml: bigMoney(balance, cur),
        footHtml: esc(style.label),
        style,
        tag: 'div',
        negative: balance < 0,
        wallet: name,
      })}
      <div class="card wallet-flow">
        ${flowStat('+', 'Income', nbw(flow.moneyIn))}
        ${flowStat('−', 'Expense', nbw(flow.moneyOut))}
      </div>
      ${wallet ? `<p class="muted small wallet-opening">Opening balance ${esc(moneyFor(name, wallet.openingBalance))}</p>` : ''}
    </section>
    <section class="gap-lg">
      ${sectionTitle('Transactions', `<span class="muted small">${mine.length}</span>`)}
      ${txListByDay(mine, { perspective: name })}
    </section>
`;
}

function settingsForm({ firstRun }) {
  return `
    <form id="settings-form" class="form" autocomplete="off">
      <label>Apps Script URL
        <input name="url" type="url" required placeholder="https://script.google.com/macros/s/…/exec" value="${esc(settings.url || '')}">
      </label>
      <label>API key
        <span class="with-button">
          <input name="key" type="password" required placeholder="64-character key from setup()" value="${esc(settings.key || '')}">
          <button type="button" class="link" data-action="toggle-key">Show</button>
        </span>
      </label>
      <div class="two-col">
        <label>Currency symbol
          <input name="currency" placeholder="e.g. Rp, $, €" maxlength="5" value="${esc(settings.currency || '')}">
        </label>
        <label>Decimals
          <select name="decimals">
            <option value="0" ${decimals() === 2 ? '' : 'selected'}>0 (25.000)</option>
            <option value="2" ${decimals() === 2 ? 'selected' : ''}>2 (25,00)</option>
          </select>
        </label>
      </div>
      <p id="form-status" class="form-status" role="status"></p>
      <button type="submit" class="btn-primary">${firstRun ? 'Connect' : 'Save & test connection'}</button>
    </form>`;
}

function appearancePicker() {
  return `
    <section>
      ${sectionTitle('Appearance')}
      <div class="segmented three" role="radiogroup" aria-label="Appearance">
        ${[['auto', 'Match iPhone'], ['light', 'Light'], ['dark', 'Dark']].map(([v, label]) => `
          <button type="button" class="seg ${appearance === v ? 'active' : ''}" data-action="appearance" data-v="${v}" role="radio" aria-checked="${appearance === v}">${label}</button>`).join('')}
      </div>
    </section>`;
}

function renderSettings() {
  return `
    ${appearancePicker()}
    <section class="gap-lg">
      ${sectionTitle('Pay cycle')}
      <ul class="card list"><li><button class="row" data-action="cycle"><span class="row-label">Month starts</span><span class="row-value">${esc(cycleSummary())}</span><span class="row-chevron">${ICONS.chevron}</span></button></li></ul>
    </section>
    <section class="gap-lg">${sectionTitle('Connection')}</section>
    ${settingsForm({ firstRun: false })}
    <section class="gap-xl">
      ${sectionTitle('About')}
      <ul class="card list padded">
        <li class="kv"><span>Spreadsheet</span><span>${esc(state.data?.sheet || '—')}</span></li>
        <li class="kv"><span>Last updated</span><span>${state.fetchedAt ? esc(new Date(state.fetchedAt).toLocaleString('en-GB')) : '—'}</span></li>
        <li class="kv"><span>Transactions</span><span>${state.data?.transactions?.length ?? '—'}</span></li>
        <li class="kv"><span>App version</span><span>${APP_VERSION}</span></li>
      </ul>
    </section>
    <button class="btn-danger" data-action="forget">Remove URL, key & saved data from this device</button>`;
}

function renderSetup() {
  return `
    <main class="setup">
      <p class="overline">Personal finance · on your Google Sheet</p>
      <h1>WhatThe<br><em>Fund</em></h1>
      <p class="muted">Connect to your Google Sheet using the Apps Script URL and API key. They're saved on this device only.</p>
      ${settingsForm({ firstRun: true })}
      <a class="btn-secondary" href="?demo">Preview with sample data</a>
    </main>`;
}

// ---------- layout ----------

const app = document.getElementById('app');

function greeting(now = new Date()) {
  const h = now.getHours();
  return h >= 5 && h < 12 ? 'Morning' : h >= 12 && h < 18 ? 'Afternoon' : 'Evening';
}

const userName = () => storage.get(KEYS.name) || 'Syu';

function editName() {
  const answer = prompt('What should the app call you?', userName());
  if (answer === null) return;
  const name = answer.replace(/\s+/g, ' ').trim().slice(0, 20);
  storage.set(KEYS.name, name || 'Syu');
  renderHeader();
}

function titleText() {
  if (typeof state.view === 'string') return VIEW_TITLES[state.view];
  if (state.view?.wallet) return state.view.wallet;
  if (state.view?.budget) return state.view.budget;
  return TAB_TITLES[state.tab];
}

/** "Night, Syu": the name is a button that lets you change it. */
function titleHtml() {
  if (state.view === null && state.tab === 'home') {
    // Two lines (small greeting over the name), so the name keeps its room next to search, the bell and ⋯
    return `<span class="hello">Good ${esc(greeting().toLowerCase())}</span><button class="name-btn" data-action="edit-name" aria-label="Your name: ${esc(userName())}. Tap to change.">${esc(userName())}</button>`;
  }
  return esc(titleText());
}

function statusText() {
  if (isDemo) return 'Sample data';
  if (outbox.pending()) return outbox.offline() ? `${outbox.pending()} change${outbox.pending() === 1 ? '' : 's'} waiting for a connection` : 'Saving…';
  if (state.loading) return 'Updating…';
  if (state.error) return 'Not updated';
  if (state.fetchedAt) return `Updated ${timeAgo(state.fetchedAt)}`;
  return 'Not updated yet';
}

/** A check mark next to the title: blue when your data is up to date, grey when it isn't (updating, offline, error). */
function syncMark() {
  const ok = isDemo || (!!state.fetchedAt && !state.error && !syncing());
  const label = statusText();
  return `<span class="sync ${ok ? 'ok' : ''} ${syncing() ? 'busy' : ''}" role="img" aria-label="${esc(label)}" title="${esc(label)}">${ICONS.check}</span>`;
}

/** What the ⋯ menu at the top right offers on the current screen (none → no button). */
function menuItems() {
  if (!state.data) return [];
  if (state.view === 'notifications') return [];
  if (state.view === 'categories') return [['new-category', '', ICONS.plus, `New ${state.catType.toLowerCase()} category`]];
  const wallet = state.view?.wallet;
  if (wallet) {
    if (!(state.data.wallets || []).some((w) => w.name === wallet)) return [];
    const attrs = `data-name="${esc(wallet)}"`;
    return [
      ['edit-wallet', attrs, icon('pencil-simple'), 'Edit wallet'],
      ['adjust-balance', attrs, ICONS.refresh, 'Adjust balance'],
      ['customize-card', attrs, ICONS.palette, 'Customize card'],
      ['remove-wallet', attrs, ICONS.trash, 'Remove wallet', true],
    ];
  }
  if (state.view === 'transactions') return [['open-filters', '', ICONS.filter, 'Filters'], ['export', '', ICONS.share, 'Export as CSV']];
  if (state.view === 'recurring') return [['new-recurring', '', ICONS.plus, 'New recurring item']];
  if (state.view !== null) return [];
  if (state.tab === 'wallets') return [['add-wallet', '', ICONS.plus, 'New wallet'], ['reorder-wallets', '', icon('arrows-down-up'), state.reorder ? 'Done reordering' : 'Reorder wallets']];
  if (state.tab === 'budgets') return [['new-budget', '', ICONS.plus, 'New budget'], ['edit-budgets', '', ICONS.budgets, 'Edit budgets'], ['add-goal', '', ICONS.goal, 'New goal']];
  if (state.tab === 'home') return [['new-budget', '', ICONS.plus, 'New budget'], ['edit-budgets', '', ICONS.budgets, 'Edit budgets'], ['add-goal', '', ICONS.goal, 'New goal'], ['cycle', '', ICONS.calendar, 'Pay cycle']];
  return [];
}

function bellHtml() {
  const n = state.data ? unreadCount(notifyStore) : 0;
  return `<button class="icon-btn bell-btn ${state.view === 'notifications' ? 'open' : ''}" data-action="open-notifications" aria-label="Notifications${n ? `, ${n} unread` : ''}">${icon('bell')}${n ? `<span class="bell-badge" aria-hidden="true">${n > 9 ? '9+' : n}</span>` : ''}</button>`;
}

function headerHtml() {
  const inner = state.view !== null;
  const items = menuItems();
  if (!items.length) state.menu = false;
  return `
    <div class="topbar-row">
      ${inner ? `<button class="icon-btn back" data-action="back" aria-label="Back">${ICONS.back}</button>` : ''}
      <div class="titles">
        <h1 class="${!inner && state.tab === 'home' ? 'hello-title' : ''}">${titleHtml()}${syncMark()}</h1>
      </div>
      <span class="hdr-loader ${syncing() ? 'on' : ''}" aria-hidden="true">${ICONS.refresh}</span>
      ${state.view === null && state.tab === 'home' ? `<button class="icon-btn" data-action="open-search" aria-label="Search transactions">${ICONS.search}</button>` : ''}
      ${bellHtml()}
      ${items.length ? `<button class="icon-btn menu-btn ${state.menu ? 'open' : ''}" data-action="toggle-menu" aria-label="More options" aria-expanded="${state.menu}">${ICONS.more}</button>` : ''}
    </div>
    ${state.menu && items.length ? `
    <div class="menu-pop" role="menu">
      ${items.map(([action, attrs, icon, label, danger]) => `<button role="menuitem" class="menu-item ${danger ? 'danger' : ''}" data-action="${action}" ${attrs}>${icon}<span>${label}</span></button>`).join('')}
    </div>` : ''}
    ${isDemo ? '<p class="banner">Sample data — changes aren\'t saved. <a href="./">Exit preview</a></p>' : ''}
    ${state.data?.partial ? '<p class="banner subtle" aria-live="polite">Loading older entries…</p>' : ''}
    ${state.error ? `<p class="banner error">Couldn't update: ${esc(state.error)}${state.data ? ' Showing saved data.' : ''}</p>` : ''}`;
}

function renderHeader() {
  const header = document.querySelector('.topbar');
  if (header) header.innerHTML = headerHtml();
}

function mainHtml() {
  if (state.view === 'settings') return renderSettings();
  if (state.view === 'notifications') return renderNotifications();
  if (state.view === 'categories') return renderCategories();
  if (!state.data) {
    return state.loading || !state.error
      ? '<p class="empty">Loading your data…</p>'
      : '<p class="empty">Couldn\'t load your data yet. Check Settings, then tap refresh.</p>';
  }
  if (state.view?.wallet) return renderWallet(state.view.wallet);
  if (state.view?.budget) return renderBudget(state.view.budget);
  if (state.view === 'transactions') return renderTransactions();
  if (state.view === 'recurring') return renderRecurring();
  if (state.tab === 'wallets') return renderWallets();
  if (state.tab === 'budgets') return renderPlan();
  if (state.tab === 'reports') return renderReports();
  if (state.tab === 'more') return renderMore();
  return renderHome();
}

function tabButton(tab) {
  const active = state.tab === tab; // the tab you came from stays lit while you look at a wallet, search or settings
  return `<button class="tab ${active ? 'active' : ''}" data-action="tab" data-tab="${tab}" ${active && state.view === null ? 'aria-current="page"' : ''}>${ICONS[tab]}<span>${TAB_TITLES[tab]}</span></button>`;
}

/** Big numbers count up from zero when a screen opens (skipped with Reduce Motion). */
function countUp(root) {
  if (reducedMotion()) return;
  root.querySelectorAll('[data-count]').forEach((el) => {
    const target = Number(el.dataset.count);
    if (!(target > 0)) return;
    const start = performance.now();
    const duration = 900;
    const step = (now) => {
      // The first frame's timestamp can be slightly earlier than `start`; never let progress go below 0
      const t = Math.min(1, Math.max(0, (now - start) / duration));
      const eased = 1 - (1 - t) ** 4; // ease-out quart: fast start, gentle landing
      el.textContent = formatMoney(Math.floor(target * eased));
      if (t < 1 && el.isConnected) requestAnimationFrame(step);
    };
    el.textContent = formatMoney(0);
    requestAnimationFrame(step);
  });
}

function render() {
  if (!isDemo && !(settings.url && settings.key)) {
    app.innerHTML = renderSetup();
    return;
  }
  setCategoryStyles(state.data?.categoryStyles);
  checkNotifications();
  const animate = state.animate && !reducedMotion();
  state.animate = false;
  app.innerHTML = `
    <header class="topbar">${headerHtml()}</header>
    <main class="content ${animate ? 'enter' : ''}">${mainHtml()}</main>
    <div class="bottom-block" aria-hidden="true"></div>
    <button class="fab" data-action="add" aria-label="Add transaction" ${state.data ? '' : 'disabled'}>${ICONS.plus}</button>
    <nav class="tabbar" aria-label="Main">${TABS.map(tabButton).join('')}</nav>`;
  // Numbers count up the first time each screen opens after launching the app; after that they just appear
  const screen = JSON.stringify([state.tab, state.plan, state.view]);
  if (animate && !countedScreens.has(screen)) {
    countedScreens.add(screen);
    countUp(app.querySelector('.content'));
  }
}
const countedScreens = new Set();

// ---------- navigation (uses browser history so the back gesture works) ----------

function openView(view) {
  state.view = view;
  state.animate = true;
  history.pushState({ view }, '');
  render();
  window.scrollTo(0, 0);
}

window.addEventListener('popstate', (event) => {
  state.view = event.state?.view ?? null;
  state.animate = true;
  render();
});

function goTab(tab) {
  if (state.view !== null) history.back();
  state.view = null;
  state.reorder = false;
  state.tab = tab;
  state.limit = 100;
  state.animate = true;
  render();
  window.scrollTo(0, 0);
}

// ---------- swipe left on a transaction to reveal Delete ----------

const SWIPE_OPEN = -92;
let swipe = null;      // the row being dragged
let suppressClick = false;

function closeSwipes(except = null) {
  app.querySelectorAll('.swipe.open').forEach((row) => {
    if (row === except) return;
    row.classList.remove('open');
    row.querySelector('.tx').style.transform = '';
    setTimeout(() => row.classList.remove('swiping'), 200);
  });
}

app.addEventListener('pointerdown', (event) => {
  const tx = event.target.closest('.swipe .tx');
  if (!tx || event.pointerType === 'mouse' && event.button !== 0) return;
  const row = tx.parentElement;
  closeSwipes(row);
  swipe = { row, tx, startX: event.clientX, startY: event.clientY, base: row.classList.contains('open') ? SWIPE_OPEN : 0, dx: 0, active: false };
});

app.addEventListener('pointermove', (event) => {
  if (!swipe) return;
  const dx = event.clientX - swipe.startX;
  const dy = event.clientY - swipe.startY;
  if (!swipe.active) {
    if (Math.abs(dy) > 10 && Math.abs(dy) > Math.abs(dx)) { swipe = null; return; } // vertical scroll
    if (Math.abs(dx) < 10) return;
    swipe.active = true;
    swipe.tx.classList.add('dragging');
    swipe.row.classList.add('swiping');
  }
  swipe.dx = dx;
  const offset = Math.max(SWIPE_OPEN - 20, Math.min(0, swipe.base + dx));
  swipe.tx.style.transform = `translateX(${offset}px)`;
});

function endSwipe() {
  if (!swipe) return;
  const { row, tx, base, dx, active } = swipe;
  swipe = null;
  if (!active) return;
  tx.classList.remove('dragging');
  suppressClick = true;
  setTimeout(() => { suppressClick = false; }, 50);
  const open = base + dx < SWIPE_OPEN / 2;
  row.classList.toggle('open', open);
  tx.style.transform = open ? `translateX(${SWIPE_OPEN}px)` : '';
  if (!open) setTimeout(() => row.classList.remove('swiping'), 200); // after the slide-back animation
}
app.addEventListener('pointerup', endSwipe);
app.addEventListener('pointercancel', endSwipe);

// ---------- events ----------

/** Redraws only the results (not the search box), so the keyboard stays open while typing. */
function refreshResults() {
  const box = document.getElementById('tx-results');
  if (box) box.innerHTML = resultsHtml();
  app.querySelector('.clear-search')?.classList.toggle('hidden', !state.search);
}

app.addEventListener('click', async (event) => {
  if (suppressClick) { event.preventDefault(); return; }
  if (state.menu && !event.target.closest('.menu-pop, [data-action="toggle-menu"]')) { state.menu = false; renderHeader(); return; } // tap outside closes the menu
  const target = event.target.closest('[data-action]');
  if (!target) { closeSwipes(); return; }
  const action = target.dataset.action;
  if (state.menu && action !== 'toggle-menu') { state.menu = false; renderHeader(); } // choosing an item closes it

  if (action === 'edit-tx') {
    const row = target.parentElement;
    if (row.classList.contains('open')) { closeSwipes(); return; } // first tap just closes the swipe
    openEntry(Number(target.dataset.id));
  } else if (action === 'delete-tx') {
    const id = Number(target.dataset.id);
    if (id < 0) { toast('Still saving, one moment…'); closeSwipes(); return; }
    if (!confirm(`Delete transaction #${id}? This removes it from your sheet.`)) { closeSwipes(); return; }
    target.disabled = true;
    try {
      await deleteTransaction(id);
    } catch (error) {
      toast(`Couldn't delete: ${error.message}`);
      closeSwipes();
      target.disabled = false;
    }
  } else if (action === 'cat-type') {
    state.catType = target.dataset.type;
    render();
  } else if (action === 'new-category' || action === 'edit-category' || action === 'new-sub' || action === 'edit-sub') {
    openCategorySheet(action, target.dataset.name, target.dataset.sub);
  } else if (action === 'notifications') {
    openNotifications();
  } else if (action === 'open-notifications') {
    openNotifications();
  } else if (action === 'clear-notifications') {
    notifyStore = { ...notifyStore, items: [] };
    saveNotify();
    state.fresh = new Set();
    render();
  } else if (action === 'open-entry') {
    openEntry(Number(target.dataset.id));
  } else if (action === 'add') {
    openEntry();
  } else if (action === 'open-budget') {
    if (state.view === null && state.tab === 'home') state.month = periodOf(new Date()); // Home shows this month
    openView({ budget: target.dataset.name });
  } else if (action === 'budget-save') {
    const name = state.view?.budget;
    const limit = digitsOf($input('[data-budget-limit]')?.value);
    if (!name) return;
    if (!(limit > 0)) { toast('Enter the monthly limit'); return; }
    saveBudgets({ ...(state.data.budgets || {}), [name]: limit });
  } else if (action === 'budget-remove') {
    const name = state.view?.budget;
    if (!name || !confirm(`Remove the budget for ${name}? Its entries stay.`)) return;
    const next = { ...(state.data.budgets || {}) };
    delete next[name];
    saveBudgets(next);
  } else if (action === 'edit-budgets') {
    openBudgets();
  } else if (action === 'toggle-theme') {
    setAppearance(isDark() ? 'light' : 'dark');
  } else if (action === 'appearance') {
    setAppearance(target.dataset.v);
  } else if (action === 'customize-card') {
    openCard(target.dataset.name);
  } else if (action === 'adjust-balance') {
    openBalance(target.dataset.name);
  } else if (action === 'add-goal') {
    openGoal();
  } else if (action === 'edit-goal') {
    openGoal(target.dataset.name);
  } else if (action === 'add-money') {
    const goal = findGoal(target.dataset.name);
    if (goal) openAddMoneySheet({ goal, money, onSave: saveGoal });
  } else if (action === 'toggle-menu') {
    state.menu = !state.menu;
    renderHeader();
  } else if (action === 'edit-name') {
    editName();
  } else if (action === 'open-view') {
    openView(target.dataset.view);
  } else if (action === 'open-search') {
    openView('transactions');
    document.getElementById('search')?.focus();
  } else if (action === 'open-filters-home') {
    openView('transactions');
    openFilters();
  } else if (action === 'nw-range') {
    state.nwRange = target.dataset.range;
    render();
  } else if (action === 'lc-point') {
    const chart = target.closest('.nw-chart');
    chart.querySelectorAll('.lc-dot').forEach((dot) => dot.classList.toggle('on', dot.dataset.i === target.dataset.i));
    chart.querySelector('.lc-readout').textContent = target.dataset.text;
  } else if (action === 'stack-card') {
    pickStackCard(target);
  } else if (action === 'toggle-amounts') {
    state.hideAmounts = !state.hideAmounts;
    storage.set(HIDE_KEY, state.hideAmounts);
    render();
  } else if (action === 'reorder-wallets') {
    state.reorder = !state.reorder;
    render();
  } else if (action === 'done-reorder') {
    state.reorder = false;
    render();
  } else if (action === 'move-wallet') {
    moveWallet(target.dataset.name, Number(target.dataset.dir));
  } else if (action === 'new-budget') {
    openNewBudget();
  } else if (action === 'edit-wallet') {
    openEditWallet(target.dataset.name);
  } else if (action === 'add-wallet') {
    openNewWallet();
  } else if (action === 'remove-wallet') {
    removeWallet(target.dataset.name);
  } else if (action === 'new-recurring') {
    openRecurring();
  } else if (action === 'edit-recurring') {
    openRecurring(Number(target.dataset.id));
  } else if (action === 'toggle-recurring') {
    toggleRecurring(Number(target.dataset.id)).catch((error) => toast(`Couldn't save: ${error.message}`));
  } else if (action === 'cycle') {
    openCycle();
  } else if (action === 'plan') {
    state.plan = target.dataset.plan;
    if (state.tab !== 'budgets' || state.view !== null) goTab('budgets');
    else { state.animate = true; render(); }
  } else if (action === 'cf-month') {
    state.month = { year: Number(target.dataset.year), month: Number(target.dataset.month) };
    render();
  } else if (action === 'tab') {
    goTab(target.dataset.tab);
  } else if (action === 'wallet') {
    openView({ wallet: target.dataset.name });
  } else if (action === 'settings') {
    openView('settings');
  } else if (action === 'back') {
    history.back();
  } else if (action === 'refresh') {
    refresh();
  } else if (action === 'month') {
    const date = new Date(state.month.year, state.month.month + Number(target.dataset.delta), 1);
    state.month = { year: date.getFullYear(), month: date.getMonth() };
    render();
  } else if (action === 'toggle-cat') {
    const key = target.dataset.key;
    state.expanded.has(key) ? state.expanded.delete(key) : state.expanded.add(key);
    render();
  } else if (action === 'type') {
    state.filters = { ...state.filters, type: target.dataset.type };
    state.limit = 100;
    render();
  } else if (action === 'open-filters') {
    openFilters();
  } else if (action === 'remove-filter') {
    const f = { ...state.filters, wallets: [...state.filters.wallets], categories: [...state.filters.categories] };
    const { kind, v } = target.dataset;
    if (kind === 'range') Object.assign(f, { range: 'all', from: '', to: '' });
    if (kind === 'wallet') f.wallets = f.wallets.filter((w) => w !== v);
    if (kind === 'category') f.categories = f.categories.filter((c) => c !== v);
    if (kind === 'amount') Object.assign(f, { min: '', max: '' });
    state.filters = f;
    render();
  } else if (action === 'clear-filters') {
    state.filters = { ...freshFilters(), type: state.filters.type };
    render();
  } else if (action === 'clear-search') {
    state.search = '';
    const input = document.getElementById('search');
    if (input) { input.value = ''; input.focus(); }
    refreshResults();
  } else if (action === 'export') {
    exportCsv().catch((error) => toast(`Couldn't export: ${error.message}`));
  } else if (action === 'more') {
    state.limit += 100;
    render();
  } else if (action === 'toggle-key') {
    const input = app.querySelector('input[name="key"]');
    input.type = input.type === 'password' ? 'text' : 'password';
    target.textContent = input.type === 'password' ? 'Show' : 'Hide';
  } else if (action === 'forget') {
    if (confirm('Remove the API URL, key and saved data from this device? Your Google Sheet is not affected.')) {
      storage.remove(KEYS.settings);
      storage.remove(KEYS.cache);
      settings = {};
      Object.assign(state, { data: null, fetchedAt: null, error: null, view: null, tab: 'home' });
      history.replaceState(null, '');
      render();
    }
  }
});

// Enter / Space on a focused transaction or chart month activates it (keyboard access)
app.addEventListener('keydown', (event) => {
  if (event.key !== 'Enter' && event.key !== ' ') return;
  const target = event.target.closest?.('.tx[data-action="edit-tx"], .cf-hit');
  if (!target) return;
  event.preventDefault();
  target.dispatchEvent(new MouseEvent('click', { bubbles: true }));
});

// Cash-flow chart: hovering or focusing a month shows its numbers under the chart
app.addEventListener('pointerover', (event) => {
  const hit = event.target.closest?.('.cf-hit');
  if (hit) showCashFlowReadout(hit);
});
app.addEventListener('focusin', (event) => {
  const hit = event.target.closest?.('.cf-hit');
  if (hit) showCashFlowReadout(hit);
});
app.addEventListener('pointerout', (event) => {
  if (event.target.closest?.('.cf-hit') && !event.relatedTarget?.closest?.('.cf-hit')) showCashFlowReadout(null);
});

app.addEventListener('change', (event) => {
  const el = event.target;
  if (el.dataset && 'overviewPeriod' in el.dataset) { state.overviewPeriod = el.value; render(); return; }
  if (el.dataset && 'budgetSort' in el.dataset) { state.budgetSort = el.value; storage.set(BUDGET_SORT_KEY, el.value); render(); return; }
  if (el.dataset?.nwDate && el.value) { state[el.dataset.nwDate === 'from' ? 'nwFrom' : 'nwTo'] = el.value; render(); return; }
  if (el.dataset?.notify) setNotifyPref(el.dataset.notify, el.checked);
  else if (el.dataset?.notifyTime) setNotifyPref(el.dataset.notifyTime, el.value || DEFAULT_PREFS[el.dataset.notifyTime]);
});

app.addEventListener('input', (event) => {
  if (event.target.dataset?.budgetLimit !== undefined) { // keep the budget field grouped with dots as you type
    const n = digitsOf(event.target.value);
    event.target.value = n ? formatNumber(n) : '';
    return;
  }
  if (event.target.id !== 'search') return;
  state.search = event.target.value;
  state.limit = 100;
  refreshResults();
});

app.addEventListener('submit', async (event) => {
  if (event.target.id !== 'settings-form') return;
  event.preventDefault();
  const form = event.target;
  const status = form.querySelector('#form-status');
  const button = form.querySelector('button[type="submit"]');
  const values = {
    url: form.url.value.trim(),
    key: form.key.value.trim(),
    currency: form.currency.value.trim(),
    decimals: Number(form.decimals.value),
  };
  if (!/^https:\/\/script\.google\.com\/.+\/exec$/.test(values.url)) {
    status.className = 'form-status error';
    status.textContent = 'The URL should start with https://script.google.com/ and end with /exec.';
    return;
  }
  button.disabled = true;
  status.className = 'form-status';
  status.textContent = 'Testing connection…';
  try {
    const result = await apiGet('ping', values.url, values.key);
    const sourceChanged = values.url !== settings.url || values.key !== settings.key;
    settings = values;
    storage.set(KEYS.settings, settings);
    if (sourceChanged) {
      storage.remove(KEYS.cache);
      state.data = null;
      state.fetchedAt = null;
    }
    status.textContent = `Connected to “${result.sheet}”.`;
    if (state.view === 'settings') history.back();
    state.view = null;
    state.animate = true;
    render();
    refresh();
  } catch (error) {
    status.className = 'form-status error';
    status.textContent = error.message;
  } finally {
    button.disabled = false;
  }
});

// ---------- pull down to refresh, and swipe in from a screen edge for back / forward ----------

const PULL_AT = 56;
let pull = null;
let edge = null;
const noGesture = () => document.body.classList.contains('sheet-open');

const loaderEl = () => document.querySelector('.hdr-loader');

/** While you pull, the loader at the top right turns with your finger; it spins once you let go (see syncMark / headerHtml). */
function showPull(distance) {
  const el = loaderEl();
  if (!el) return;
  el.style.transition = 'none';
  el.style.opacity = distance > 4 ? String(Math.min(1, distance / PULL_AT)) : '0';
  el.style.transform = `rotate(${distance * 5}deg)`;
  el.classList.toggle('ready', distance >= PULL_AT);
}
function endPull() {
  const el = loaderEl();
  if (el) { el.style.transition = ''; el.style.opacity = ''; el.style.transform = ''; el.classList.remove('ready'); }
  pull = null;
}

window.addEventListener('touchstart', (event) => {
  const t = event.touches[0];
  pull = event.touches.length === 1 && window.scrollY <= 0 && !noGesture() && state.data ? { x: t.clientX, y: t.clientY, d: 0 } : null;
  const fromEdge = event.touches.length === 1 && !noGesture() && (t.clientX <= 22 || t.clientX >= window.innerWidth - 22);
  edge = fromEdge ? { x: t.clientX, y: t.clientY, left: t.clientX <= 22 } : null;
  if (edge) pull = null;
}, { passive: true });

window.addEventListener('touchmove', (event) => {
  if (!pull) return;
  const t = event.touches[0];
  const dx = t.clientX - pull.x;
  const dy = t.clientY - pull.y;
  if (window.scrollY > 0 || dy <= 0 || Math.abs(dx) > dy) { if (pull.d) endPull(); else pull = null; return; }
  pull.d = Math.min(96, dy * 0.5);
  showPull(pull.d);
}, { passive: true });

window.addEventListener('touchend', (event) => {
  if (pull) {
    const go = pull.d >= PULL_AT;
    endPull();
    if (go) { if (isDemo) toast('Sample data is always up to date'); else refresh(); }
  }
  if (edge) {
    const t = event.changedTouches[0];
    const dx = t.clientX - edge.x;
    const dy = t.clientY - edge.y;
    if (Math.abs(dx) > 70 && Math.abs(dx) > 2 * Math.abs(dy)) {
      if (edge.left && dx > 0 && state.view !== null) history.back();     // from the left edge: back
      else if (!edge.left && dx < 0) history.forward();                    // from the right edge: forward (if there is one)
    }
    edge = null;
  }
}, { passive: true });
window.addEventListener('touchcancel', () => { endPull(); edge = null; }, { passive: true });

// Refresh when coming back to the app after a while
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  if (outbox.pending()) outbox.run(); // changes still waiting from before
  else if (!state.fetchedAt || Date.now() - state.fetchedAt > REFRESH_AFTER_MS) refresh();
});
// Back online: send whatever was saved on the phone meanwhile
window.addEventListener('online', () => outbox.run());

// Keep "Updated x min ago" current
setInterval(() => { if (!state.loading) renderHeader(); }, 30000);

// ---------- decimals as small raised numbers ----------
// Every amount in the app (lists, cards, budgets, reports…) shows its cents like a superscript. The amounts are plain
// text ("Rp 12.345,50"), so after each change to the screen this finds "digit,two digits" and raises the two digits.
// (Sheets and text fields are left as they are.)

const CENTS = /(\d),(\d{2})(?!\d)/;
function raiseDecimals(root) {
  if (decimals() !== 2) return;
  const found = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (CENTS.test(node.nodeValue) && !node.parentElement?.closest('.dec, .tx-note, input, textarea, script, style')) found.push(node);
  }
  for (const node of found) {
    const parts = document.createDocumentFragment();
    let rest = node.nodeValue;
    for (let m = CENTS.exec(rest); m; m = CENTS.exec(rest)) {
      parts.append(rest.slice(0, m.index + 1));
      const sup = document.createElement('sup');
      sup.className = 'dec';
      sup.textContent = m[2];
      parts.append(sup);
      rest = rest.slice(m.index + m[0].length);
    }
    parts.append(rest);
    node.replaceWith(parts);
  }
}
// Runs right after each change (before the screen is painted, so ",00" is never seen); its own edits find nothing more to do
new MutationObserver((records) => {
  if (records.every((r) => r.target.closest?.('.num'))) return; // the count-up animation only touches whole numbers
  raiseDecimals(app);
}).observe(app, { childList: true, subtree: true });

// ---------- no zooming ----------
// The viewport tag forbids it, but iOS ignores that for pinching, so the gesture itself is cancelled too.
for (const type of ['gesturestart', 'gesturechange', 'gestureend']) document.addEventListener(type, (event) => event.preventDefault());
document.addEventListener('touchmove', (event) => { if (event.touches.length > 1) event.preventDefault(); }, { passive: false });

// ---------- start ----------

// Optional starting point from the address, e.g. …/#reports, …/#goals or …/#add
const startHash = location.hash.slice(1);
const legacyTabs = { overview: 'home', summary: 'reports', goals: 'budgets', plan: 'budgets' };
const startTab = legacyTabs[startHash] || startHash;
if (TABS.includes(startTab)) state.tab = startTab;
if (startTab === 'transactions' || startTab === 'recurring' || startTab === 'notifications' || startTab === 'categories') state.view = startTab;
if (startHash === 'goals') state.plan = 'goals';

// A link straight to a screen (#transactions) still gets a Home entry behind it, so Back and the tabs work
history.replaceState({ view: null }, '');
if (state.view) history.pushState({ view: state.view }, '');
render();
refresh();
if (startHash === 'add') openEntry();

if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  // When a new version has finished downloading and takes over, reload once so you see it right away
  const hadController = !!navigator.serviceWorker.controller;
  let reloaded = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController || reloaded || document.body.classList.contains('sheet-open')) return;
    reloaded = true;
    location.reload();
  });
  navigator.serviceWorker.register('./sw.js').catch(() => { /* offline support is optional */ });
}
