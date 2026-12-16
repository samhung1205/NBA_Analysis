/** 登入 / 註冊 (規格書 §3.2) */

(function () {
  const form = document.getElementById('auth-form');
  const msg = document.getElementById('auth-msg');
  const modeBtns = document.querySelectorAll('[data-mode]');
  const nameField = document.getElementById('name-field');
  const submitBtn = document.getElementById('auth-submit');
  const pwInput = form.querySelector('input[name="password"]');
  const pwLabel = document.getElementById('pw-label');
  let mode = 'login';
  const say = (kind, text) => { msg.className = `rec-msg${kind ? ` is-${kind}` : ''}`; msg.textContent = text; };

  // 只允許站內相對路徑，避免 ?next= 被用來導向外部網站或 javascript:
  const next = NBA.safeNext(new URLSearchParams(location.search).get('next'));

  modeBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      mode = btn.dataset.mode;
      modeBtns.forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.mode === mode)));
      nameField.hidden = mode !== 'register';
      submitBtn.textContent = mode === 'login' ? '登入' : '註冊並登入';
      // 只有「註冊」要求至少 12 字元；登入不限制長度（不影響既有密碼）
      pwInput.minLength = mode === 'register' ? 12 : 0;
      pwInput.autocomplete = mode === 'register' ? 'new-password' : 'current-password';
      pwLabel.textContent = mode === 'register' ? '密碼（至少 12 字元）' : '密碼';
      say('', '');
    });
  });

  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const fd = new FormData(form);
    say('', '處理中…');
    submitBtn.disabled = true;
    try {
      const body = { email: fd.get('email'), password: fd.get('password') };
      if (mode === 'register') body.display_name = fd.get('display_name') || undefined;
      await NBA.post(mode === 'login' ? '/api/auth/login' : '/api/auth/register', body);
      say('ok', '成功，正在跳轉…');
      location.href = next;
    } catch (e) {
      say('error', e.data?.message || e.message || '登入失敗，請稍後再試');
      submitBtn.disabled = false;
    }
  });

  NBA.currentUser().then((u) => {
    if (u) {
      msg.className = 'rec-msg';
      msg.innerHTML = `已以 ${NBA.esc(u.email)} 登入。<a href="${NBA.esc(next)}">繼續</a>`;
    }
  });
})();
