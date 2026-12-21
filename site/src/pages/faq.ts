import '../layout';

const tools = document.querySelector<HTMLElement>('[data-faq-tools]');
const input = document.querySelector<HTMLInputElement>('#faq-filter');
const items = [...document.querySelectorAll<HTMLDetailsElement>('.faq-item')];
const empty = document.querySelector<HTMLElement>('[data-faq-empty]');

if (tools && input && items.length > 6) {
  tools.hidden = false;
  input.addEventListener('input', () => {
    const q = input.value.trim().toLowerCase();
    let shown = 0;
    for (const it of items) {
      const match = !q || (it.textContent ?? '').toLowerCase().includes(q);
      it.hidden = !match;
      if (match) shown++;
    }
    if (empty) empty.hidden = shown > 0;
  });
}

// Open the question linked from the URL hash.
const target = location.hash ? document.getElementById(decodeURIComponent(location.hash.slice(1))) : null;
if (target instanceof HTMLDetailsElement) target.open = true;
