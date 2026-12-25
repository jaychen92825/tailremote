// Mini window (web/pip.js) with fake browsers.
import test from 'node:test';
import assert from 'node:assert/strict';
import { inPip, pipSupported, togglePip } from '../web/pip.js';

function chromeLike() {
  const doc = { pictureInPictureEnabled: true, pictureInPictureElement: null };
  const video = {
    disablePictureInPicture: false,
    async requestPictureInPicture() { doc.pictureInPictureElement = video; },
  };
  doc.exitPictureInPicture = async () => { doc.pictureInPictureElement = null; };
  return { doc, video };
}

function safariLike() {
  const video = {
    webkitPresentationMode: 'inline',
    webkitSupportsPresentationMode: (m) => m === 'picture-in-picture',
    webkitSetPresentationMode(m) { video.webkitPresentationMode = m; },
  };
  return { doc: {}, video };
}

test('Android Chrome style: the standard API opens and closes the mini window', async () => {
  const { doc, video } = chromeLike();
  assert.equal(pipSupported(video, doc), true);
  assert.equal(await togglePip(video, doc), true);
  assert.equal(inPip(video, doc), true);
  assert.equal(await togglePip(video, doc), false);
  assert.equal(inPip(video, doc), false);
});

test('iOS Safari style: presentation mode', async () => {
  const { doc, video } = safariLike();
  assert.equal(pipSupported(video, doc), true);
  await togglePip(video, doc);
  assert.equal(video.webkitPresentationMode, 'picture-in-picture');
  await togglePip(video, doc);
  assert.equal(video.webkitPresentationMode, 'inline');
});

test('no support: the button stays hidden and a tap reports the failure', async () => {
  const video = {};
  assert.equal(pipSupported(video, {}), false);
  await assert.rejects(togglePip(video, {}));
  const { doc, video: v } = chromeLike();
  v.disablePictureInPicture = true;
  assert.equal(pipSupported(v, doc), false);
});
