const token = location.hash.slice(1);
if (token) history.replaceState(null, '', location.pathname);
const button = document.getElementById('unsubscribe');
const status = document.getElementById('unsubscribe-status');

if (!/^[A-Za-z0-9_-]{43}$/.test(token)) {
  button.disabled = true;
  status.textContent = 'Open the opt-out link from a Rebound Radar watchlist email.';
}

button.addEventListener('click', async () => {
  button.disabled = true;
  try {
    const response = await fetch('/api/research-alerts/unsubscribe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token }),
    });
    if (!response.ok) throw new Error();
    status.textContent = 'Watchlist email is off.';
  } catch {
    status.textContent = 'Could not turn off watchlist email. Try again.';
    button.disabled = false;
  }
});
