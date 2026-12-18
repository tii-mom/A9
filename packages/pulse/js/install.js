import {icon} from './primitives.js';

// The optional native prompt is one-shot and kept only in this page, even if the sheet is rebuilt.
const mobile = matchMedia('(max-width:760px), (pointer:coarse)');
const standalone = matchMedia('(display-mode:standalone)');
const embedded = () => window.top !== window || !!window.Telegram?.WebApp ||
  /Telegram|; wv\)/i.test(navigator.userAgent) || /[?#&]tgWebApp(?:Data|Platform|Version)=/.test(location.href);
let installed = false, pending;
const visible = () => !installed && !navigator.standalone && !standalone.matches &&
  !!document.querySelector('link[rel="manifest"]');

window.addEventListener('beforeinstallprompt', event => {
  if (!visible() || !mobile.matches || embedded() || !isSecureContext || !event.prompt) return;
  event.preventDefault();
  pending = event;
  document.querySelector('.install-guide button')?.removeAttribute('hidden');
});
window.addEventListener('appinstalled', () => {
  installed = true;
  pending = null;
  document.querySelector('.install-guide')?.remove();
});
document.addEventListener('click', async event => {
  const button = event.target.closest('.install-guide button');
  if (!button || !pending) return;
  const request = pending;
  pending = null;
  button.hidden = true;
  try { await request.prompt(); } catch { /* The browser menu instructions stay available. */ }
});

export function installGuide(t) {
  if (!visible()) return '';
  const ios = /iPhone|iPad|iPod/i.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const hint = embedded() ? t('先从右上角菜单选择「在浏览器打开」。','First open this page in your browser from the top menu.') : '';
  const steps = ios
    ? t('Safari 点「分享」→「添加到主屏幕」。如有「作为 Web App 打开」，请保持开启，再点「添加」。','In Safari, tap Share → Add to Home Screen. Keep Open as Web App on if shown, then tap Add.')
    : t('在 Chrome 点菜单 ⋮ →「添加到主屏幕」→「安装」。','In Chrome, tap ⋮ → Add to Home screen → Install.');
  return `<details class="install-guide">
    <summary>${icon('download',19)}${t('添加到主屏幕','Add to Home Screen')}${icon('chevronRight',17)}</summary>
    ${hint ? '<p>'+hint+'</p>' : ''}
    <p>${isSecureContext ? steps : t('请在浏览器中打开 HTTPS 网址后安装。','Open the HTTPS site in your browser to install.')}</p>
    <button type="button" class="btn primary wide" ${pending?'':'hidden'}>${t('确认安装','Continue to install')}</button>
  </details>`;
}
