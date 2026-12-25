const url = new URL(location.href);
const previous = url.pathname === '/old/';
const notice = document.querySelector('#upgrade-status');

if (previous && url.searchParams.get('upgrade') === 'paused') {
  notice.textContent = 'Upgrade paused. Your queued edits are still available.';
}

try {
  if (!previous && url.searchParams.get('fixture-refuse-upgrade') === '1') {
    throw new Error('Fixture refused to start candidate before opening local data');
  }
  await import('./app.mjs');
} catch (error) {
  if (previous) throw error;
  location.replace('/old/?upgrade=paused');
}
