// Puts the saved theme on <html> before the first paint, so the classic theme never flashes neon.
// A file, not inline: the site's CSP only allows scripts from its own origin. Key: see src/lib/theme.ts.
try {
  if (localStorage.getItem('traderoom:theme') === 'classic') document.documentElement.dataset.theme = 'classic';
} catch {
  // No storage: the default neon theme.
}
