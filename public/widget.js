/*! VensaOS feedback widget. Usage:
 *  <script src="https://vensaos.com/widget.js" data-project="your-board-slug" async></script>
 *  Optional: data-label="Feedback", data-position="left" (default right).
 *  Opens your public feedback board in a small window. Sends the current page path (no query
 *  string or fragment) so reports say where they came from. No cookies, no tracking.
 */
(function () {
  var script = document.currentScript;
  if (!script || window.__vensaWidget) return;
  var slug = script.getAttribute('data-project');
  if (!slug || !/^[a-z0-9-]{1,64}$/.test(slug)) return;
  window.__vensaWidget = true;
  var origin = new URL(script.src, location.href).origin;
  var label = (script.getAttribute('data-label') || 'Feedback').slice(0, 40);
  var side = script.getAttribute('data-position') === 'left' ? 'left' : 'right';

  function open() {
    var page = location.origin + location.pathname;
    var url = origin + '/f/' + slug + '?source=widget&page=' + encodeURIComponent(page);
    var width = 520, height = 760;
    var left = Math.max(0, (screen.width - width) / 2), top = Math.max(0, (screen.height - height) / 2);
    var popup = window.open(url, 'vensa-feedback', 'width=' + width + ',height=' + height + ',left=' + left + ',top=' + top);
    if (popup) { try { popup.opener = null; } catch (e) { /* cross-origin already */ } return; }
    // Popup blocked: open in a new tab instead of navigating the host page away.
    var link = document.createElement('a');
    link.href = url; link.target = '_blank'; link.rel = 'noopener noreferrer';
    link.click();
  }

  function mount() {
    var host = document.createElement('div');
    host.setAttribute('data-vensa-widget', '');
    var root = host.attachShadow ? host.attachShadow({ mode: 'closed' }) : host;
    var style = document.createElement('style');
    style.textContent = 'button{position:fixed;bottom:20px;' + side + ':20px;z-index:2147483000;display:flex;align-items:center;gap:8px;' +
      'padding:10px 16px;border:0;border-radius:999px;background:#111;color:#fff;font:500 14px/1.2 system-ui,-apple-system,sans-serif;' +
      'box-shadow:0 6px 20px rgba(0,0,0,.18);cursor:pointer}button:hover{background:#333}button:focus-visible{outline:2px solid #111;outline-offset:3px}' +
      '@media print{button{display:none}}';
    var button = document.createElement('button');
    button.type = 'button';
    button.textContent = label;
    button.setAttribute('aria-label', label + ' (opens a new window)');
    button.addEventListener('click', open);
    root.appendChild(style);
    root.appendChild(button);
    document.body.appendChild(host);
  }

  if (document.body) mount(); else document.addEventListener('DOMContentLoaded', mount);
})();
