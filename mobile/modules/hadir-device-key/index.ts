import { requireOptionalNativeModule } from 'expo';

export type DeviceKeyInfo = {
  /** Android: base64 SPKI DER. iOS: base64 uncompressed X9.63 point (65 bytes). Public half only. */
  publicKey: string;
  algorithm: 'ES256';
  hardwareBacked: boolean;
};

type NativeDeviceKey = {
  generateDeviceKeyPair(): Promise<DeviceKeyInfo>;
  getDevicePublicKey(): Promise<DeviceKeyInfo | null>;
  signChallenge(message: string): Promise<string>;
  deleteDevicePrivateKey(): Promise<boolean>;
};

// Null in Expo Go and on web: those can't hold a non-exportable key, so they can't clock in when
// device binding is required. Use a development or production build (EAS Build).
const native = requireOptionalNativeModule<NativeDeviceKey>('HadirDeviceKey');

export const isDeviceKeyAvailable = (): boolean => !!native;

function need(): NativeDeviceKey {
  if (!native) throw Object.assign(new Error('device_key_unavailable'), { code: 'device_key_unavailable' });
  return native;
}

/** Creates the key pair inside the keystore if missing; returns the public key only. */
export const generateDeviceKeyPair = () => need().generateDeviceKeyPair();
export const getDevicePublicKey = () => need().getDevicePublicKey();
/** Signs a message inside the keystore; returns a base64 DER ECDSA-SHA256 signature. */
export const signChallenge = (message: string) => need().signChallenge(message);
export const deleteDevicePrivateKey = () => need().deleteDevicePrivateKey();
