import * as SecureStore from 'expo-secure-store';
import { Platform } from 'react-native';

/**
 * Native: iOS Keychain / Android Keystore, readable only while this device is unlocked.
 * Web (development preview only - employees use the main web app): sessionStorage, cleared with the tab.
 */
const OPTS = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };
const web = Platform.OS === 'web';

export async function getItem(key: string): Promise<string | null> {
  if (web) return globalThis.sessionStorage?.getItem(key) ?? null;
  return SecureStore.getItemAsync(key, OPTS);
}

export async function setItem(key: string, value: string): Promise<void> {
  if (web) return void globalThis.sessionStorage?.setItem(key, value);
  await SecureStore.setItemAsync(key, value, OPTS);
}

export async function deleteItem(key: string): Promise<void> {
  if (web) return void globalThis.sessionStorage?.removeItem(key);
  await SecureStore.deleteItemAsync(key, OPTS);
}
