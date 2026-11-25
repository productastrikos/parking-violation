/**
 * Arabic (right-to-left) for the device app and the dashboard.
 *
 * How: the screens are written in English. With Arabic on, this module flips
 * the page to right-to-left and replaces each piece of English on screen with
 * its Arabic (src/lib/i18n-ar.ts) as React draws it — text, placeholders,
 * tooltips and screen-reader labels. Plates, reference numbers, names and
 * anything marked translate="no" stay as they are. Switching back to English
 * restores the original text.
 *
 * Printed notices are bilingual on their own (notice.ts) and do not depend on
 * this setting.
 */
import { useSyncExternalStore } from 'react';
import { AR, AR_PATTERNS } from './i18n-ar';

export type Lang = 'en' | 'ar';
const KEY = 'pp.lang';
let lang: Lang = (() => {
  try {
    return localStorage.getItem(KEY) === 'ar' ? 'ar' : 'en';
  } catch {
    return 'en';
  }
})();
const listeners = new Set<() => void>();
export const getLang = () => lang;
export const useLang = () =>
  useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => lang,
  );

/** Translate one piece of English (whitespace around it is kept). Null when there is no Arabic for it. */
export function tr(s: string): string | null {
  const t = s.trim();
  if (!t || !/[A-Za-z]/.test(t)) return null;
  let hit = AR[t];
  if (hit === undefined) {
    for (const [re, fn] of AR_PATTERNS) {
      const m = re.exec(t);
      if (!m) continue;
      const r = typeof fn === 'string' ? t.replace(re, fn) : fn(m);
      if (r == null) continue; // the pattern fits but a part has no Arabic
      hit = r;
      break;
    }
  }
  if (hit === undefined) {
    missing.add(t);
    return null;
  }
  return s.replace(t, hit);
}
/** For code that builds text itself (toasts, canvas labels): Arabic when Arabic is on. */
export const t = (s: string) => (lang === 'ar' ? tr(s) ?? s : s);

/** English that had no Arabic (for completing the dictionary): window.__i18nMissing */
const missing = new Set<string>();
(globalThis as { __i18nMissing?: Set<string> }).__i18nMissing = missing;

/* ── the live page ───────────────────────────────────────────────────────── */
const ATTRS = ['placeholder', 'title', 'aria-label'] as const;
const orig = new WeakMap<Node, string>(); // English text of a node
const shown = new WeakMap<Node, string>(); // what we last put there
const SKIP = 'script,style,textarea,code,pre,.mono,[translate="no"],[data-no-i18n],svg,canvas';

const SKIP_ATTR = '.mono,[translate="no"],[data-no-i18n]';
function skipped(el: Element | null) {
  return !el || Boolean(el.closest(SKIP));
}
/** Dictionary check while the page stays English (scripts/guide-shots-dock.mjs, I18N_COLLECT=1). */
const collecting = () => Boolean((globalThis as { __i18nCollect?: boolean }).__i18nCollect);
function doText(n: Text) {
  const cur = n.nodeValue ?? '';
  if (shown.get(n) === cur) return; // our own change
  orig.set(n, cur);
  if (lang !== 'ar' && collecting() && !skipped(n.parentElement)) tr(cur);
  if (lang !== 'ar' || skipped(n.parentElement)) {
    shown.set(n, cur);
    return;
  }
  const ar = tr(cur);
  const next = ar ?? cur;
  shown.set(n, next);
  if (next !== cur) n.nodeValue = next;
}
function doAttrs(el: Element) {
  if (el.closest(SKIP_ATTR)) return; // a text box's placeholder is translated, its text is not
  for (const a of ATTRS) {
    const v = el.getAttribute(a);
    if (v == null) continue;
    if (lang !== 'ar' && collecting()) tr(v);
    const mark = `data-en-${a}`;
    const was = el.getAttribute(mark);
    // React set a new English value (differs from what we wrote): remember it.
    const english = was !== null && el.getAttribute(`data-ar-${a}`) === v ? was : v;
    if (lang === 'ar') {
      const ar = tr(english);
      el.setAttribute(mark, english);
      if (ar && ar !== v) {
        el.setAttribute(`data-ar-${a}`, ar);
        el.setAttribute(a, ar);
      }
    } else if (was !== null) {
      if (el.getAttribute(`data-ar-${a}`) === v) el.setAttribute(a, was);
      el.removeAttribute(mark);
      el.removeAttribute(`data-ar-${a}`);
    }
  }
}
function walk(root: Node) {
  if (root.nodeType === Node.TEXT_NODE) return doText(root as Text);
  if (root.nodeType !== Node.ELEMENT_NODE && root.nodeType !== Node.DOCUMENT_NODE) return;
  if (root.nodeType === Node.ELEMENT_NODE) doAttrs(root as Element);
  const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
  for (let n = w.nextNode(); n; n = w.nextNode()) {
    if (n.nodeType === Node.TEXT_NODE) doText(n as Text);
    else doAttrs(n as Element);
  }
}
function restoreAll() {
  const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
  for (let n = w.nextNode(); n; n = w.nextNode()) {
    if (n.nodeType === Node.TEXT_NODE) {
      const en = orig.get(n);
      if (en !== undefined && n.nodeValue !== en) {
        shown.set(n, en);
        n.nodeValue = en;
      }
    } else doAttrs(n as Element);
  }
}

let observer: MutationObserver | null = null;
function applyDir() {
  const html = document.documentElement;
  html.lang = lang;
  html.dir = lang === 'ar' ? 'rtl' : 'ltr';
}
/** Start translating the page (call once at start-up). */
export function startI18n() {
  applyDir();
  if (observer || typeof MutationObserver === 'undefined') return;
  observer = new MutationObserver((list) => {
    for (const m of list) {
      if (m.type === 'characterData') doText(m.target as Text);
      else if (m.type === 'attributes') doAttrs(m.target as Element);
      else m.addedNodes.forEach(walk);
    }
  });
  observer.observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: [...ATTRS] });
  if (lang === 'ar' || collecting()) walk(document.body);
}
export function setLang(l: Lang) {
  if (l === lang) return;
  lang = l;
  try {
    localStorage.setItem(KEY, l);
  } catch {
    /* private mode */
  }
  applyDir();
  if (l === 'ar') walk(document.body);
  else restoreAll();
  listeners.forEach((x) => x());
}
