const labels = { admitted: 'Admitted', duplicate: 'Already admitted', 'wrong-event': 'Wrong event', invalid: 'Invalid ticket' };
const utc = value => new Date(value).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
const seat = code => code ? `Seat ${code}` : 'General admission';

function drawResult(block, scan, message) {
  block.dataset.scanResult = message ? 'error' : scan?.outcome ?? 'waiting';
  block.querySelector('[data-scan-outcome]').textContent = message ? 'Scan unavailable' : labels[scan?.outcome] ?? 'Waiting for a scan';
  block.querySelector('[data-scan-name]').textContent = scan?.name ?? '';
  let detail = message ?? '';
  if (scan?.outcome === 'admitted') detail = `${seat(scan.seat)} · ${utc(scan.scannedAt)}`;
  if (scan?.outcome === 'duplicate') detail = `${seat(scan.seat)} · First entry: ${scan.entryGate} at ${utc(scan.admittedAt)}`;
  if (scan?.outcome === 'wrong-event') detail = 'This ticket is for a different event.';
  if (scan?.outcome === 'invalid') detail = 'No issued ticket matches the code.';
  block.querySelector('[data-scan-detail]').textContent = detail;
}

async function request(url, options) {
  const response = await fetch(url, { ...options, headers: { Accept: 'application/json' }, cache: 'no-store', redirect: 'manual' });
  if (!response.ok || !response.headers.get('content-type')?.startsWith('application/json')) throw new Error('Unavailable');
  return response.json();
}

async function readFeed(url) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 4000);
  // Keep the deadline active until the JSON body is read, not just until headers arrive.
  try { return await request(url, { signal: controller.signal }); }
  finally { clearTimeout(timeout); }
}

const reserve = document.querySelector('.ticket-reserve input[name="seats"]');
if (reserve) {
  const seats = [...reserve.form.querySelectorAll('[data-seat]')];
  const selection = () => new Set(reserve.value.toUpperCase().split(/[\s,]+/).filter(Boolean));
  function reflect() {
    const selected = selection();
    for (const button of seats) button.setAttribute('aria-pressed', String(selected.has(button.dataset.seat)));
  }
  reserve.addEventListener('input', reflect);
  for (const button of seats) button.addEventListener('click', () => {
    const selected = selection();
    if (!selected.delete(button.dataset.seat)) {
      if (selected.size >= 8) { reserve.setCustomValidity('Select up to eight seats.'); reserve.reportValidity(); reserve.setCustomValidity(''); return; }
      selected.add(button.dataset.seat);
    }
    reserve.value = [...selected].join(', ');
    reflect();
  });
  reflect();
}

document.querySelector('[data-ticket-print]')?.addEventListener('click', () => window.print());

function hints(library, format) {
  const { QR_CODE, PDF_417, CODE_128 } = library.BarcodeFormat;
  const supported = { qr: QR_CODE, pdf417: PDF_417, code128: CODE_128 };
  return new Map([[library.DecodeHintType.POSSIBLE_FORMATS, Object.hasOwn(supported, format) ? [supported[format]] : Object.values(supported)],
    [library.DecodeHintType.TRY_HARDER, true]]);
}

function decodeCanvas(library, reader, context) {
  const { width, height } = context.canvas, { data } = context.getImageData(0, 0, width, height);
  const gray = new Uint8ClampedArray(width * height);
  for (let i = 0, j = 0; i < gray.length; i++, j += 4) gray[i] = (data[j] + 2 * data[j + 1] + data[j + 2]) / 4;
  const source = new library.RGBLuminanceSource(gray, width, height);
  return reader.decodeWithState(new library.BinaryBitmap(new library.HybridBinarizer(source)));
}

function showLog(feed) {
  const rows = document.querySelector('[data-gate-rows]');
  document.querySelector('[data-gate-admitted]').textContent = feed.admitted;
  document.querySelector('[data-gate-empty]').hidden = feed.scans.length > 0;
  rows.closest('.ticket-table').hidden = feed.scans.length === 0;
  rows.replaceChildren(...feed.scans.map(scan => {
    const row = document.createElement('tr');
    for (const value of [utc(scan.scannedAt), labels[scan.outcome], scan.name ?? '—', scan.seat ?? '—', scan.operator]) {
      const cell = document.createElement('td'); cell.textContent = value; row.append(cell);
    }
    return row;
  }));
}

const scanner = document.querySelector('[data-gate-scanner]');
if (scanner) {
  const form = scanner.querySelector('.ticket-scan-form'), input = form.elements.code;
  const result = scanner.querySelector('[data-scan-result]'), status = scanner.querySelector('[data-camera-status]');
  const start = scanner.querySelector('[data-camera-start]'), stop = scanner.querySelector('[data-camera-stop]');
  const video = scanner.querySelector('[data-camera-video]'), file = scanner.querySelector('[data-ticket-image]');
  const format = scanner.querySelector('[data-scan-format]');
  const sampleEvery = 200, rearmAfter = 1000;
  let busy = false, logRevision = 0, generation = 0, media, frameTimer, frameCallback;

  async function submit(raw, focus = false) {
    const code = raw.trim();
    if (!code || busy) return false;
    busy = true;
    form.querySelector('button[type="submit"]').disabled = true;
    try {
      const scan = await request(form.action, { method: 'POST', body: new URLSearchParams({ _csrf: form.elements._csrf.value, code }) });
      drawResult(result, scan);
      input.value = '';
      if (focus) input.focus();
      const revision = ++logRevision;
      void readFeed(scanner.dataset.gateScanner).then(feed => { if (revision === logRevision) showLog(feed); }).catch(() => {});
      return true;
    } catch {
      drawResult(result, null, 'Check your connection and gate access, then reload or try again.');
      return false;
    } finally { busy = false; form.querySelector('button[type="submit"]').disabled = false; }
  }
  form.addEventListener('submit', event => { event.preventDefault(); void submit(input.value, true); });

  function stopCamera() {
    generation++;
    clearTimeout(frameTimer);
    if (frameCallback != null) video.cancelVideoFrameCallback?.(frameCallback);
    frameCallback = undefined;
    for (const track of media?.getTracks() ?? []) track.stop();
    media = null; video.srcObject = null; video.hidden = true;
    start.disabled = false; stop.hidden = true; status.textContent = '';
  }
  start.addEventListener('click', async () => {
    const library = globalThis.ZXing;
    if (!globalThis.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
      status.textContent = 'Camera scanning needs HTTPS on a phone. Use the image picker or enter the code instead.'; return;
    }
    if (!library) { status.textContent = 'The camera decoder could not load. Reload or use manual entry.'; return; }
    const active = ++generation;
    start.disabled = true; stop.hidden = false;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: false,
        video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } } });
      if (active !== generation) { stream.getTracks().forEach(track => track.stop()); return; }
      media = stream;
      video.hidden = false;
      video.srcObject = stream;
      await video.play();
      if (active !== generation) return;
      status.textContent = 'Point the camera at a ticket barcode.';
      const canvas = document.createElement('canvas'), context = canvas.getContext('2d', { willReadFrequently: true });
      const reader = new library.MultiFormatReader();
      let selectedFormat = format.value, scanHints = hints(library, selectedFormat);
      reader.setHints(scanHints);
      let lastCode = '', lastFormat, lastAt = -Infinity, lastFrame = 0, lastObservedAt = -Infinity, blankSince;
      let deliveredFrames = 0, usingCallbacks = false, repeatHint = false;
      function observeFrame() {
        if (active !== generation) return;
        deliveredFrames++;
        frameCallback = video.requestVideoFrameCallback(observeFrame);
      }
      frameCallback = video.requestVideoFrameCallback?.(observeFrame);
      // The bundled video reader missed valid QR frames; decode explicit luminance here.
      function nextFrame() {
        if (active !== generation) return;
        frameTimer = setTimeout(nextFrame, sampleEvery);
        if (video.readyState < 2 || !video.videoWidth || !video.videoHeight) return;
        // Some devices leave playback counters at zero. Frame delivery works without those counters.
        const quality = deliveredFrames ? null : video.getVideoPlaybackQuality?.();
        const presented = deliveredFrames || (quality ? quality.totalVideoFrames - quality.droppedVideoFrames : 0);
        if (usingCallbacks !== Boolean(deliveredFrames)) {
          usingCallbacks = Boolean(deliveredFrames);
          lastFrame = 0; lastObservedAt = -Infinity; blankSince = undefined;
        }
        if (!presented && lastCode && !repeatHint) {
          status.textContent = 'If the camera misses a repeat, restart it or enter the ticket code.';
          repeatHint = true;
        } else if (presented && repeatHint) {
          status.textContent = 'Point the camera at a ticket barcode.';
          repeatHint = false;
        }
        // Playback time can advance on a frozen stream. Only new frames count as absence.
        if (presented && presented === lastFrame) return;
        lastFrame = presented;
        const at = performance.now();
        const gap = at - lastObservedAt;
        if (presented) lastObservedAt = at;
        const scale = Math.min(1, 960 / Math.max(video.videoWidth, video.videoHeight));
        const width = Math.max(1, Math.round(video.videoWidth * scale)), height = Math.max(1, Math.round(video.videoHeight * scale));
        if (canvas.width !== width) canvas.width = width;
        if (canvas.height !== height) canvas.height = height;
        context.drawImage(video, 0, 0, width, height);
        if (selectedFormat !== format.value) {
          selectedFormat = format.value;
          scanHints = hints(library, selectedFormat);
          reader.setHints(scanHints);
          blankSince = undefined;
        }
        let found;
        try { found = decodeCanvas(library, reader, context); } catch { /* The next frame may be readable. */ }
        const code = found?.getText().trim();
        if (!code) {
          // A filter that excludes the last symbol cannot tell whether that ticket was removed.
          if (lastCode && presented && scanHints.get(library.DecodeHintType.POSSIBLE_FORMATS).includes(lastFormat)) {
            if (blankSince === undefined || gap > sampleEvery * 3) blankSince = at;
            if (at - blankSince >= rearmAfter) lastCode = '';
          } else blankSince = undefined;
          return;
        }
        blankSince = undefined;
        if (code === lastCode) lastFormat = found.getBarcodeFormat();
        else if (!busy && at - lastAt >= 750 && code.length <= 100) {
          lastCode = code; lastFormat = found.getBarcodeFormat(); lastAt = at;
          void submit(code).then(saved => { if (!saved && active === generation && code === lastCode) lastCode = ''; });
        }
      }
      nextFrame();
    } catch {
      if (active !== generation) return;
      stopCamera(); status.textContent = 'Camera unavailable. Check permissions or use manual entry.';
    }
  });
  stop.addEventListener('click', stopCamera);
  window.addEventListener('pagehide', stopCamera);

  file.addEventListener('change', async () => {
    const image = file.files[0], library = globalThis.ZXing;
    file.value = '';
    if (!image) return;
    if (!library || image.size > 8 * 1024 * 1024) { status.textContent = 'Select a ticket image under 8 MB after the decoder loads.'; return; }
    try {
      const bitmap = await createImageBitmap(image);
      const scale = Math.min(1, 1500 / Math.max(bitmap.width, bitmap.height));
      const canvas = document.createElement('canvas');
      const width = canvas.width = Math.max(1, Math.round(bitmap.width * scale)), height = canvas.height = Math.max(1, Math.round(bitmap.height * scale));
      const context = canvas.getContext('2d', { willReadFrequently: true });
      context.fillStyle = '#fff'; context.fillRect(0, 0, width, height);
      context.drawImage(bitmap, 0, 0, width, height); bitmap.close();
      const reader = new library.MultiFormatReader();
      reader.setHints(hints(library, format.value));
      const code = decodeCanvas(library, reader, context).getText();
      status.textContent = '';
      await submit(code);
    } catch { status.textContent = 'Could not read a supported barcode in this image.'; }
  });
}

const display = document.querySelector('[data-gate-display]');
if (display) {
  const status = display.querySelector('[data-display-status]'), result = display.querySelector('[data-scan-result]');
  const count = display.querySelector('[data-admitted-count]');
  const url = new URL(display.dataset.gateDisplay, location.href);
  url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  let active = true, connection, retry, deadline, delay = 500;

  function disconnected(socket, denied = false) {
    if (connection !== socket) return;
    connection = undefined;
    clearTimeout(deadline);
    if (socket.readyState < WebSocket.CLOSING) socket.close();
    count.textContent = '—';
    drawResult(result, null);
    if (!active) return;
    if (denied) { status.textContent = 'Gate access ended. Sign in and reopen the monitor.'; return; }
    status.textContent = 'Disconnected. Reconnecting…';
    retry = setTimeout(connect, delay + Math.random() * 250);
    delay = Math.min(delay * 2, 15000);
  }

  function watch(socket, milliseconds) {
    clearTimeout(deadline);
    deadline = setTimeout(() => disconnected(socket), milliseconds);
  }

  function connect() {
    if (!active || connection) return;
    status.textContent = 'Connecting…';
    const socket = new WebSocket(url);
    connection = socket;
    let receivedSnapshot = false;
    watch(socket, 8000);
    socket.addEventListener('message', event => {
      if (connection !== socket) return;
      try {
        const value = JSON.parse(event.data);
        if (value.type === 'heartbeat' && receivedSnapshot) { watch(socket, 45000); return; }
        if (value.type !== 'snapshot' || !Number.isSafeInteger(value.admitted) || value.admitted < 0) {
          disconnected(socket); return;
        }
        drawResult(result, value.scan);
        count.textContent = value.admitted;
        status.textContent = 'Live';
        receivedSnapshot = true;
        delay = 500;
        watch(socket, 45000);
      } catch { disconnected(socket); }
    });
    socket.addEventListener('close', event => disconnected(socket, event.code === 1008));
    socket.addEventListener('error', () => disconnected(socket));
  }
  window.addEventListener('pagehide', () => {
    active = false;
    clearTimeout(retry);
    if (connection) disconnected(connection);
  });
  window.addEventListener('pageshow', event => { if (event.persisted && !active) { active = true; connect(); } });
  display.querySelector('[data-ticket-fullscreen]').addEventListener('click', async () => {
    try { if (document.fullscreenElement) await document.exitFullscreen(); else await document.documentElement.requestFullscreen(); }
    catch { status.textContent = 'Use your browser’s fullscreen control.'; }
  });
  connect();
}
