(() => {
  const $ = (id) => document.getElementById(id);

  // GitHub / Hugging Face buttons stay disabled until a URL is set in config.js.
  for (const [id, url] of [
    ['github-link', window.SITE.github],
    ['demo-link', window.SITE.huggingFace],
  ]) {
    if (!url) continue;
    const link = $(id);
    link.href = url;
    link.target = '_blank';
    link.rel = 'noopener';
    link.removeAttribute('aria-disabled');
    link.querySelector('small')?.remove();
  }

  // Only one video plays at a time.
  const film = $('film');
  const rgb = $('rgb-video');
  film.addEventListener('play', () => rgb.pause());
  rgb.addEventListener('play', () => film.pause());

  const copy = $('copy-bibtex');
  copy.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText($('bibtex').textContent);
      copy.textContent = 'Copied';
      copy.classList.add('done');
    } catch {
      getSelection().selectAllChildren($('bibtex'));
      copy.textContent = 'Press ⌘C / Ctrl+C';
    }
    setTimeout(() => {
      copy.textContent = 'Copy BibTeX';
      copy.classList.remove('done');
    }, 2000);
  });

  const masthead = $('masthead');
  const bar = $('progress-bar');
  // Sections fade in once their top enters the viewport (or is already above it after an anchor jump).
  let hidden = [...document.querySelectorAll('.reveal')];
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) hidden.forEach((el) => el.classList.add('visible'));
  let pending = false;
  const onScroll = () => {
    pending = false;
    const y = window.scrollY;
    const max = document.documentElement.scrollHeight - window.innerHeight;
    masthead.classList.toggle('scrolled', y > 8);
    bar.style.transform = `scaleX(${max > 0 ? Math.min(1, y / max) : 0})`;
    hidden = hidden.filter((el) => {
      if (el.getBoundingClientRect().top > window.innerHeight * 0.96) return true;
      el.classList.add('visible');
      return false;
    });
  };
  window.addEventListener(
    'scroll',
    () => {
      if (pending) return;
      pending = true;
      requestAnimationFrame(onScroll);
    },
    { passive: true },
  );
  onScroll();

  // Highlight the nav link of the section in view.
  const links = [...document.querySelectorAll('.masthead nav a')];
  const spy = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        for (const a of links) a.classList.toggle('active', a.hash === `#${entry.target.id}`);
      }
    },
    { rootMargin: '-45% 0px -50% 0px' },
  );
  for (const a of links) {
    const section = document.querySelector(a.hash);
    if (section) spy.observe(section);
  }

  const lightbox = $('lightbox');
  $('figure').addEventListener('click', () => lightbox.showModal());
  $('lightbox-close').addEventListener('click', () => lightbox.close());
  lightbox.addEventListener('click', (e) => {
    if (e.target === lightbox) lightbox.close();
  });
})();
