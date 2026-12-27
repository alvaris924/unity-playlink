// The only outgoing attachment is a newly rendered, explicitly reviewed JPEG.
// No session objects, app tokens, page URLs, audio or original files are shared.
(() => {
  'use strict';
  let clear = () => {};

  function privateText(s) {
    const value = s.normalize('NFKC').replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, '');
    return /(?:[a-z]+:\/\/|www\.|\/play\/|@|(?:\d{1,3}\.){3}\d{1,3}|(?:[\da-f]{0,4}:){3,}|[a-z]:[\\/]|\\\\|\/(?:home|users|var|data|mnt|tmp)\/|[\w-]+\.(?:com|org|net|local|io|dev|app|xyz|co|internal)\b|[\da-f]{16,}|[a-z0-9_+/-]{28,}|\d(?:[- ()]*\d){7,}|\b(?:secret|authorization|bearer|password|token|api[ _-]?key|session[ _-]?id|player[ _-]?id)\b|(?:sk|ghp|tskey)[-_]\w+)/i.test(value);
  }

  function voice(root, live, remember) {
    const toggle = root.querySelector('[data-voice]');
    const audio = root.querySelector('audio');
    const link = root.querySelector('[data-memo]');
    const hint = root.querySelector('[data-mic-hint]');
    const panel = root.querySelector('.voice-note');
    let source, recorder, timer, url, generation = 0;
    function stop() {
      clearTimeout(timer);
      try { if (recorder?.state === 'recording') recorder.stop(); }
      finally {
        source?.getTracks().forEach(t => t.stop());
        source = null;
      }
    }
    if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) {
      toggle.hidden = true;
      hint.textContent = 'Voice notes need a secure browser connection with microphone support. You can still type a note.';
      return stop;
    }
    panel.ontoggle = () => {
      if (panel.open) return;
      generation++;
      stop();
      audio.pause();
    };
    toggle.onclick = async () => {
      if (!live() || !panel.open || toggle.disabled) return;
      if (source) return stop();
      toggle.disabled = true;
      const ticket = ++generation;
      try {
        const stream = await navigator.mediaDevices.getUserMedia({audio:true, video:false});
        if (!live() || ticket !== generation || !panel.open) { stream.getTracks().forEach(t => t.stop()); return; }
        source = stream;
        const take = new MediaRecorder(stream);
        recorder = take;
        const chunks = [];
        take.ondataavailable = e => { if (live() && e.data.size) chunks.push(e.data); };
        take.onerror = stop;
        take.onstop = () => {
          if (!live() || recorder !== take) return;
          stop();
          toggle.textContent = 'Record again';
          if (!chunks.length) { hint.textContent = 'No audio captured.'; return; }
          if (url) URL.revokeObjectURL(url);
          const type = take.mimeType || chunks[0].type;
          url = remember(new Blob(chunks,{type}));
          link.download = 'Voice-note.' + (type.includes('mp4') ? 'm4a' : type.includes('ogg') ? 'ogg' : 'webm');
          link.href = audio.src = url;
          audio.hidden = link.hidden = false;
          hint.textContent = 'Private voice note. Save it before leaving. It stays out of the AI report.';
        };
        take.start();
        toggle.textContent = 'Stop voice note';
        hint.textContent = 'Recording on this device · 30 seconds maximum';
        timer = setTimeout(stop,30000);
      } catch {
        stop();
        hint.textContent = 'Microphone unavailable. You can type a note instead.';
      } finally { toggle.disabled = false; }
    };
    return () => { stop(); audio.pause(); audio.removeAttribute('src'); audio.load(); };
  }

  function draw(ctx, images, masks, note, data) {
    const portrait = images[0].image.naturalHeight > images[0].image.naturalWidth;
    const cols = images.length === 1 ? 1 : portrait && images.length >= 3 && images.length !== 4 ? 3 : 2;
    const width = images.length === 1 ? 960 : 1560;
    const cell = (width - 64 - 16 * (cols-1)) / cols;
    const height = Math.min(cell * images[0].image.naturalHeight / images[0].image.naturalWidth, 1500);
    const lines = [];
    ctx.font = '32px sans-serif';
    let line = '';
    for (const ch of note.trim().replace(/\s+/g,' ')) {
      if (ctx.measureText(line + ch).width > width - 72) {
        lines.push(line);
        line = '';
      }
      line += ch;
    }
    if (line) lines.push(line);
    const y = 194 + lines.length * 42;
    ctx.canvas.width = width;
    ctx.canvas.height = y + Math.ceil(images.length / cols) * (height + 62) + 16;
    ctx.fillStyle = '#10191e';
    ctx.fillRect(0,0,width,ctx.canvas.height);
    ctx.fillStyle = '#7ef8cc';
    ctx.font = 'bold 38px sans-serif';
    ctx.fillText('Playtest review',32,56);
    ctx.font = '28px sans-serif';
    ctx.fillStyle = '#c0d3d6';
    const facts = data.kind === 'video' ? [Number(data.seconds).toFixed(1) + ' s',
      Number(data.fps).toFixed(0) + ' export fps', data.touches ? 'Touch markers on' : 'Touch markers off'] : ['Screenshot'];
    if (Number.isFinite(data.streamFps) && data.streamFps > 0) facts.push(data.streamFps.toFixed(1) + ' live fps');
    facts.push(images[0].image.naturalWidth + ' × ' + images[0].image.naturalHeight);
    ctx.fillText(facts.join('  ·  '),32,102,width-64);
    ctx.fillStyle = '#ffffff';
    ctx.font = '30px sans-serif';
    ctx.fillText('Identify the issue, likely causes and steps to reproduce and verify a fix.',32,149,width-64);
    ctx.font = '32px sans-serif';
    lines.forEach((s,i) => ctx.fillText(s,32,193+i*42,width-64));
    const bounds = [];
    images.forEach(({image,at},i) => {
      const x = 32 + i%cols * (cell+16);
      const top = y + Math.floor(i/cols) * (height+62);
      const scale = Math.min(cell/image.naturalWidth,height/image.naturalHeight);
      const w = scale*image.naturalWidth, h = scale*image.naturalHeight;
      const left = x+(cell-w)/2;
      ctx.drawImage(image,left,top,w,h);
      ctx.fillStyle = '#000';
      for (const [a,b,c,d] of masks) ctx.fillRect(left+a*w-2,top+b*h-2,c*w+4,d*h+4);
      bounds.push({left,top,w,h});
      ctx.fillStyle = '#c0d3d6';
      ctx.font = '26px sans-serif';
      ctx.fillText(Number.isFinite(at) ? '+' + at.toFixed(1) + ' s' : 'Image ' + (i+1),x,top+height+35);
    });
    return bounds;
  }

  function show(root, data) {
    clear();
    root.innerHTML = `
      <details class="voice-note"><summary>Voice note · local only</summary>
        <button type="button" data-voice>Record voice note</button>
        <small data-mic-hint>Save your capture first. A permission prompt can clear this preview. Uses this device’s mic for up to 30 seconds. Closing this section stops the mic.</small>
        <audio controls hidden></audio><a hidden data-memo>Save voice note</a>
      </details>
      <details class="report"><summary>Review with ChatGPT or Claude</summary>
        <p>Choose images to include in one JPEG. Keep account details and unreleased content private.</p>
        <div class="film"></div>
        <label>What went wrong?
          <textarea maxlength="280" rows="2" autocomplete="off" autocorrect="off" spellcheck="false" placeholder="I tapped Continue twice and the popup stayed open."></textarea>
        </label>
        <button type="button" data-build>Create report preview</button>
        <div data-result hidden>
          <small>Drag over an image to cover a private area across every selected frame. Check the result below.</small>
          <canvas hidden></canvas>
          <button type="button" data-undo hidden>Undo cover</button>
          <img draggable="false" data-proof alt="Exact report to share" hidden>
          <label class="approval"><input type="checkbox">I checked the JPEG for private information.</label>
          <button type="button" data-share disabled>Share JPEG…</button>
          <small data-help>Save first. The share sheet can clear this preview. Choose ChatGPT or Claude there, or attach the saved JPEG in chat.</small>
          <a data-save hidden download="Playtest-review.jpg">Save report JPEG</a>
          <div data-open hidden>
            <small>Save first. Switching apps clears this preview. Open a blank chat and attach the saved JPEG.</small>
            <button type="button" data-chat>Open ChatGPT</button>
            <button type="button" data-claude>Open Claude</button>
          </div>
        </div>
        <small role="status"></small>
      </details>`;
    const $ = selector => root.querySelector(selector);
    const note = $('textarea'), canvas = $('canvas'), proof = $('[data-proof]');
    const approve = $('.approval input'), send = $('[data-share]'), save = $('[data-save]');
    const result = $('[data-result]'), status = $('[role=status]'), undo = $('[data-undo]');
    const urls = new Set();
    function remember(blob) {
      const url = URL.createObjectURL(blob);
      urls.add(url);
      return url;
    }
    let live = true, version = 0, report, url, boxes = [], drag;
    const masks = [];
    const stopVoice = voice(root, () => live, remember);
    clear = () => {
      live = false;
      invalidate();
      stopVoice();
      note.value = '';
      canvas.width = canvas.height = 0;
      root.replaceChildren();
      for (const u of urls) URL.revokeObjectURL(u);
      urls.clear();
      clear = () => {};
    };
    function gate() {
      const ok = approve.checked && report;
      send.disabled = !ok;
      save.hidden = $('[data-open]').hidden = !ok;
      if (ok) save.href = url;
      else save.removeAttribute('href');
    }
    function invalidate() {
      version++;
      report = drag = null;
      approve.checked = false;
      approve.disabled = true;
      gate();
      if (url) { URL.revokeObjectURL(url); urls.delete(url); url = null; }
      proof.hidden = true;
      proof.removeAttribute('src');
      status.textContent = '';
      result.hidden = true;
    }
    const raw = data.kind === 'image' ? [data.blob] : data.frames;
    const items = raw.map((blob,i) => {
      const image = new Image();
      const label = document.createElement('label');
      const check = document.createElement('input');
      check.type = 'checkbox';
      check.checked = true;
      check.onchange = invalidate;
      image.src = remember(blob);
      image.alt = 'Image ' + (i+1);
      const at = data.times?.[i];
      label.append(image,check,Number.isFinite(at) ? at.toFixed(1)+'s' : 'Include');
      $('.film').append(label);
      return {image,check,at};
    });
    note.oninput = invalidate;
    approve.onchange = gate;
    async function render() {
      if (!live) return;
      invalidate();
      const request = version;
      const selected = items.filter(item => item.check.checked);
      if (!selected.length) { status.textContent = 'Select at least one image.'; return; }
      if (privateText(note.value)) {
        status.textContent = 'Possible private information. Remove links, addresses, IDs and credentials from your note.';
        return;
      }
      try {
        await Promise.all(selected.map(({image}) => image.decode()));
        if (!live || request !== version) return;
        boxes = draw(canvas.getContext('2d'),selected,masks,note.value,data);
        const jpeg = await new Promise(resolve => canvas.toBlob(resolve,'image/jpeg',0.93));
        if (!live || request !== version) return;
        if (!jpeg || jpeg.type !== 'image/jpeg') throw Error();
        url = remember(jpeg);
        proof.src = url;
        await proof.decode();
        if (!live || request !== version) return;
        // Display only the decoded JPEG. The canvas stays off screen.
        proof.hidden = false;
        report = new File([jpeg],'Playtest-review.jpg',{type:jpeg.type,lastModified:0});
        approve.disabled = false;
        undo.hidden = !masks.length;
        result.hidden = false;
        try { send.hidden = !navigator.share || !navigator.canShare?.({files:[report]}); }
        catch { send.hidden = true; }
        $('[data-help]').textContent = send.hidden
          ? 'Save the JPEG, then attach it in ChatGPT or Claude. File sharing is unavailable in this browser.'
          : 'Save first. The share sheet can clear this preview. Choose ChatGPT or Claude there, or attach the saved JPEG in chat.';
        proof.scrollIntoView({block:'nearest'});
      } catch {
        if (live && request === version) {
          invalidate();
          status.textContent = 'Unable to create the report. Select fewer images or try another browser.';
        }
      }
    }
    $('[data-build]').onclick = render;
    undo.onclick = () => { masks.pop(); render(); };
    const point = event => {
      const r = proof.getBoundingClientRect();
      return [(event.clientX-r.left)*canvas.width/r.width,(event.clientY-r.top)*canvas.height/r.height];
    };
    proof.onpointerdown = event => {
      if (drag || !report || masks.length >= 40) return;
      const [x,y] = point(event);
      const box = boxes.find(b => x >= b.left && y >= b.top && x <= b.left+b.w && y <= b.top+b.h);
      if (!box) return;
      proof.setPointerCapture(event.pointerId);
      drag = {x,y,box,id:event.pointerId};
    };
    proof.onpointercancel = () => { drag = null; };
    proof.onpointerup = event => {
      if (drag?.id !== event.pointerId) return;
      const {x,y,box:{left,top,w,h}} = drag;
      drag = null;
      const [px,py] = point(event);
      const endX = Math.min(left+w,Math.max(left,px)), endY = Math.min(top+h,Math.max(top,py));
      if (Math.abs(x-endX) < 3 || Math.abs(y-endY) < 3) return;
      masks.push([(Math.min(x,endX)-left)/w,(Math.min(y,endY)-top)/h,Math.abs(x-endX)/w,Math.abs(y-endY)/h]);
      render();
    };
    send.onclick = async () => {
      if (!live || !report || !approve.checked || send.hidden || send.disabled) return;
      send.disabled = true;
      try { await navigator.share({files:[report]}); }
      catch (error) {
        if (live && error.name !== 'AbortError') status.textContent = 'Could not share. Save the report and attach it in chat.';
      } finally { if (live) gate(); }
    };
    const open = destination => {
      if (live && report && approve.checked) window.open(destination,'_blank','noopener,noreferrer');
    };
    $('[data-chat]').onclick = () => open('https://chatgpt.com/');
    $('[data-claude]').onclick = () => open('https://claude.ai/new');
  }
  window.PlayLinkReview = {show,clear:() => clear()};
})();
