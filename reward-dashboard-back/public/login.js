'use strict';
(() => {
  const STORAGE_KEY = 'rewards_central_lang';
  const COPY = {
    vi: {
      title: 'Đăng nhập · Rewards Central',
      username: 'Tên đăng nhập',
      password: 'Mật khẩu',
      submit: 'Đăng nhập',
      signingIn: 'Đang đăng nhập…',
      showPass: 'Hiện mật khẩu',
      hidePass: 'Ẩn mật khẩu',
      failed: 'Không thể đăng nhập.',
      offline: 'Không thể kết nối máy chủ. Kiểm tra mạng và thử lại.',
    },
    en: {
      title: 'Sign in · Rewards Central',
      username: 'Username',
      password: 'Password',
      submit: 'Sign in',
      signingIn: 'Signing in…',
      showPass: 'Show password',
      hidePass: 'Hide password',
      failed: 'Could not sign in.',
      offline: 'Could not reach server. Check your connection and try again.',
    },
  };

  let lang = localStorage.getItem(STORAGE_KEY) === 'en' ? 'en' : 'vi';
  const form = document.querySelector('#loginForm');
  const username = document.querySelector('#username');
  const password = document.querySelector('#password');
  const error = document.querySelector('#loginError');
  const submit = document.querySelector('#submitLogin');
  const reveal = document.querySelector('#revealPassword');

  function applyLang() {
    const dict = COPY[lang] || COPY.vi;
    document.documentElement.lang = lang;
    document.title = dict.title;
    document.querySelectorAll('[data-key]').forEach(el => {
      el.textContent = dict[el.dataset.key];
    });
    document.querySelectorAll('.lang-btn').forEach(btn => {
      btn.setAttribute('aria-pressed', String(btn.dataset.lang === lang));
    });
    reveal.setAttribute('aria-label', password.type === 'text' ? dict.hidePass : dict.showPass);
  }

  document.querySelectorAll('.lang-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      lang = btn.dataset.lang === 'en' ? 'en' : 'vi';
      localStorage.setItem(STORAGE_KEY, lang);
      applyLang();
    });
  });

  reveal.addEventListener('click', () => {
    const showing = password.type === 'text';
    password.type = showing ? 'password' : 'text';
    reveal.setAttribute('aria-pressed', String(!showing));
    const dict = COPY[lang] || COPY.vi;
    reveal.setAttribute('aria-label', showing ? dict.showPass : dict.hidePass);
    password.focus();
  });

  form.addEventListener('submit', async event => {
    event.preventDefault();
    const dict = COPY[lang] || COPY.vi;
    error.hidden = true;
    const label = submit.querySelector('.submit-label');
    submit.disabled = true;
    label.textContent = dict.signingIn;
    try {
      const response = await fetch('/api/login', {
        method: 'POST',
        headers: {'Content-Type': 'application/json', Accept: 'application/json'},
        body: JSON.stringify({username: username.value, password: password.value}),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || dict.failed);
      location.replace('/');
    } catch (cause) {
      error.textContent = cause.message === 'Failed to fetch' ? dict.offline : cause.message;
      error.hidden = false;
      password.select();
    } finally {
      submit.disabled = false;
      label.textContent = dict.submit;
    }
  });

  applyLang();
})();
