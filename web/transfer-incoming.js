// Files the Mac sends here: chosen in its menu bar ("Send Files to …"), or
// copied there and asked for here. They wait as rows in the transfer list
// until they are saved or turned down; a browser may not put a file on a
// device by itself.
import { api } from './api.js';
import { t } from './i18n.js';
import { fetchInPieces, keptTransfers, overTunnel } from './transfer-pieces.js';
import { formatBytes } from './transfer-queue.js';

const DONE_ROW_MS = 4000;
// The page holds the file until it is saved.
const MAX_IN_PIECES = 500 * 1024 * 1024;

const isIos = () => /iP(hone|ad|od)/.test(navigator.userAgent) ||
  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

function clickLink(href, name) {
  const link = document.createElement('a');
  link.href = href;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
}

export function createIncoming({ queue, getHostName, showToast }) {
  const jobs = new Map(); // by the id of the offer
  let looking = null;
  let lookAgain = false;

  // Settled here. When the link is gone just then, the Mac hears of it at the
  // next look, and what it still offers doesn't show a second time.
  const say = (offer, state) => {
    const { settled } = keptTransfers();
    settled.set(offer, state);
    void api('/api/files/offers', 'POST', { id: offer, state }).then(() => settled.delete(offer), () => {});
  };
  const tell = (job, state) => { if (!job.copied) say(job.offer, state); };

  function drop(job) {
    job.stop?.abort();
    clearTimeout(job.dismissTimer);
    jobs.delete(job.offer);
    keptTransfers().incoming.delete(job.offer);
    queue.removeRow(job);
  }

  function setStatus(job, status, message = '') {
    job.status = status;
    job.errorMessage = message;
    if (overTunnel()) {
      const kept = keptTransfers();
      if (['offered', 'running', 'ready'].includes(status)) {
        kept.incoming.set(job.offer, { page: kept.page, copied: job.copied, status, files: job.items });
      } else {
        kept.incoming.delete(job.offer);
      }
    }
    if (status === 'done') job.dismissTimer = setTimeout(() => drop(job), DONE_ROW_MS);
    queue.refreshRow();
  }

  function view(job, progressTexts) {
    const files = job.items;
    const size = formatBytes(job.totalBytes);
    const shown = {
      badge: t('transfer.fromMac', { name: getHostName() }),
      badgeClass: 'from-mac',
      title: files.length === 1 ? files[0].name : t('transfer.fileCount', { count: files.length }),
      part: null,
      left: size,
      right: '',
      close: true,
      closeLabel: t('toast.dismiss'),
      action: '',
    };
    if (job.status === 'offered') {
      shown.action = t('transfer.save');
    } else if (job.status === 'running') {
      shown.part = job.totalBytes > 0 ? Math.min(1, job.uploadedBytes / job.totalBytes) : 0;
      Object.assign(shown, progressTexts(job, shown.part));
      shown.closeLabel = t('transfer.cancel');
    } else if (job.status === 'ready') {
      shown.left = t('transfer.readyToSave', { size });
      shown.action = t('transfer.save');
    } else if (job.status === 'done') {
      shown.left = job.doneText;
      shown.part = 1;
    } else {
      shown.left = job.errorMessage;
      shown.action = job.status === 'error' ? t('transfer.tryAgain') : '';
    }
    return shown;
  }

  function add(offer, files, copied = false) {
    const items = files.map((file) => ({
      token: file.token,
      name: file.name,
      size: Number(file.size) || 0,
      kept: file.kept || [],
      saved: Boolean(file.saved),
      uploadedBytes: 0,
    }));
    const job = queue.addRow(items, { offer, copied, status: 'offered' });
    job.view = (progressTexts) => view(job, progressTexts);
    job.onAction = () => { void (job.status === 'ready' ? handOver(job) : save(job)); };
    job.onClose = () => close(job);
    jobs.set(offer, job);
    return job;
  }

  function close(job) {
    if (job.status === 'running') {
      // What has come so far stays: Save goes on from there.
      job.stop?.abort();
      if (job.copied) drop(job); else setStatus(job, 'offered');
      return;
    }
    if (job.status !== 'done' && job.status !== 'gone') tell(job, 'declined');
    drop(job);
  }

  async function save(job) {
    if (job.status === 'running') return;
    if (!overTunnel()) {
      // Here the browser fetches them itself, like any download.
      job.items.forEach((file, i) => {
        const go = () => clickLink('/api/files/download?token=' + encodeURIComponent(file.token), file.name);
        if (i === 0) go(); else setTimeout(go, i * 400);
      });
      job.doneText = t('transfer.downloadStarted');
      tell(job, 'saved');
      setStatus(job, 'done');
      return;
    }
    if (job.items.some((file) => file.size > MAX_IN_PIECES)) {
      setStatus(job, 'error', t('transfer.tooBigHere'));
      return;
    }
    const stop = job.stop = new AbortController();
    const { makeBlob } = keptTransfers();
    job.uploadedBytes = job.items.reduce((sum, file) => sum + (file.saved ? file.size : file.kept.reduce((n, piece) => n + piece.blob.size, 0)), 0);
    job.lastSampleBytes = job.uploadedBytes;
    job.lastSampleAt = performance.now();
    job.speedBps = 0;
    setStatus(job, 'running');
    try {
      for (const file of job.items) {
        if (file.saved) { file.uploadedBytes = file.size; continue; }
        const blob = await fetchInPieces({
          token: file.token,
          size: file.size,
          kept: file.kept,
          signal: stop.signal,
          makeBlob,
          onProgress: (have) => { file.uploadedBytes = have; queue.progressRow(job); },
        });
        file.kept = [{ from: 0, blob }];
        // Where a tap has to be part of it, all of them go at the end.
        if (!needsTap()) { keepOnDevice(file); }
      }
    } catch (error) {
      if (job.stop !== stop || error.aborted) return;
      setStatus(job, 'error', error.message);
      return;
    }
    if (job.items.every((file) => file.saved)) finished(job);
    else setStatus(job, 'ready');
  }

  function finished(job) {
    job.doneText = t('transfer.savedHere');
    tell(job, 'saved');
    setStatus(job, 'done');
  }

  const needsTap = () => isIos() && typeof navigator.share === 'function' && typeof navigator.canShare === 'function';

  function keepOnDevice(file) {
    const url = URL.createObjectURL(file.kept[0]?.blob ?? new Blob([]));
    clickLink(url, file.name);
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    file.saved = true;
    file.kept = [];
  }

  /** The tap on an iPhone or iPad: the share sheet, with Save to Files or Photos. */
  async function handOver(job) {
    const files = job.items.filter((file) => !file.saved);
    const share = files.map((file) => new File([file.kept[0]?.blob ?? ''], file.name, { type: file.kept[0]?.blob.type || typeOf(file.name) }));
    if (navigator.canShare?.({ files: share })) {
      try {
        await navigator.share({ files: share });
      } catch (error) {
        // Closed without choosing: it stays here for another try.
        if (error?.name !== 'AbortError') files.forEach(keepOnDevice);
        else return;
      }
    } else {
      files.forEach(keepOnDevice);
    }
    for (const file of files) { file.saved = true; file.kept = []; }
    finished(job);
  }

  /** Asks the Mac what waits for this device. */
  async function look() {
    if (looking) { lookAgain = true; return looking; }
    looking = (async () => {
      do {
        lookAgain = false;
        let answer;
        try { answer = await api('/api/files/offers'); } catch { return; }
        if (!Array.isArray(answer?.offers)) return;
        const kept = keptTransfers();
        kept.belongTo(answer.host);
        queue.resumeUploads();
        const waiting = new Set(answer.offers.map((offer) => offer.id));
        for (const job of [...jobs.values()]) {
          // Taken back on the Mac.
          if (!job.copied && !waiting.has(job.offer) && ['offered', 'running', 'error'].includes(job.status)) {
            job.stop?.abort();
            setStatus(job, 'gone', t('transfer.withdrawn'));
            job.dismissTimer = setTimeout(() => drop(job), DONE_ROW_MS);
          }
        }
        for (const offer of answer.offers) {
          if (jobs.has(offer.id)) continue;
          const state = kept.settled.get(offer.id);
          if (state) { say(offer.id, state); continue; }
          const left = kept.incoming.get(offer.id);
          goOn(add(offer.id, left ? withKept(left.files) : offer.files), left);
        }
        for (const [id, left] of [...kept.incoming]) {
          if (left.page === kept.page || jobs.has(id)) continue;
          if (left.copied) goOn(add(id, withKept(left.files), true), left);
          else kept.incoming.delete(id);
        }
      } while (lookAgain);
    })();
    try { await looking; } finally { looking = null; }
  }

  // New objects: the old page's would keep all of it in memory.
  const withKept = (files) => Array.from(files, (file) => ({
    ...file, kept: Array.from(file.kept, (piece) => ({ from: piece.from, blob: piece.blob })),
  }));

  function goOn(job, left) {
    if (left?.status === 'ready') setStatus(job, 'ready');
    else if (left?.status === 'running') void save(job);
  }

  /** Files copied on the Mac, fetched because of a tap on Download. */
  function receive(files) {
    if (files.some((file) => Number(file.size) > MAX_IN_PIECES)) {
      showToast(t('transfer.tooBigHere'), { autoHideMs: 5000 });
      return;
    }
    void save(add(`copied-${files[0].token}`, files, true));
  }

  /** Disconnect: what the Mac offered waits there for the next time. */
  function stop() {
    for (const job of [...jobs.values()]) drop(job);
  }

  return { look, receive, stop };
}

// The share sheet offers "Save Image" only for what it knows to be one.
function typeOf(name) {
  const ending = name.split('.').pop().toLowerCase();
  return {
    jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', heic: 'image/heic', webp: 'image/webp',
    mp4: 'video/mp4', mov: 'video/quicktime', m4a: 'audio/mp4', mp3: 'audio/mpeg', pdf: 'application/pdf', txt: 'text/plain', zip: 'application/zip',
  }[ending] || 'application/octet-stream';
}
