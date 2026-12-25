// The public node's page for checking a seal. Only the transaction id is sent to the node.
(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  let file = null, run = 0;
  const say = (cls, ...lines) => {
    $('out').className = cls;
    $('out').replaceChildren(...lines.map((l, i) => { const p = document.createElement(i ? 'div' : 'b'); p.textContent = l; return p; }));
  };
  const reset = () => { run++; say(''); };
  const pick = (f) => { file = f ?? null; $('picked').textContent = !file ? 'or drop it here' : $('file').files[0] ? '' : file.name; if (file) $('text').value = ''; reset(); };
  $('file').addEventListener('change', () => pick($('file').files[0]));
  $('text').addEventListener('input', () => { if ($('text').value) { $('file').value = ''; pick(null); } else reset(); });
  $('code').addEventListener('input', reset);
  addEventListener('dragover', (e) => { e.preventDefault(); $('drop').classList.add('over'); });
  addEventListener('dragleave', () => $('drop').classList.remove('over'));
  addEventListener('drop', (e) => { e.preventDefault(); $('drop').classList.remove('over'); if (e.dataTransfer.files[0]) { $('file').value = ''; pick(e.dataTransfer.files[0]); } });
  const fromLink = () => { if (location.hash.length > 1) { $('code').value = location.hash.slice(1); reset(); } };
  addEventListener('hashchange', fromLink); fromLink();

  $('go').addEventListener('click', async () => {
    const mine = ++run, tell = (...a) => { if (mine === run) say(...a); };
    if (!window.Seal) return tell('bad', 'This browser is too old for this page', 'Try a newer phone or computer.');
    const code = Seal.parse($('code').value);
    if (!code) return tell('bad', "That isn't a seal code", 'It is 97 characters long: letters a to f, numbers and one dot. Check that all of it was copied.');
    if (!file && !$('text').value.trim()) return tell('bad', 'Add the file or the message too', 'The code alone only says that something was sealed.');
    try {
      tell('', 'Checking…');
      const sha = file ? await Seal.ofFile(file, (p) => tell('', `Reading the file… ${Math.floor(p * 100)}%`)) : Seal.ofText($('text').value);
      const res = await fetch('/seal?id=' + code.txid, { cache: 'no-store' });
      if (res.status === 429) return tell('bad', 'Too many checks at once', 'Wait a minute and try again.');
      const s = await res.json();
      if (!res.ok) return tell('bad', "This node doesn't know that seal", 'It may be too new to have arrived here, or the code is wrong.');
      if (Seal.mark(sha, code.secret) !== s.mark) return tell('bad', 'Not the same', `This ${file ? 'file' : 'message'} is not what was sealed, not exactly. Even one changed letter, or a photo saved again by an app, makes it different.`);
      if (s.height === null) return tell('', "It matches, but it isn't in a block yet", 'That usually takes a few seconds. Check again shortly.');
      const place = `Sealed in block ${s.height.toLocaleString()}, with ${(s.confirmations - 1).toLocaleString()} blocks on top of it, from the address ${s.by}`;
      if (!s.settled) return tell('', "It matches, but its date isn't settled yet", 'That takes 100 more blocks, about ten minutes. Check again then.', place);
      const at = new Date(s.time * 1000).toLocaleString(undefined, { day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZoneName: 'short' });
      tell('ok', 'It matches', `This exact ${file ? 'file' : 'message'} already existed on ${at}.`, place,
        "This doesn't show who made it, that it isn't older, or that nothing else was sealed: someone can seal several predictions and show only the one that came true.");
    } catch (e) { tell('bad', "That didn't work", file && ['NotReadableError', 'NotFoundError'].includes(e?.name) ? 'The file could not be read. Choose it again.' : 'Check your connection and try again.'); }
  });
})();
