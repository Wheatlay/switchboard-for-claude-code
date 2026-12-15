// Runs in the browser. A small stand-in for claude.ai's design-page runtime: it renders the page's
// <x-dc> template with the Component's renderVals(), handles sc-for, sc-if, dc-import, onClick-style
// handlers and setState. Served by the local preview at /_dc/runtime.js.
(function () {
  'use strict';

  class DCLogic {
    constructor(props) { this.props = props || {}; this.state = {}; }
    setState(u, cb) {
      const p = typeof u === 'function' ? u(this.state, this.props) : u;
      this.state = Object.assign({}, this.state, p);
      if (this.__schedule) this.__schedule(cb);
    }
    forceUpdate(cb) { if (this.__schedule) this.__schedule(cb); }
    renderVals() { return {}; }
  }
  window.DCLogic = DCLogic;

  const PATH = /^[A-Za-z_$][\w$]*(\.[\w$]+)*$/;
  const ONE = /^\s*\{\{([\s\S]*?)\}\}\s*$/;
  const ANY = /\{\{([\s\S]*?)\}\}/g;

  function evalExpr(expr, scope) {
    const e = expr.trim();
    if (!e) return undefined;
    if (e === 'true') return true;
    if (e === 'false') return false;
    if (e === 'null') return null;
    if (e === 'undefined') return undefined;
    if (PATH.test(e)) {
      let v = scope;
      for (const k of e.split('.')) { if (v == null) return undefined; v = v[k]; }
      return v;
    }
    try { return new Function('s', 'with(s){return (' + e + ')}')(scope); } catch { return undefined; }
  }
  const attrValue = (raw, scope) => {
    const m = raw.match(ONE);
    if (m) return evalExpr(m[1], scope);
    return raw.includes('{{') ? interpolate(raw, scope) : raw;
  };
  function interpolate(str, scope) {
    return str.replace(ANY, (_, e) => { const v = evalExpr(e, scope); return v == null || v === false ? '' : String(v); });
  }
  const camel = (s) => s.replace(/-([a-z])/g, (_, c) => c.toUpperCase());

  // ---- component definitions (one per .dc.html file) ----
  const defs = new Map();
  function parseDef(doc, url) {
    const xdc = doc.querySelector('x-dc');
    const script = doc.querySelector('script[type="text/x-dc"]');
    const helmet = xdc && xdc.querySelector('helmet');
    const head = [];
    doc.querySelectorAll('head link[rel="stylesheet"], head style').forEach((n) => head.push(n.outerHTML));
    if (helmet) { head.push(helmet.innerHTML); helmet.remove(); }
    const tpl = document.createElement('template');
    tpl.innerHTML = xdc ? xdc.innerHTML : '';
    const defaults = {};
    let Cls = null;
    if (script) {
      try {
        const props = JSON.parse(script.getAttribute('data-props') || '{}');
        for (const [k, v] of Object.entries(props)) if (k[0] !== '$' && v && typeof v === 'object' && 'default' in v) defaults[k] = v.default;
      } catch { /* no defaults */ }
      Cls = new Function('DCLogic', script.textContent + '\n;return typeof Component !== "undefined" ? Component : null;')(DCLogic);
    }
    return { url, tpl, head: head.join('\n'), defaults, Cls: Cls || DCLogic };
  }
  function loadDef(name, baseUrl) {
    const url = new URL(name.replace(/\.dc\.html$/i, '') + '.dc.html', baseUrl).href;
    if (!defs.has(url)) {
      defs.set(url, fetch(url + (url.includes('?') ? '&' : '?') + 'raw=1')
        .then((r) => { if (!r.ok) throw new Error(name + ': ' + r.status); return r.text(); })
        .then((t) => parseDef(new DOMParser().parseFromString(t, 'text/html'), url)));
    }
    return defs.get(url);
  }

  // ---- a mounted component ----
  function mount(def, props, root) {
    const inst = new def.Cls(Object.assign({}, def.defaults, props));
    const kids = new Map();
    let mounted = false, queued = null;
    inst.__schedule = (cb) => {
      if (!queued) { queued = []; Promise.resolve().then(() => { const q = queued; queued = null; render(); q.forEach((f) => f && f()); }); }
      queued.push(cb);
    };
    function render() {
      const focus = focusPath(root);
      let vals = {};
      try { vals = inst.renderVals() || {}; } catch (e) { report(e); }
      const scope = Object.assign({}, inst.props, vals);
      const frag = document.createDocumentFragment();
      const ctx = { n: 0, used: new Set() };
      walk(def.tpl.content.childNodes, scope, frag, ctx);
      for (const k of [...kids.keys()]) if (!ctx.used.has(k)) kids.delete(k);
      root.replaceChildren(frag);
      restoreFocus(root, focus);
      try {
        if (!mounted) { mounted = true; inst.componentDidMount && inst.componentDidMount(); }
        else if (inst.componentDidUpdate) inst.componentDidUpdate();
      } catch (e) { report(e); }
    }
    function child(name, props, ctx) {
      const key = name + '#' + ctx.n++;
      ctx.used.add(key);
      let k = kids.get(key);
      if (!k) {
        const host = document.createElement('dc-host');
        host.style.display = 'contents';
        const shadow = host.attachShadow({ mode: 'open' });
        k = { host, comp: null, props };
        kids.set(key, k);
        loadDef(name, def.url).then((d) => {
          shadow.innerHTML = d.head;
          const box = document.createElement('div');
          box.style.display = 'contents';
          shadow.appendChild(box);
          k.comp = mount(d, k.props, box);
        }).catch(report);
      } else {
        k.props = props;
        if (k.comp) k.comp.update(props);
      }
      return k.host;
    }
    function walk(nodes, scope, out, ctx) {
      for (const n of nodes) {
        if (n.nodeType === 3) { out.appendChild(document.createTextNode(n.data.includes('{{') ? interpolate(n.data, scope) : n.data)); continue; }
        if (n.nodeType !== 1) continue;
        const tag = n.localName;
        if (tag === 'sc-for') {
          const list = attrValue(n.getAttribute('list') || '', scope);
          const as = n.getAttribute('as') || 'item';
          const arr = Array.isArray(list) ? list : list && typeof list === 'object' ? Object.values(list) : [];
          arr.forEach((item, i) => walk(n.childNodes, Object.assign({}, scope, { [as]: item, index: i }), out, ctx));
          continue;
        }
        if (tag === 'sc-if') {
          if (attrValue(n.getAttribute('value') || '', scope)) walk(n.childNodes, scope, out, ctx);
          continue;
        }
        if (tag === 'dc-import') {
          const props = {};
          for (const a of n.attributes) {
            if (a.name === 'name' || a.name.startsWith('hint-')) continue;
            props[camel(a.name)] = attrValue(a.value, scope);
          }
          out.appendChild(child(n.getAttribute('name') || '', props, ctx));
          continue;
        }
        const el = n.cloneNode(false);
        for (const a of [...n.attributes]) {
          if (/^on[a-z]/i.test(a.name)) {
            const fn = attrValue(a.value, scope);
            el.removeAttribute(a.name);
            if (typeof fn === 'function') {
              let type = a.name.slice(2).toLowerCase();
              if (type === 'change' && /^(input|textarea)$/.test(tag) && !/^(checkbox|radio)$/.test(n.getAttribute('type') || '')) type = 'input';
              if (type === 'doubleclick') type = 'dblclick';
              el.addEventListener(type, (ev) => fn(ev));
            }
            continue;
          }
          if (!a.value.includes('{{')) continue;
          const v = attrValue(a.value, scope);
          if (v == null || (v === false && !a.name.startsWith('aria-'))) el.removeAttribute(a.name);
          else if (v === true) el.setAttribute(a.name, a.name.startsWith('aria-') ? 'true' : '');
          else el.setAttribute(a.name, typeof v === 'object' ? JSON.stringify(v) : String(v));
          if (a.name === 'value' && 'value' in el) el.value = v == null ? '' : String(v);
          if (a.name === 'checked' && 'checked' in el) el.checked = !!v;
        }
        walk((tag === 'template' ? n.content : n).childNodes, scope, tag === 'template' ? el.content : el, ctx);
        out.appendChild(el);
      }
    }
    render();
    return {
      inst,
      update(props) { inst.props = Object.assign({}, def.defaults, props); render(); },
    };
  }

  // Keep the caret in a text field when the component re-renders while typing.
  function focusPath(root) {
    const rootNode = root.getRootNode();
    const a = rootNode.activeElement;
    if (!a || !root.contains(a) || a.shadowRoot) return null;
    const path = [];
    for (let n = a; n !== root; n = n.parentNode) path.unshift([...n.parentNode.children].indexOf(n));
    let sel = null;
    try { sel = [a.selectionStart, a.selectionEnd]; } catch { /* not a text field */ }
    return { path, sel };
  }
  function restoreFocus(root, f) {
    if (!f) return;
    let n = root;
    for (const i of f.path) { n = n && n.children[i]; }
    if (!n || !n.focus) return;
    n.focus();
    if (f.sel && f.sel[0] != null) { try { n.setSelectionRange(f.sel[0], f.sel[1]); } catch { /* ignore */ } }
  }

  function report(e) {
    console.error('[preview]', e);
    let b = document.getElementById('__dc_err');
    if (!b) {
      b = document.createElement('div');
      b.id = '__dc_err';
      b.style.cssText = 'position:fixed;right:10px;bottom:10px;z-index:99999;max-width:360px;background:#fdecea;color:#611a15;border:1px solid #e8a39b;border-radius:8px;padding:8px 10px;font:12px/1.4 system-ui,sans-serif;box-shadow:0 2px 8px rgba(0,0,0,.2)';
      document.body.appendChild(b);
    }
    const link = document.documentElement.getAttribute('data-claude-url');
    b.textContent = 'Preview error: ' + (e && e.message || e) + (link ? ' · ' : '');
    if (link) { const a = document.createElement('a'); a.href = link; a.target = '_blank'; a.rel = 'noopener'; a.textContent = 'Open on claude.ai'; a.style.color = '#611a15'; b.appendChild(a); }
  }

  function start() {
    const xdc = document.querySelector('x-dc');
    if (!xdc) return;
    try {
      const helmet = xdc.querySelector('helmet');
      if (helmet) { document.head.insertAdjacentHTML('beforeend', helmet.innerHTML); }
      const def = parseDef(document, location.href.replace(/[?#].*$/, ''));
      const root = document.createElement('div');
      root.style.display = 'contents';
      xdc.replaceChildren(root);
      mount(def, {}, root);
    } catch (e) { report(e); }
    document.documentElement.classList.add('dc-ready');
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();
