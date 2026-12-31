'use strict';
initShell();
window.addEventListener('hashchange', route);
loadStatus().then(route).catch(e => { $('#view').innerHTML = `<div class="notice bad">Can't reach the local server: ${esc(e.message)}</div>`; });
