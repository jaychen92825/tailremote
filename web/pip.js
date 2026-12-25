// System picture-in-picture for the remote picture ("Mini window"): the
// video keeps playing in the phone's own floating window while another app
// is in front, so the progress on the Mac stays in view. It only shows the
// picture; tapping the window's expand button returns here for control.
//
// Phones need a tap: Chrome enters it automatically only on desktop (and only
// for media in the top frame), so this is a button. Android Chrome uses the
// standard API, iOS Safari its presentation mode.

export function pipSupported(video, doc = globalThis.document) {
  if (!video) return false;
  if (doc?.pictureInPictureEnabled && typeof video.requestPictureInPicture === 'function' && !video.disablePictureInPicture) return true;
  return typeof video.webkitSupportsPresentationMode === 'function' && video.webkitSupportsPresentationMode('picture-in-picture');
}

export function inPip(video, doc = globalThis.document) {
  if (!video) return false;
  return doc?.pictureInPictureElement === video || video.webkitPresentationMode === 'picture-in-picture';
}

/** Enters or leaves the mini window. Call from a tap: browsers require one. */
export async function togglePip(video, doc = globalThis.document) {
  if (!video) throw new Error('No picture');
  if (inPip(video, doc)) {
    if (doc?.pictureInPictureElement === video) await doc.exitPictureInPicture();
    else video.webkitSetPresentationMode('inline');
    return false;
  }
  if (doc?.pictureInPictureEnabled && typeof video.requestPictureInPicture === 'function') {
    await video.requestPictureInPicture();
  } else if (typeof video.webkitSetPresentationMode === 'function') {
    video.webkitSetPresentationMode('picture-in-picture');
  } else {
    throw new Error('Picture-in-picture is not supported');
  }
  return true;
}
