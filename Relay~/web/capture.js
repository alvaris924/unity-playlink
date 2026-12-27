'use strict';

// The recorder starts only from a user action on a permitted, connected page.
// No media, settings, filenames or player details persist across connections.
window.PlayLinkCapture = ({ send, ready, listening, muteLive, flipped, metrics, opening }) => {
  const el = id => document.getElementById(id);
  const panel = el('capturePanel'), toggle = el('captureToggle'), quick = el('captureQuick');
  if (typeof panel.showModal !== 'function') return;
  const video = el('videoPreview'), image = el('imagePreview'), download = el('phoneDownload');
  const audio = el('includeAudio'), touches = el('drawTouches');
  let enabled = false, recordable = false, recorder = {}, request = '';
  let incoming, preview, url;

  function updateAudio() {
    audio.disabled = !listening();
    if (audio.disabled) audio.checked = false;
    el('soundHint').hidden = !audio.disabled;
  }
  function notice(text) {
    el('captureNotice').textContent = text;
    el('captureNotice').hidden = !text;
  }
  function render() {
    const { active, rolling, seconds, full } = recorder;
    // A nominal 30-second window usually spans just under 30 seconds
    // between the first displayed frame and the latest status update.
    const duration = Math.max(0, Math.round(seconds || 0));
    const elapsed = Math.floor(duration / 60) + ':' + String(duration % 60).padStart(2, '0');
    const busy = !!request && request !== 'save';
    const saving = request === 'save';
    toggle.hidden = !enabled;
    quick.hidden = !enabled || !active;
    quick.disabled = !!request;
    quick.dataset.mode = rolling ? 'replay' : 'recording';
    el('quickText').textContent = rolling ? 'Save ' + duration + 's' : (full ? 'Review ' : 'Stop ') + elapsed;
    toggle.dataset.active = String(!!active);
    el('captureTitle').textContent = preview ? (preview.kind === 'video' ? 'Clip preview' : 'Screenshot') :
      busy ? 'Preparing capture' : 'Capture gameplay';
    el('captureOptions').hidden = !!preview || busy;
    el('capturePreview').hidden = !preview;
    el('stillRecording').textContent = preview && active && !full
      ? (rolling ? 'Replay' : 'Recording') + ' continues' + (recorder.audio && listening() ? ' with game audio. ' : '. ')
      : '';
    el('recordControls').hidden = !recordable;
    el('noEncoder').hidden = recordable;
    el('recordSettings').hidden = !!active;
    el('recordActive').hidden = !active;
    el('finishClip').textContent = rolling ? 'Save last 30s' : full ? 'Review clip' : 'Stop & review';
    el('recordDetails').textContent = [
      rolling ? 'Replay' : full ? 'Recording limit reached' : 'Recording', elapsed,
      recorder.audio ? 'Game audio' : 'Silent', recorder.touches && 'Touches'
    ].filter(Boolean).join(' · ');
    el('closeCapture').disabled = saving;
    el('closeCapture').setAttribute('aria-label', preview ? 'Discard preview and return to game' :
      busy ? 'Cancel capture' : 'Back to game');
    el('saveLaptop').disabled = saving || !!preview?.saved;
    el('saveLaptop').textContent = preview?.saved ? 'Saved on laptop' : saving ? 'Saving…' : 'Save to laptop';
    el('discardPreview').disabled = saving;
    el('discardPreview').textContent = preview?.saved ? 'Back to game' : 'Discard preview';
  }
  function openPanel() {
    if (!panel.open) {
      opening();
      panel.showModal();
    }
    el('flipHint').hidden = !flipped();
    panel.scrollTop = 0;
    updateAudio();
    render();
  }
  function clearPreview() {
    incoming = preview = undefined;
    if (!url) return;
    // A browser media API failure must not interrupt the page's privacy reset.
    try { window.PlayLinkReview?.clear(); }
    catch { el('review').replaceChildren(); }
    video.pause();
    video.removeAttribute('src');
    video.load();
    image.removeAttribute('src');
    video.hidden = image.hidden = true;
    download.removeAttribute('href');
    download.removeAttribute('download');
    el('previewDetails').textContent = '';
    URL.revokeObjectURL(url);
    url = undefined;
    muteLive(false);
  }
  function closePanel() {
    clearPreview();
    request = '';
    notice('');
    if (panel.open) panel.close();
    render();
  }
  function reset() {
    enabled = recordable = audio.checked = touches.checked = false;
    recorder = {};
    closePanel();
  }
  function configure(status) {
    if (status.state !== 'playing' || status.mode !== 'touch' || status.capture !== true) return reset();
    enabled = true;
    recordable = status.recording === true;
    render();
  }

  function capture(action, options = {}) {
    if (!enabled || !ready() || request) return;
    request = action;
    notice(action === 'clip' ? 'Encoding on the host…' : action === 'shot' ? 'Getting screenshot…' : '');
    if (action === 'clip') openPanel();
    else render();
    send({ type: 'capture', action, ...options });
  }
  function start(rolling) {
    if (!recordable || recorder.active) return;
    capture('start', { rolling, audio: listening() && audio.checked, touches: touches.checked, flipped: flipped() });
  }
  function finish() {
    if (recorder.active) capture('clip', { flipped: flipped() });
  }
  function stop() {
    if (enabled && ready()) send({ type: 'capture', action: 'cancel' });
    recorder = {};
    closePanel();
  }
  function dismiss() {
    if (request === 'save') return;
    if (request) return stop();
    if (preview && enabled && ready()) send({ type: 'capture', action: 'discard', id: preview.id });
    closePanel();
  }

  toggle.onclick = () => { if (enabled && ready()) openPanel(); };
  quick.onclick = el('finishClip').onclick = finish;
  el('armReplay').onclick = () => start(true);
  el('recordNow').onclick = () => start(false);
  el('cancelCapture').onclick = stop;
  el('screenshot').onclick = () => capture('shot');
  el('saveLaptop').onclick = () => { if (preview && !preview.saved) capture('save', { id: preview.id }); };
  el('discardPreview').onclick = el('closeCapture').onclick = dismiss;
  panel.oncancel = event => { event.preventDefault(); dismiss(); };

  function message(data) {
    if (!enabled || !ready() || !data) return;
    switch (data.type) {
      case 'recorder':
        recorder = data;
        if (request === 'start' && recorder.active) closePanel();
        else render();
        break;
      case 'preview':
        if (!((request === 'clip' && data.kind === 'video') || (request === 'shot' && data.kind === 'image'))) return;
        if (!Number.isInteger(data.count) || data.count < 1 || data.count > 8 || !data.id) return stop();
        incoming = { ...data, parts: [] };
        break;
      case 'saved':
        if (!preview || data.id !== preview.id) return;
        request = '';
        preview.saved = true;
        render();
        break;
      case 'discarded':
        if (!preview || data.id !== preview.id) return;
        clearPreview();
        request = '';
        notice('Preview expired. Any downloaded or saved files are still available.');
        openPanel();
        break;
      case 'captureError':
        incoming = undefined;
        request = '';
        notice(data.message || 'Unable to complete capture. Try again.');
        openPanel();
        break;
    }
  }
  function media(bytes) {
    if (!enabled || !ready() || !incoming) return;
    const movie = incoming.kind === 'video';
    incoming.parts.push(new Blob([bytes], {
      type: movie && !incoming.parts.length ? 'video/mp4' : 'image/jpeg'
    }));
    if (incoming.parts.length !== incoming.count) return;
    const { id, kind, parts: [blob, ...frames], times, seconds, fps, width, height, audio, touches } = incoming;
    incoming = undefined;
    preview = { id, kind };
    request = '';
    muteLive(true);
    url = URL.createObjectURL(blob);
    download.href = url;
    download.download = movie ? 'PlayLink-clip.mp4' : 'PlayLink-screenshot.jpg';
    const target = movie ? video : image;
    target.src = url;
    target.hidden = false;
    const live = metrics();
    const info = { blob, frames, kind, times, seconds, fps, streamFps: live.fps, audio, touches,
      width: width || live.width, height: height || live.height };
    el('previewDetails').textContent = [
      movie ? 'MP4' : 'JPEG', info.width + '×' + info.height, movie && Math.round(seconds) + 's',
      movie && (audio ? 'Game audio' : 'Silent'), (blob.size / 1048576).toFixed(2) + ' MiB'
    ].filter(Boolean).join(' · ');
    notice('');
    openPanel();
    window.PlayLinkReview?.show(el('review'), info);
  }
  return { configure, message, media, reset, updateAudio, open: () => panel.open };
};
