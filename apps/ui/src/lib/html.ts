/** Escapes text for chart tooltips, which ECharts renders as HTML. */
export const esc = (v: unknown) => String(v).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
