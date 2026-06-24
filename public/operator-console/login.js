const form = document.getElementById('loginForm');
const tokenInput = document.getElementById('loginToken');
const errorNode = document.getElementById('loginError');

const params = new URL(location.href).searchParams;
const token = params.get('token');
if (token) {
  tokenInput.value = token;
  history.replaceState({}, '', loginPathWithoutToken());
  void submitToken(token);
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  await submitToken(tokenInput.value);
});

async function submitToken(value) {
  setError('');
  try {
    const response = await fetch('/api/v1/auth/session', {
      method: 'POST',
      cache: 'no-store',
      headers: { 'content-type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({ token: value })
    });
    if (!response.ok) {
      const payload = await readPayload(response);
      throw new Error(payload?.error || response.statusText || 'Sign-in failed.');
    }
    location.replace(safeNextPath(params.get('next')));
  } catch (error) {
    setError(error instanceof Error ? error.message : String(error));
  }
}

async function readPayload(response) {
  const text = await response.text();
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}

function setError(message) {
  errorNode.textContent = message;
  errorNode.classList.toggle('hidden', !message);
}

function safeNextPath(value) {
  if (!value || !value.startsWith('/') || value.startsWith('//') || value.startsWith('/login.html')) {
    return '/';
  }
  return value;
}

function loginPathWithoutToken() {
  const url = new URL(location.href);
  url.searchParams.delete('token');
  return `${url.pathname}${url.search}${url.hash}`;
}
