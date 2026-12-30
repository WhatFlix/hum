// "Update Groat" (Network tab) and the notice of a new release. On the PC only: phones never load any of this.
(() => {
  if (document.body.classList.contains('on-phone')) return;
  let u = null, asking = false;
  const RULE = 'A Groat file that arrives in chat is fake until you have phoned the person who sent it.';
  const date = (ms) => new Date(ms).toLocaleString(undefined, { weekday: 'long', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' });

  // What the "I know about it" button is about, if it's shown.
  let about = null;
  const TELL = "If you make Groat's releases and didn't do this, someone else is using your account: tell everyone now.";
  function banner() {
    const bar = $('updateBanner'), { page, unread } = u;
    // One that's on offer, or that can't be checked, gets a notice of its own below.
    const notice = page && !page.known && (page.changed || page.extra || page.wrong || page.tag !== u.latest || page.tag !== u.judged || !(u.next || u.state === 'bad'));
    const say = (icon, title, text) => { bar.hidden = false; $('updateIcon').textContent = icon; $('updateTitle').textContent = title; $('updateText').textContent = text; };
    const knowable = (what) => { about = what; $('updateKnown').hidden = false; };
    $('updateKnown').hidden = true;
    // Red is only for a signature that's there and wrong. Anything else can have an innocent reason, and gets a calm notice.
    if (u.home) return say('🚨', "The phone wallet's page on the internet was changed", `Its files aren't the ones that came with this Groat, so somebody may have taken over the account it's kept in. Don't type a PIN, a passphrase or your 24 words on that page. Phone the owner, on the number you already have. This PC and its own wallet are not affected.`);
    if (u.red) return say('🚨', 'The newest release is NOT a real Groat', `Reason: ${u.bad}. Don't download or open it. Phone the owner, on the number you already have.`);
    if (notice) {
      const more = page.more ? ` (and ${page.more} more)` : '';
      if (page.extra) say('⚠️', `Release ${page.tag} holds a file that nobody signed${more}`, `${page.extra}. ${TELL} Everyone else: don't download it. What Groat itself installs is still checked.`);
      else if (page.changed) say('⚠️', `The files of a release were changed: ${page.tag}${more}`, `${TELL} Everyone else: don't download it.`);
      else if (page.wrong) say('⚠️', `Something is wrong with release ${page.tag}${more}`, `Reason: ${page.wrong}. ${TELL} Everyone else: don't download it.`);
      else if (page.unchecked) say('📣', `Something new is on the release page: ${page.tag}${more}`, "Groat couldn't check yet who signed it, because the release page didn't answer properly. It tries again within the hour. Until then, don't download it.");
      else say('📣', `Something new is on the release page: ${page.tag}${more}`, `${TELL} Everyone else: don't download it.`);
      return knowable({ tag: page.tag, at: page.at });
    }
    if (unread) {
      say('📣', "The full list of releases can't be read", unread.odd ? `There is far too much in it. ${TELL} Everyone else: don't download anything from the release page.` : 'It failed several times in a row, so Groat might miss a change on the release page. This is mostly a fault that passes, and Groat keeps trying.');
      return knowable({ tag: '', at: unread.at });
    }
    if (u.trouble) { say('⚠️', 'About the last change of version', u.trouble); return knowable({}); }
    if (u.unsigned) return say('⚠️', "The newest release can't be checked", `It isn't signed, so Groat won't install it. Don't download or open it. If someone tells you it's the new version, phone the owner. ${TELL}`);
    if (u.state === 'bad') return say('⚠️', "The newest release can't be installed", `Reason: ${u.bad}. Don't download or open it. ${TELL} Everyone else: phone the owner.`);
    if (u.next) return say('📣', u.next.ready ? `Groat ${u.next.version} is ready to install` : `A new Groat was released: ${u.next.version}`,
      `${u.next.ready ? 'It waited its three days.' : `It can be installed from ${date(u.next.readyAt)}.`} ${u.next.newKeys ? 'It also replaces a signing key. ' : ''}If you make Groat's releases and didn't make this one, tell everyone now.`);
    bar.hidden = true;
  }

  function card() {
    const p = (text, cls = '') => `<p class="${cls}" style="font-size:14px;margin:0 0 10px">${text}</p>`;
    let html = '';
    if (u.trouble) html += p(esc(u.trouble), 'out');
    if (u.unsigned) html += p("<b>The newest release can't be checked:</b> it isn't signed, so Groat won't install it. Don't download or open it.");
    else if (u.state === 'bad') html += p(`<b>${u.red ? 'The newest release is not a real Groat update' : "The newest release can't be installed"}</b> (${esc(u.bad)}). Don't download or open it. Phone the owner.`);
    if (!u.set) html += p("<b>Updates aren't set up yet.</b> This Groat doesn't know yet who may sign new versions, so it won't install any. When there's a new version, do it on a phone call with the owner that you start.");
    else if (u.state === 'bad'); // said above
    else if (u.next) html += p(`<b>Groat ${esc(u.next.version)}</b> (release ${u.next.number}) is signed with at least two of Groat's three signing keys. ${u.next.ready ? 'It is ready to install.'
      : `Groat waits three days before installing anything new, so that a false release gets noticed. You can install it from <b>${esc(date(u.next.readyAt))}</b>.`}`)
      + p(`Fingerprint of its RELEASE file (not of a zip, so not the one to read to a friend): <span class="mono">${esc(u.next.fingerprint)}</span>`, 'muted');
    else if (u.state === 'current') html += p('You have the newest version.');
    else if (u.state === 'none') html += p('There is no new version.');
    else html += p('Groat looks for a new version twice a day.');
    html += u.aloud ? p(`<b>To read aloud when a friend phones you</b> about their first install of Groat ${esc(u.aloud.version)}:${u.aloud.zips.map((z) => `<br>${esc(z.name)}: <b class="mono">${esc(z.fingerprint)}</b>`).join('')}`)
      : p('Is a friend phoning you about their first install? Make them a Groat package (above) and read out the fingerprint shown with it. Never read one from a web page.', 'muted');
    html += p(RULE + (u.set ? ' New versions only come from here.' : ''), 'muted');
    if (u.problem) html += p(`The last look didn't work: ${esc(u.problem)}. Groat tries again by itself.`, 'muted');
    html += p(`This Groat runs from <span class="mono">${esc(u.folder)}</span>`, 'muted');
    const off = u.step ? ' disabled' : '';
    html += `<div class="row" style="flex-wrap:wrap;gap:8px">${u.next?.ready ? `<button class="btn primary" type="button" id="updateGo"${off}>Update Groat</button>` : ''}
      <button class="btn ghost" type="button" id="updateLook"${off}>Look for a new version</button>
      ${u.back ? `<button class="btn ghost" type="button" id="updateBack"${off}>${u.back.newer ? 'Use' : 'Go back to'} Groat ${esc(u.back.version)}${u.back.newer ? ' again' : ''}</button>` : ''}</div>`;
    $('updateBody').innerHTML = html;
    $('updateSub').textContent = `You have ${u.version}` + (u.checked ? ` · looked ${date(u.checked)}` : '');
    if (u.step) { $('updateMsg').className = 'msg'; $('updateMsg').textContent = u.step; }
  }

  async function load() {
    try { u = await api('/api/update'); } catch { return; } // the banner stays as it was
    banner();
    card();
  }

  async function act(path, body, done) {
    const msg = $('updateMsg'); msg.className = 'msg'; msg.textContent = 'One moment…';
    const poll = setInterval(load, 2000);
    try { u = await api(path, body); banner(); card(); msg.className = 'msg ok'; msg.textContent = done; } catch (e) { await load(); msg.className = 'msg err'; msg.textContent = e.message; }
    clearInterval(poll);
  }

  function ask(title, text, button, go) {
    openModal(`<h3>${title} ${closeBtn}</h3>${text}<button class="btn primary" type="button" id="updateYes">${button}</button>`);
    asking = true;
    $('updateYes').addEventListener('click', () => { if (!asking) return; asking = false; $('modal').classList.remove('on'); go(); });
  }

  const RESTART = 'Groat is changing over. This page goes quiet for a minute or more, then comes back by itself. If the new one won\'t start, or keeps stopping, the version you have now comes back within minutes. If it doesn\'t: double-click "Go back to the old Groat" in the folder you started Groat from.';
  $('updateBody').addEventListener('click', (e) => {
    const id = e.target.closest('button')?.id;
    if (id === 'updateLook') act('/api/update/look', {}, 'Done looking.');
    if (id === 'updateGo') {
      const next = u.next;
      ask(`Update to Groat ${esc(next.version)}?`, `<p>Groat downloads it, checks it, and changes over. Mining and payments stop for a minute or more.</p><p>Your coins, words and settings stay as they are, and the version you have now is kept, so you can go back.</p>
        <p class="muted">Not sure? Phone the owner first and ask whether they released ${esc(next.version)}.</p>`, `Install Groat ${esc(next.version)}`, () => act('/api/update/install', { hash: next.hash }, RESTART));
    }
    if (id === 'updateBack') ask(`Change to Groat ${esc(u.back.version)}?`, `<p>Your coins, words and settings stay as they are. Mining and payments stop for a minute or more.</p>${u.back.behind ? `<p><b>Groat ${esc(u.back.version)} doesn't know the newest rules,</b> so it won't see new blocks. Don't stay on it: phone the owner.</p>` : ''}${u.back.pins ? `<p><b>Phones that open their wallet from this PC</b> and chose a passphrase, or a PIN of more than 12 digits, can't pay or show their words until you're on the new version again. Their coins are safe.</p>` : ''}`, `Use Groat ${esc(u.back.version)}`, () => act('/api/update/back', {}, RESTART));
  });
  $('updateOpen').addEventListener('click', () => { show('network'); $('updateCard').scrollIntoView({ behavior: 'smooth' }); });
  $('updateKnown').addEventListener('click', async () => { try { u = await api('/api/update/known', about); banner(); card(); } catch (e) { toast('Not saved', e.message); } });
  load();
  setInterval(load, 60_000);
})();
