// Older engines have the same brand row but predate the explicit insertion slot.
(() => {
  const host = document.createElement('span');
  const shadow = host.attachShadow({mode: 'closed'});
  shadow.innerHTML = `<style>
    :host{display:inline-flex;flex:none;color:var(--fg,#eee);font:inherit}
    button{font:inherit;color:inherit;border:0;background:none;cursor:pointer;width:44px;height:44px;display:grid;place-items:center;padding:0}
    svg{box-sizing:content-box;padding:6px;color:#ce641b;background:color-mix(in srgb,currentColor 10%,transparent);border-radius:50%}
  </style><button type="button" aria-label="Switch server"><svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><rect x="2" y="3" width="16" height="5.5" rx="1.7"/><rect x="2" y="11" width="16" height="5.5" rx="1.7"/><path d="M5 6h2m-2 8h2"/></svg></button>`;
  shadow.querySelector('button').onclick = () => window.ciaobotNative.switchServer();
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
