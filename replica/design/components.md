# Components

Values come from `public/tokens.css`; no component sets its own colour.

| Component | Where | States |
| --- | --- | --- |
| Sidebar | `app.js` initShell | active, collapsed, phone drawer |
| Card, page head, segmented control | `styles.css`, `pageHead`, `seg` | pressed, focus |
| Meter | `meter` in `views/dashboard.js` | normal, near, over |
| Empty state, skeleton, notice | `emptyState`, `.skeleton`, `.notice` | empty, loading, error |
| Dialog and side panel | `openModal(html, 'narrow' or 'drawer')` | |
| Charts | `charts.js` | hover, keyboard focus, redraw on resize |

Spending groups keep one chart colour everywhere (`GROUP_SLOT`). Good, warning and bad colours always come with a symbol or words.
