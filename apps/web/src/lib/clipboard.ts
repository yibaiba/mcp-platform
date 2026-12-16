/**
 * Copies text to the clipboard with a fallback for non-HTTPS LAN origins
 * (where `navigator.clipboard` is undefined in modern browsers).
 */
export async function copyToClipboard(text: string): Promise<void> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch {
      // Fall through to execCommand fallback (e.g. denied permission or insecure context).
    }
  }
  if (typeof document === 'undefined') {
    throw new Error('当前环境不支持自动复制，请手动选中复制。');
  }
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.top = '-9999px';
  textarea.style.left = '-9999px';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  textarea.focus();
  textarea.select();
  textarea.setSelectionRange(0, text.length);
  try {
    const ok = document.execCommand('copy');
    if (!ok) throw new Error('当前浏览器限制自动复制，请手动选中复制。');
  } finally {
    document.body.removeChild(textarea);
  }
}
