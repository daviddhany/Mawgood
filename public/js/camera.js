// Camera helpers for QR scanning (rear camera) and live selfie capture (front camera).
// Nothing here runs at import time, so the pure functions can be unit-tested in Node.

/** Maps getUserMedia / capture errors to UI states the app knows how to explain. */
export function classifyCameraError(err) {
  const name = err && err.name;
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') return 'camera_denied';
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError' || name === 'OverconstrainedError') return 'camera_unavailable';
  if (name === 'NotReadableError' || name === 'TrackStartError' || name === 'AbortError') return 'camera_in_use';
  if (name === 'NoMediaDevices') return 'camera_unsupported';
  return 'capture_failed';
}

export async function openCamera(video, facingMode) {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    const e = new Error('No camera API');
    e.name = 'NoMediaDevices';
    throw e;
  }
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: false,
    video: { facingMode: { ideal: facingMode }, width: { ideal: 1280 }, height: { ideal: 960 } },
  });
  video.srcObject = stream;
  video.setAttribute('playsinline', '');
  video.muted = true;
  await video.play();
  return stream;
}

export function stopCamera(stream) {
  if (stream) for (const t of stream.getTracks()) t.stop();
}

/** Continuously decodes QR codes from the video with jsQR until one is found or stopped. */
export function scanQrLoop(video, onCode) {
  const canvas = document.createElement('canvas');
  const g = canvas.getContext('2d', { willReadFrequently: true });
  let stopped = false;
  let detector = null;
  if ('BarcodeDetector' in window) {
    try {
      detector = new window.BarcodeDetector({ formats: ['qr_code'] });
    } catch {
      detector = null;
    }
  }
  const tick = async () => {
    if (stopped) return;
    if (video.readyState >= 2 && video.videoWidth) {
      try {
        let value = null;
        if (detector) {
          const codes = await detector.detect(video);
          value = codes[0]?.rawValue ?? null;
        } else if (window.jsQR) {
          const scale = Math.min(1, 640 / video.videoWidth);
          canvas.width = Math.round(video.videoWidth * scale);
          canvas.height = Math.round(video.videoHeight * scale);
          g.drawImage(video, 0, 0, canvas.width, canvas.height);
          const img = g.getImageData(0, 0, canvas.width, canvas.height);
          value = window.jsQR(img.data, img.width, img.height, { inversionAttempts: 'dontInvert' })?.data ?? null;
        }
        if (value && !stopped) {
          stopped = true;
          onCode(value);
          return;
        }
      } catch {
        /* keep trying */
      }
    }
    setTimeout(tick, 150);
  };
  tick();
  return () => {
    stopped = true;
  };
}

/** Captures the current frame of the live stream as a JPEG blob (max 960px on the long side). */
export function captureFrame(video) {
  return new Promise((resolve, reject) => {
    const w = video.videoWidth;
    const h = video.videoHeight;
    if (!w || !h) {
      const e = new Error('No frame');
      e.name = 'CaptureFailed';
      reject(e);
      return;
    }
    const scale = Math.min(1, 960 / Math.max(w, h));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(w * scale);
    canvas.height = Math.round(h * scale);
    const g = canvas.getContext('2d');
    // Mirror back to the true orientation (the preview is mirrored for the user's comfort).
    g.drawImage(video, 0, 0, canvas.width, canvas.height);
    canvas.toBlob(
      (blob) => {
        if (blob && blob.size > 2000) resolve(blob);
        else {
          const e = new Error('Empty capture');
          e.name = 'CaptureFailed';
          reject(e);
        }
      },
      'image/jpeg',
      0.82,
    );
  });
}
