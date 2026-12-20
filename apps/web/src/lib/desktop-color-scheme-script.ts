// System means the desktop's dark or light. On Linux the window's own `prefers-color-scheme` does
// not know what the desktop chose (Omarchy's theme, the GNOME colour-scheme key), but the shell
// reports it (system-theme.ts), so the window's colour-scheme query answers with that report. The
// appearance then stays System on every desktop, and the theme provider and the pre-paint script,
// which both resolve System through `matchMedia('(prefers-color-scheme: dark)')`, follow the
// desktop without a stored light or dark mode.
//
// The head script below wraps `matchMedia` before either reads it: a colour-scheme query answers
// with the last report (kept in `localStorage`, so the first paint after a restart is already
// right), and with the window's own answer while there is none, which is always the case on the
// web, macOS and Windows. Every other query goes to the window untouched. One answer is kept per
// query text, so reading the query on every render does not add a listener each time.

// Only the root route imports this module: the head script is rendered there, and the setter in
// desktop-color-scheme.ts imports nothing, so the boot chunk never imports the entry back.

export const DESKTOP_COLOR_SCHEME_STORAGE_KEY = 'adea.appearance.desktop-scheme.v1'

/**
 * Installs the colour-scheme answer on the window. Plain ES5 with no outside names: it is rendered
 * into the document head as is, ahead of the theme script. Its key is DESKTOP_COLOR_SCHEME_STORAGE_KEY.
 */
export const desktopColorSchemeScript = `(function(){try{var w=window;if(w.adeaDesktopColorScheme||typeof w.matchMedia!=='function')return;var real=w.matchMedia.bind(w);var KEY='adea.appearance.desktop-scheme.v1';var Q=/^\\s*\\(\\s*prefers-color-scheme\\s*:\\s*(dark|light)\\s*\\)\\s*$/i;var s=null;try{var v=w.localStorage.getItem(KEY);if(v==='dark'||v==='light')s=v}catch(e){}var lists=[];var made={};function make(media,want){if(made[media])return made[media];var r=real(media);var ls=[];var m={media:r.media,onchange:null,addEventListener:function(t,f){if(t==='change'&&f&&ls.indexOf(f)<0)ls.push(f)},removeEventListener:function(t,f){var i=ls.indexOf(f);if(t==='change'&&i>=0)ls.splice(i,1)},addListener:function(f){m.addEventListener('change',f)},removeListener:function(f){m.removeEventListener('change',f)},dispatchEvent:function(){return true}};Object.defineProperty(m,'matches',{get:function(){return s?s===want:r.matches}});function fire(){var e={matches:m.matches,media:m.media};if(typeof m.onchange==='function')m.onchange(e);ls.slice().forEach(function(f){if(typeof f==='function')f(e);else if(f&&typeof f.handleEvent==='function')f.handleEvent(e)})}var own=function(){if(!s)fire()};if(typeof r.addEventListener==='function')r.addEventListener('change',own);else if(typeof r.addListener==='function')r.addListener(own);lists.push({m:m,fire:fire});made[media]=m;return m}w.matchMedia=function(q){var x=Q.exec(String(q));return x?make(String(q),x[1].toLowerCase()):real(q)};w.adeaDesktopColorScheme=function(next){var n=next==='dark'||next==='light'?next:null;try{if(n)w.localStorage.setItem(KEY,n);else w.localStorage.removeItem(KEY)}catch(e){}if(n===s)return;var before=lists.map(function(l){return l.m.matches});s=n;lists.forEach(function(l,i){if(l.m.matches!==before[i])l.fire()})}}catch(e){}})();`
