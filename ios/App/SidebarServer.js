// Older engines have the same brand row but predate the explicit insertion slot.
(() => {
  const host = document.createElement('span');
  const shadow = host.attachShadow({mode: 'closed'});
  shadow.innerHTML = `<style>
    :host{display:inline-flex;flex:none;color:var(--fg,#eee);font:inherit}
    button{font:inherit;color:inherit;border:0;background:none;cursor:pointer}
    #toggle{width:44px;height:44px;display:grid;place-items:center;padding:0}
    svg{box-sizing:content-box;padding:6px;background:color-mix(in srgb,var(--accent,#fb923c) 15%,transparent);color:var(--accent,#fb923c);border-radius:50%}
    [popover]{position:fixed;inset:auto;margin:0;padding:12px 14px 0;min-width:165px;max-width:min(240px,80vw);background:var(--surface,#23263c);color:inherit;border:1px solid var(--border,#46475c);border-radius:12px;box-shadow:0 5px 16px #0003}
    small,strong{display:block}small{color:var(--fg2,#babac9)}strong{margin:3px 0 10px;overflow-wrap:anywhere}
    #switch{border-top:1px solid var(--border,#46475c);width:100%;text-align:start;min-height:44px;padding:0}
  </style><button id="toggle" aria-label="Server options" popovertarget="panel"><svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><rect x="2" y="3" width="16" height="5.5" rx="1.7"/><rect x="2" y="11" width="16" height="5.5" rx="1.7"/><path d="M5 6h2m-2 8h2"/></svg></button><div id="panel" popover><small>Current server</small><strong></strong><button id="switch">Switch server ›</button></div>`;
  const button = shadow.querySelector('#toggle');
  const panel = shadow.querySelector('#panel');
  panel.addEventListener('beforetoggle', event => {
    if (event.newState !== 'open') return;
    shadow.querySelector('strong').textContent = window.ciaobotSidebarLabel;
    const rect = button.getBoundingClientRect();
    panel.style.top = `${rect.bottom}px`;
    panel.style.left = `${Math.max(8, Math.min(rect.left, innerWidth - 260))}px`;
  });
  shadow.querySelector('#switch').onclick = () => { panel.hidePopover(); window.ciaobotNative.switchServer(); };
  let previous;
  function sync() {
    const sidebar = document.querySelector('.sidebar-brand-row');
    if (sidebar) {
      const slot = sidebar.querySelector('[data-ios-server-slot]');
      const brand = sidebar.querySelector('.sidebar-brand');
      if (slot && host.parentNode !== slot) slot.append(host);
      else if (!slot && brand && brand.nextElementSibling !== host) brand.after(host);
      else if (!slot && !brand && host.isConnected) host.remove();
    }
    if (previous !== !!sidebar) {
      previous = !!sidebar;
      window.webkit.messageHandlers.ciaobot.postMessage({sidebarServers: previous});
    }
  }
  new MutationObserver(sync).observe(document.body, {subtree:true,childList:true});
  sync();
})();
