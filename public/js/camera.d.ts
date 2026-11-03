export type CameraErrorState = 'camera_denied' | 'camera_unavailable' | 'camera_in_use' | 'camera_unsupported' | 'capture_failed';
export function classifyCameraError(err: unknown): CameraErrorState;
export function openCamera(video: HTMLVideoElement, facingMode: 'user' | 'environment'): Promise<MediaStream>;
export function stopCamera(stream: MediaStream | null | undefined): void;
export function scanQrLoop(video: HTMLVideoElement, onCode: (value: string) => void): () => void;
export function captureFrame(video: HTMLVideoElement): Promise<Blob>;
